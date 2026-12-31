import { validatePeopleAvatars } from '../shared/avatar.ts';
import { FALLBACK_FX, migrateStored } from '../shared/billing.ts';
import { DEFAULT_SETTINGS, type AppState, type FxTable, type PaymentMethod, type Person, type Settings, type Subscription } from '../shared/types.ts';
import { t } from '../shared/i18n.ts';
import { pruneSettingsRefs } from '../shared/ledger-edit.ts';
import { linkPeople } from '../shared/people.ts';
import { migrateReceivables } from '../shared/receivables-legacy.ts';
import type { Prefs } from '../shared/prefs.ts';
import type { Env } from './env.ts';
import { filesEnabled, listFilesStmt, orphanFilesStmt, restoreFilesStmts, rowsToFiles, type FileRow } from './files.ts';
import { keepSet, parseStoredRates, putFxDayStmt, slimFxHistory, staleRow, validFxRate } from './fx.ts';
import { evaluateCreditReconciliation, legacyCredit, verifyCredit, type KernelReceiptRecord } from '../shared/ledger-kernel.ts';
import { CLEAR_CHECKPOINTS, syncEnabled } from './sync-mode.ts';
import { WriteConflict, currentGuard, guardStmts, isConflictError } from './write-guard.ts';

const revSql = "SELECT CAST(value AS INTEGER) AS rev FROM kv WHERE key = 'rev'";

export async function getRev(env: Env): Promise<number> {
  const row = await env.DB.prepare(revSql).first<{ rev: number }>();
  if (!row) throw new Error('Missing ledger revision');
  return row.rev;
}

/** Return the revision in the same transaction as the writes (triggers increment it). */
export interface Revision {
  from: number;
  rev: number;
  /** The server also repriced wallets absent from the response. Request a snapshot. */
  refresh?: boolean;
}

/** Raised when a guarded write loses a race against a concurrent ledger commit. */
export class RevConflictError extends Error {
  constructor() {
    super(t('server.conflict'));
  }
}

/**
 * 乐观锁语句：只在 kv.rev 与 expectedRev 不一致时尝试插入重复主键 'rev'，触发约束错误使整批 D1/SQLite 事务回滚；
 * 版本一致时 SELECT 为空，不插入任何行、不触发触发器。
 */
export const revGuardStmt = (env: Env, expectedRev: number): D1PreparedStatement =>
  env.DB.prepare("INSERT INTO kv (key, value, updated_at) SELECT 'rev', value, updated_at FROM kv WHERE key = 'rev' AND CAST(value AS INTEGER) != ?1").bind(
    expectedRev,
  );

/**
 * extraStmts：调用方附带、与账本写入同一事务提交的语句（如插件扩展数据的行级乐观锁与写入）。
 * 存储层只负责把它们放进同一个 batch，不认识也不导入插件层（依赖方向见 scripts/plugin-boundary.test.mjs）。
 */
export async function mutate(env: Env, stmts: D1PreparedStatement[], expectedRev?: number, extraStmts: D1PreparedStatement[] = []): Promise<Revision> {
  // 守卫作用域里（网页 REST、MCP、助手的读改写）首条核对读时的序号，别处抢先写入则整批回滚（write-guard.ts）
  const g = currentGuard();
  const scoped = g ? guardStmts(env, g) : undefined;
  // 调用方显式给出的 expectedRev 再加一道乐观锁
  const guard = expectedRev == null ? [] : [revGuardStmt(env, expectedRev)];
  let results: D1Result<{ rev: number }>[];
  try {
    results = await env.DB.batch<{ rev: number }>([
      ...(scoped ? [scoped.head] : []),
      env.DB.prepare(revSql),
      ...guard,
      ...stmts,
      ...extraStmts,
      env.DB.prepare(revSql),
      ...(scoped ? [scoped.tail] : []),
    ]);
  } catch (err) {
    if (g && isConflictError(err)) throw new WriteConflict();
    if (expectedRev != null && /UNIQUE|PRIMARY KEY|constraint/i.test(String((err as { message?: unknown })?.message ?? err))) {
      const current = await getRev(env).catch(() => expectedRev);
      if (current !== expectedRev || isConflictError(err)) throw new RevConflictError();
    }
    throw err;
  }
  const off = scoped ? 1 : 0;
  const rev = { from: results[off].results[0].rev, rev: results[results.length - 1 - off].results[0].rev };
  if (g) g.expected = rev.rev;
  return rev;
}

export async function getKv<T>(env: Env, key: string): Promise<T | undefined> {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind(key).first<{ value: string }>();
  return row ? (JSON.parse(row.value) as T) : undefined;
}

function putKvStmt(env: Env, key: string, value: unknown): D1PreparedStatement {
  if (key === 'people') validatePeopleAvatars(value as Person[]);
  return env.DB.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).bind(key, JSON.stringify(value));
}

export async function putKv(env: Env, key: string, value: unknown): Promise<Revision | undefined> {
  if (key === 'settings' || key === 'people') return saveLedgerEdit(env, { [key]: value });
  if (key === 'fx') return commitEdit(env, { upserts: [], deletes: [], kv: [{ key, value: JSON.stringify(value) }] });
  if (key === 'prefs') return mutate(env, [putKvStmt(env, key, value)]);
  await putKvStmt(env, key, value).run();
}

export async function getSettings(env: Env): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...(await getKv<Settings>(env, 'settings')) };
}

export async function getFx(env: Env): Promise<FxTable> {
  return (await getKv<FxTable>(env, 'fx')) ?? FALLBACK_FX;
}

/** 人的名册：存成 kv 里的一个数组（单用户、量小，不必单独建表，也省掉一次迁移） */
export async function getPeople(env: Env): Promise<Person[]> {
  return (await getKv<Person[]>(env, 'people')) ?? [];
}

/**
 * 把名册和改动过的订阅一起写入：一个 batch 即一个事务，不会只写进一半。
 * D1 不限制一次 batch 的语句数（整个 batch 只算一次查询），单条语句、单行各有 100 KB / 2 MB 的上限。
 */
export async function writePeople(env: Env, people: Person[] | undefined, subs: Subscription[], expectedRev?: number): Promise<Revision | undefined> {
  if (!people && !subs.length) return;
  return saveLedgerEdit(env, { people, subscriptions: subs }, [], [], expectedRev);
}

/**
 * 自动建档（一次性迁移，可重复执行）：老数据里的合租成员、代付对象还没有 personId 时，按称呼 + 联系方式归并成人并写回。
 * 全部关联后这里不再写库；导入、恢复了旧备份时会再补一次。id 由数据算出，同时打开两个标签页也不会重复建档。
 */
async function ensurePeople(env: Env, state: AppState): Promise<boolean> {
  const r = linkPeople(state.people ?? [], state.subscriptions);
  if (!r.created.length && !r.subs.length) return false;
  await writePeople(env, r.created.length ? r.people : undefined, r.subs, state.rev);
  state.people = r.people;
  return true;
}

/** 账本原始行：同一个 D1 batch 读出的一份快照（同步批量执行在内存里改它，见 worker/sync-store.ts） */
export interface LedgerRows {
  subscriptions: string[];
  methods: string[];
  /** kv 原文（JSON 文本）：settings、fx、people、prefs、rev */
  kv: Record<string, string>;
  fxDaily: Array<{ date: string; rates: string }>;
  /** 文件元数据行（与账本同一快照）；同步批量快照不读文件，没有时 state.files 为空 */
  files?: FileRow[];
}

export const ledgerReadStmts = (env: Env): D1PreparedStatement[] => [
  env.DB.prepare('SELECT data FROM subscriptions'),
  env.DB.prepare('SELECT data FROM methods'),
  env.DB.prepare("SELECT key, value FROM kv WHERE key IN ('settings', 'fx', 'people', 'prefs', 'rev')"),
  env.DB.prepare('SELECT date, rates FROM fx_daily'),
  listFilesStmt(env),
];

export function ledgerRows(results: D1Result[]): LedgerRows {
  return {
    subscriptions: (results[0] as D1Result<{ data: string }>).results.map((r) => r.data),
    methods: (results[1] as D1Result<{ data: string }>).results.map((r) => r.data),
    kv: Object.fromEntries((results[2] as D1Result<{ key: string; value: string }>).results.map((r) => [r.key, r.value])),
    fxDaily: (results[3] as D1Result<{ date: string; rates: string }>).results,
    ...(results[4] ? { files: (results[4] as D1Result<FileRow>).results } : {}),
  };
}

/** 由原始行推导账本，不写库；旧版应收在内存里转好，转过的记录一并返回（由 loadState 决定是否写回） */
function derive(rows: LedgerRows): { state: AppState; migrated: Subscription[] } {
  const kv = Object.fromEntries(Object.entries(rows.kv).map(([k, v]) => [k, JSON.parse(v)]));
  if (typeof kv.rev !== 'number') throw new Error('Missing ledger revision');
  const state: AppState = {
    rev: kv.rev,
    subscriptions: rows.subscriptions.map((d) => migrateStored(JSON.parse(d) as Subscription)),
    // 按用户在钱包里拖出来的顺序；没排过的保持原有先后
    methods: rows.methods
      .map((d) => JSON.parse(d) as PaymentMethod)
      .map((m, i) => ({ m, i }))
      .sort((a, b) => (a.m.order ?? 1e9) - (b.m.order ?? 1e9) || a.i - b.i)
      .map((x) => x.m),
    people: kv.people ?? [],
    settings: { ...DEFAULT_SETTINGS, ...kv.settings },
    fx: kv.fx ?? FALLBACK_FX,
    prefs: (kv.prefs as Prefs | undefined) ?? {},
    ...(rows.files ? { files: rowsToFiles(rows.files) } : {}),
  };
  // 旧版删除留下的悬空引用（公开页隐藏、默认支付方式）只在内存里剔除，不改库
  state.settings = pruneSettingsRefs(state.settings, state.subscriptions, state.methods);
  const migrated: Subscription[] = [];
  state.subscriptions = state.subscriptions.map((s) => {
    const next = migrateReceivables(s, state.settings.baseCurrency);
    if (next !== s) migrated.push(next);
    return next;
  });
  state.fxHistory = slimFxHistory(rows.fxDaily, keepSet(state));
  return { state, migrated };
}

/** 与 loadState(env, false) 结果相同的纯函数：批量执行在同一份行快照上反复推导，不再读库 */
export function deriveState(rows: LedgerRows): AppState {
  return derive(rows).state;
}

export async function loadState(env: Env, migratePeople = true, attempts = 0): Promise<AppState> {
  // D1 batch reads one transactional snapshot: never pair stale data with a newer rev.
  const { state, migrated } = derive(ledgerRows(await env.DB.batch(ledgerReadStmts(env))));
  state.filesEnabled = filesEnabled(env);
  if (!migratePeople) return state;
  // 旧版应收转换、自动建档带 rev 写回后重读（一次性迁移，可重复执行）；与别处写入撞车时重读重试
  try {
    if (migrated.length) {
      await writePeople(env, undefined, migrated, state.rev);
      return loadState(env, true, attempts);
    }
    if (await ensurePeople(env, state)) return loadState(env, true, attempts);
  } catch (e) {
    if (e instanceof RevConflictError && attempts < 5) return loadState(env, true, attempts + 1);
    throw e;
  }
  return state;
}

type Table = 'subscriptions' | 'methods';

/**
 * 订阅的 updatedAt 只在这里写：网页、MCP、助手、名册同步、分类改名等所有经存储层的写入都记下当时时间。
 * 导入与备份恢复（replaceAll / restoreLedger）原样保留记录里的值。原地写入，调用方返回的对象也带上它。
 */
function stamp(s: Subscription, now: string): Subscription {
  s.updatedAt = now;
  return s;
}

function upsertStmt(env: Env, table: Table, id: string, data: unknown): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO ${table} (id, data, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).bind(id, JSON.stringify(data));
}

export async function upsert(env: Env, table: Table, id: string, data: unknown, expectedRev?: number, extraStmts?: D1PreparedStatement[]): Promise<Revision> {
  if (table === 'subscriptions') stamp(data as Subscription, new Date().toISOString());
  return commitEdit(env, { upserts: [{ table, id, data: JSON.stringify(data) }], deletes: [], kv: [] }, expectedRev, extraStmts);
}

export async function remove(env: Env, table: Table, id: string): Promise<Revision> {
  return commitEdit(env, { upserts: [], deletes: [{ table, id }], kv: [] });
}

export const clearCreditCheckpointsStmt = (env: Env) => env.DB.prepare(CLEAR_CHECKPOINTS);

export const clearMethodCheckpointsStmt = (env: Env, methodId: string) =>
  env.DB.prepare(
    "UPDATE ledger_command_receipts SET checkpoint_json = NULL WHERE checkpoint_json IS NOT NULL AND json_valid(checkpoint_json) AND json_extract(checkpoint_json, '$.methodId') = ?1",
  ).bind(methodId);

export const checkpointGuardStmt = (env: Env, id: string, prev?: KernelReceiptRecord) =>
  env.DB.prepare(
    `INSERT INTO write_cas(ok) SELECT 0 WHERE NOT (
    (SELECT generation FROM ledger_command_receipts WHERE command_id=?1) IS ?2 AND
    (SELECT checkpoint_json FROM ledger_command_receipts WHERE command_id=?1) IS ?3)`,
  ).bind(id, prev?.generation ?? null, prev?.checkpoint_json ?? null);

/**
 * 整本替换（恢复备份、替换导入、App 用设备账本恢复服务器）在同一事务里换随机代际：已连接的 App 下次整份重拉。
 * 只换代际，不动 ledgerId、drEpoch、sync_clients、sync_rejections：设备的执行编号不丢，旧请求不会重复执行。
 */
// Keep command identities for generation_changed, but never replay a prior ledger's balance chain.
export const rotateGenerationStmts = (env: Env): D1PreparedStatement[] => [
  env.DB.prepare("UPDATE sync_meta SET value = lower(hex(randomblob(8))) WHERE key = 'generation'"),
  clearCreditCheckpointsStmt(env),
];

export async function replaceAll(env: Env, subs: Subscription[], methods: PaymentMethod[], mode: 'merge' | 'replace', expectedRev?: number): Promise<Revision> {
  if (mode === 'merge') {
    // Imports keep the supplied timestamps.
    return commitEdit(
      env,
      {
        upserts: [
          ...methods.map((m) => ({ table: 'methods' as const, id: m.id, data: JSON.stringify(m) })),
          ...subs.map((s) => ({ table: 'subscriptions' as const, id: s.id, data: JSON.stringify(s) })),
        ],
        deletes: [],
        kv: [],
      },
      expectedRev,
    );
  }
  const stmts = [
    orphanFilesStmt(env, { keep: subs.map((s) => s.id) }),
    env.DB.prepare('DELETE FROM subscriptions'),
    env.DB.prepare('DELETE FROM methods'),
    ...rotateGenerationStmts(env),
  ];
  for (const m of methods) stmts.push(upsertStmt(env, 'methods', m.id, m));
  for (const s of subs) stmts.push(upsertStmt(env, 'subscriptions', s.id, s));
  return mutate(env, stmts, expectedRev);
}

/** 支付方式原样读取（不排序）；网页、导入写入前的校验用 */
export async function loadMethods(env: Env): Promise<PaymentMethod[]> {
  return (await env.DB.prepare('SELECT data FROM methods').all<{ data: string }>()).results.map((r) => JSON.parse(r.data) as PaymentMethod);
}

/** 订阅（续费规则按旧数据兼容转换，与 loadState 同一口径） */
export async function loadSubs(env: Env): Promise<Subscription[]> {
  return (await env.DB.prepare('SELECT data FROM subscriptions').all<{ data: string }>()).results.map((r) => migrateStored(JSON.parse(r.data) as Subscription));
}

/** 在同一个 D1 batch 快照中读取 rev 与全部订阅，供校验 + 版本守卫写入使用 */
export async function loadSubsWithRev(env: Env): Promise<{ rev: number; subscriptions: Subscription[] }> {
  const rows = await env.DB.batch([env.DB.prepare(revSql), env.DB.prepare('SELECT data FROM subscriptions')]);
  const revRow = (rows[0] as D1Result<{ rev: number }>).results[0];
  if (!revRow) throw new Error('Missing ledger revision');
  const subscriptions = (rows[1] as D1Result<{ data: string }>).results.map((r) => migrateStored(JSON.parse(r.data) as Subscription));
  return { rev: revRow.rev, subscriptions };
}

/**
 * 备份恢复：订阅、支付方式整体替换，名册、设置、当前汇率替换，历史汇率按日期合并——全部在同一个事务里。
 * 任何一条失败（如备份里的历史汇率缺字段）都整体回滚，原账本保持不变。
 */
export async function restoreLedger(
  env: Env,
  b: {
    subscriptions: Subscription[];
    methods: PaymentMethod[];
    people: Person[];
    settings?: Settings;
    fx?: FxTable;
    fxDaily: Array<{ date: string; rates: Record<string, number>; source: string }>;
    /** 备份带文件元数据时整表替换；没有时现有文件保留 */
    files?: Parameters<typeof restoreFilesStmts>[1];
  },
  extraStmts?: D1PreparedStatement[],
): Promise<Revision> {
  validatePeopleAvatars(b.people);
  return mutate(
    env,
    [
      // 备份里没有的订阅：它们的文件转为未关联并留下来源，不随恢复消失
      orphanFilesStmt(env, { keep: b.subscriptions.map((s) => s.id) }),
      env.DB.prepare('DELETE FROM subscriptions'),
      env.DB.prepare('DELETE FROM methods'),
      ...b.methods.map((m) => upsertStmt(env, 'methods', m.id, m)),
      ...b.subscriptions.map((s) => upsertStmt(env, 'subscriptions', s.id, s)),
      putKvStmt(env, 'people', b.people),
      ...(b.settings ? [putKvStmt(env, 'settings', b.settings)] : []),
      ...(b.fx ? [putKvStmt(env, 'fx', b.fx)] : []),
      ...b.fxDaily.map((d) => putFxDayStmt(env, d.date, d.rates, d.source)),
      ...(b.files ? restoreFilesStmts(env, b.files) : []),
      ...rotateGenerationStmts(env),
    ],
    undefined,
    extraStmts,
  );
}

/** 设置和改动的订阅在同一个 batch 里写入（D1 batch 是一个事务）：分类改名时不会只改了一半 */
export async function saveSettingsWithSubs(env: Env, settings: Settings, subs: Subscription[], expectedRev?: number): Promise<Revision> {
  return saveLedgerEdit(env, { settings, subscriptions: subs }, [], [], expectedRev);
}

/** 一次工具写入落到库里的样子：每条记录写成的 JSON 文本与删除的 id（同步批量执行在内存里应用同一份结果） */
export interface LedgerWrites {
  upserts: Array<{ table: Table; id: string; data: string }>;
  deletes: Array<{ table: Table; id: string }>;
  kv: Array<{ key: 'settings' | 'people' | 'prefs' | 'fx'; value: string }>;
}

export function ledgerEditWrites(
  patch: Partial<AppState>,
  deletedMethods: string[] = [],
  deletedSubscriptions: string[] = [],
  now = new Date().toISOString(),
): LedgerWrites {
  const kv = (['settings', 'people', 'prefs'] as const).filter((k) => patch[k] !== undefined);
  if (kv.includes('people')) validatePeopleAvatars(patch.people as Person[]);
  return {
    upserts: [
      ...(patch.subscriptions ?? []).map((s) => ({ table: 'subscriptions' as const, id: s.id, data: JSON.stringify(stamp(s, now)) })),
      ...(patch.methods ?? []).map((m) => ({ table: 'methods' as const, id: m.id, data: JSON.stringify(m) })),
    ],
    deletes: [
      ...deletedMethods.map((id) => ({ table: 'methods' as const, id })),
      ...deletedSubscriptions.map((id) => ({ table: 'subscriptions' as const, id })),
    ],
    kv: kv.map((key) => ({ key, value: JSON.stringify(patch[key]) })),
  };
}

export function ledgerWriteStmts(env: Env, w: LedgerWrites): D1PreparedStatement[] {
  return [
    ...w.upserts.map((u) =>
      env.DB.prepare(
        `INSERT INTO ${u.table} (id, data, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      ).bind(u.id, u.data),
    ),
    ...w.deletes.map((d) => env.DB.prepare(`DELETE FROM ${d.table} WHERE id = ?1`).bind(d.id)),
    ...w.kv.map((k) =>
      env.DB.prepare(
        "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).bind(k.key, k.value),
    ),
  ];
}

const activeCheckpoints = "FROM ledger_command_receipts WHERE checkpoint_json IS NOT NULL AND generation=(SELECT value FROM sync_meta WHERE key='generation')";

type LocalWrites = LedgerWrites & { fxDaily?: Map<string, string | null>; creditedMethods?: string[]; calibratedMethods?: string[] };
type FxDay = { date: string; rates: Record<string, number>; source: string };
type FxChange = { fill: FxDay; current?: FxTable } | { replace: FxDay[]; used?: Set<string> } | { removeSource: string };

function mergeHistoricalRow(
  existing: { source: string; rates: string },
  incomingRates: Record<string, number>,
  incomingSource: string,
): { rates: Record<string, number>; source: string } | undefined {
  const parsed = parseStoredRates(existing.rates);
  const merged: Record<string, number> = { ...parsed.rates };
  let added = 0;
  for (const [k, v] of Object.entries(incomingRates)) {
    if (validFxRate(v) && !(k in merged)) {
      merged[k] = v;
      added++;
    }
  }
  if (added === 0 && !((!parsed.ok || parsed.hasInvalid) && Object.keys(merged).length > 0)) return undefined;
  const source = incomingSource === 'ecb' && existing.source !== 'ecb' ? existing.source : incomingSource;
  return { rates: merged, source };
}

/** Retry only the local transaction. Network calls and rate validation have already finished. */
export async function saveFxChanges(env: Env, change: FxChange): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const expectedRev = currentGuard()?.expected ?? (await getRev(env));
    const fxDaily = new Map<string, string | null>();
    const writes: LocalWrites = { upserts: [], deletes: [], kv: [], fxDaily };
    const stmts: D1PreparedStatement[] = [];
    if ('removeSource' in change) {
      const rows = await env.DB.prepare('SELECT date FROM fx_daily WHERE source = ?1').bind(change.removeSource).all<{ date: string }>();
      for (const { date } of rows.results) fxDaily.set(date, null);
      if (fxDaily.size) stmts.push(env.DB.prepare('DELETE FROM fx_daily WHERE source = ?1').bind(change.removeSource));
    } else if ('fill' in change) {
      const { date, rates, source } = change.fill;
      if (change.current) {
        const stored = await getKv<FxTable>(env, 'fx');
        const storedTs = stored ? Date.parse(stored.fetchedAt) : NaN;
        const nextTs = Date.parse(change.current.fetchedAt);
        if (!(Number.isFinite(storedTs) && Number.isFinite(nextTs) && nextTs <= storedTs)) {
          writes.kv.push({ key: 'fx', value: JSON.stringify(change.current) });
        }
      }
      if (!(await env.DB.prepare('SELECT 1 FROM fx_daily WHERE date = ?1').bind(date).first())) {
        const data = JSON.stringify(rates);
        fxDaily.set(date, data);
        stmts.push(env.DB.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO NOTHING').bind(date, data, source));
      }
    } else {
      if (change.used) {
        const dates = change.replace.map((d) => d.date);
        const existingRows = dates.length
          ? (
              await env.DB.prepare(`SELECT date, source, rates FROM fx_daily WHERE date IN (${dates.map((_, i) => `?${i + 1}`).join(', ')})`)
                .bind(...dates)
                .all<{ date: string; source: string; rates: string }>()
            ).results
          : [];
        const byDate = new Map(existingRows.map((r) => [r.date, r]));
        for (const { date, rates, source } of change.replace) {
          const existing = byDate.get(date);
          if (!existing) {
            const clean: Record<string, number> = {};
            for (const [k, v] of Object.entries(rates)) {
              if (validFxRate(v)) clean[k] = v;
            }
            const data = JSON.stringify(clean);
            fxDaily.set(date, data);
            stmts.push(env.DB.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO NOTHING').bind(date, data, source));
          } else if (staleRow(existing, change.used)) {
            const merged = mergeHistoricalRow(existing, rates, source);
            if (merged) {
              const data = JSON.stringify(merged.rates);
              fxDaily.set(date, data);
              stmts.push(
                env.DB.prepare('UPDATE fx_daily SET rates = ?2, source = ?3 WHERE date = ?1 AND source = ?4 AND rates = ?5').bind(
                  date,
                  data,
                  merged.source,
                  existing.source,
                  existing.rates,
                ),
              );
            }
          }
        }
      } else {
        for (const { date, rates, source } of change.replace) {
          fxDaily.set(date, JSON.stringify(rates));
          stmts.push(putFxDayStmt(env, date, rates, source));
        }
      }
    }
    if (!stmts.length && !writes.kv.length) return 0;
    try {
      await commitEdit(env, writes, expectedRev, undefined, stmts);
      return fxDaily.size;
    } catch (e) {
      if (!(e instanceof RevConflictError) || currentGuard() || attempt >= 2) throw e;
    }
  }
}

// Derive both states from the same raw rows, including historical FX that the edit may bring into scope.
function editedState(rows: LedgerRows, w: LocalWrites) {
  const tableRows = (table: Table) => {
    const data = new Map(rows[table].map((raw) => [JSON.parse(raw).id as string, raw]));
    for (const u of w.upserts) if (u.table === table) data.set(u.id, u.data);
    for (const d of w.deletes) if (d.table === table) data.delete(d.id);
    return [...data.values()];
  };
  const kv = { ...rows.kv };
  for (const k of w.kv) kv[k.key] = k.value;
  let fxDaily = rows.fxDaily;
  if (w.fxDaily?.size) {
    const days = new Map(fxDaily.map(({ date, rates }) => [date, rates]));
    for (const [date, rates] of w.fxDaily) {
      if (rates === null) days.delete(date);
      else days.set(date, rates);
    }
    fxDaily = Array.from(days, ([date, rates]) => ({ date, rates }));
  }
  return deriveState({ ...rows, subscriptions: tableRows('subscriptions'), methods: tableRows('methods'), kv, fxDaily });
}

// Sync uses its own per-operation savepoints. All other edits reconcile here.
async function commitEdit(
  env: Env,
  w: LocalWrites,
  expectedRev?: number,
  extra?: D1PreparedStatement[],
  prefix: D1PreparedStatement[] = [],
): Promise<Revision> {
  const commit = (rev?: number, maintenance: D1PreparedStatement[] = []) => mutate(env, [...prefix, ...ledgerWriteStmts(env, w), ...maintenance], rev, extra);
  const probe = await env.DB.prepare(
    `SELECT (${revSql}) AS rev, EXISTS(SELECT 1 ${activeCheckpoints}) AS active,
    (SELECT value FROM sync_meta WHERE key='mode') AS mode`,
  ).first<{ rev: number; active: number; mode: string }>();
  if (probe?.rev == null) throw new Error('Missing ledger revision');
  const creditedMethods = w.creditedMethods ?? [];
  if (!probe.active && !(creditedMethods.length && syncEnabled(probe.mode))) return commit(expectedRev ?? (currentGuard() ? undefined : probe.rev));
  const [meta, receipts, ...snapshot] = await env.DB.batch([
    env.DB.prepare("SELECT key,value FROM sync_meta WHERE key IN ('generation','mode')"),
    env.DB.prepare(`SELECT * ${activeCheckpoints}`),
    ...ledgerReadStmts(env).slice(0, 4),
  ]);
  const { generation, mode } = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const rows = ledgerRows(snapshot);
  const before = deriveState(rows);
  const after = editedState(rows, w);
  let repriced = false;
  const guards: D1PreparedStatement[] = [];
  const updates: D1PreparedStatement[] = [];
  const groups = new Map<string, Map<string, KernelReceiptRecord>>();
  for (const r of receipts.results as KernelReceiptRecord[]) {
    let id: unknown;
    try {
      id = JSON.parse(r.checkpoint_json!)?.methodId;
    } catch {
      /* Retire unreadable metadata by receipt id. */
    }
    if (typeof id !== 'string' || !id) {
      guards.push(checkpointGuardStmt(env, r.command_id, r));
      updates.push(env.DB.prepare('UPDATE ledger_command_receipts SET checkpoint_json=NULL WHERE command_id=?1').bind(r.command_id));
      continue;
    }
    const group = groups.get(id) ?? new Map<string, KernelReceiptRecord>();
    group.set(r.command_id, r);
    groups.set(id, group);
  }
  if (syncEnabled(mode)) for (const id of creditedMethods) if (!groups.has(id)) groups.set(id, new Map());
  // A broken chain must not discard another wallet's valid checkpoints.
  for (const [id, group] of groups) {
    const records = [...group.values()];
    // A confirmed calibration supersedes the chain even when its anchor is unchanged.
    if (w.calibratedMethods?.includes(id)) {
      for (const row of records) guards.push(checkpointGuardStmt(env, row.command_id, row));
      updates.push(clearMethodCheckpointsStmt(env, id));
      continue;
    }
    const old = before.methods.find((m) => m.id === id);
    const next = after.methods.find((m) => m.id === id);
    let credit: KernelReceiptRecord | undefined;
    let prior = before;
    if (creditedMethods.includes(id) && old && next?.balanceAsOf) {
      const amount = verifyCredit(old, next, before, next.balanceAsOf);
      if (amount !== undefined && Number.isFinite(amount) && amount > 0) {
        const extension = await legacyCredit(before, group, generation, old, next, next.balanceAsOf, amount, new Date().toISOString());
        if (extension.ok && extension.receipt && !extension.clearedReceiptIds.length) {
          // Direct writes have no replay id. A later calibration may make the same payload valid again.
          credit = { ...extension.receipt, command_id: 'legacy:' + crypto.randomUUID(), op_name: 'legacy_top_up' };
          group.set(credit.command_id, credit);
          for (const row of extension.updatedReceipts) group.set(row.command_id, row);
          // Reconcile the new credit against any cash changes in the same transaction.
          prior = { ...before, methods: before.methods.map((m) => (m.id === id ? next : m)) };
        }
      }
    }
    if (!group.size) continue;
    const result = await evaluateCreditReconciliation(prior, after, group, generation);
    if (!credit && result.ok && !result.updatedReceipts.length && !result.clearedReceiptIds.length) continue;
    for (const row of records) guards.push(checkpointGuardStmt(env, row.command_id, row));
    if (!result.ok || result.clearedReceiptIds.length) {
      updates.push(clearMethodCheckpointsStmt(env, id));
      continue;
    }
    if (credit) {
      guards.push(
        env.DB.prepare("INSERT INTO write_cas(ok) SELECT 0 WHERE (SELECT value FROM sync_meta WHERE key='generation') IS NOT ?1").bind(generation),
        checkpointGuardStmt(env, credit.command_id),
      );
      updates.push(
        env.DB.prepare('INSERT INTO ledger_command_receipts(command_id,op_name,payload_hash,generation,checkpoint_json,applied_at) VALUES(?,?,?,?,?,?)').bind(
          credit.command_id,
          credit.op_name,
          credit.payload_hash,
          generation,
          credit.checkpoint_json,
          credit.applied_at,
        ),
      );
      for (const row of records) {
        const updated = group.get(row.command_id)!;
        if (updated !== row)
          updates.push(
            env.DB.prepare('UPDATE ledger_command_receipts SET checkpoint_json=?1 WHERE command_id=?2').bind(updated.checkpoint_json, row.command_id),
          );
      }
    }
    for (const method of result.updatedMethods) {
      repriced = true;
      const entry = w.upserts.findLast((u) => u.table === 'methods' && u.id === id);
      if (entry) entry.data = JSON.stringify(method);
      else w.upserts.push({ table: 'methods', id, data: JSON.stringify(method) });
    }
    for (const row of result.updatedReceipts)
      updates.push(env.DB.prepare('UPDATE ledger_command_receipts SET checkpoint_json=?1 WHERE command_id=?2').bind(row.checkpoint_json, row.command_id));
  }
  const revision = await commit(expectedRev ?? before.rev, [...guards, ...updates]);
  return repriced ? { ...revision, refresh: true } : revision;
}

/** Atomic multi-entity tool write: never leave a migration or settings/prefs edit half-applied. */
export async function saveLedgerEdit(
  env: Env,
  patch: Partial<AppState>,
  deletedMethods: string[] = [],
  deletedSubscriptions: string[] = [],
  expectedRev?: number,
  extraStmts?: D1PreparedStatement[],
  creditedMethods?: string[],
  calibratedMethods?: string[],
): Promise<Revision> {
  // 删除订阅：文件保留，转为未关联并记下来源（须在删除之前）
  const orphan = deletedSubscriptions.length ? [orphanFilesStmt(env, { ids: deletedSubscriptions })] : [];
  return commitEdit(
    env,
    { ...ledgerEditWrites(patch, deletedMethods, deletedSubscriptions), creditedMethods, calibratedMethods },
    expectedRev,
    extraStmts,
    orphan,
  );
}
