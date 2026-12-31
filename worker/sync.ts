// App 同步协议 v1（docs/sync-api.md）：GET hello、POST sync（推拉合一）。
// 执行分两段：prepareSync 读一份一致快照，在内存行上用 BatchStore + 现有写工具逐个执行（每个操作一个保存点）；
// commitSync 一个 D1 batch：首条守卫核对 head、代际与本安装的行未变，再写账本差异、行与拒绝，变了整批回滚，重算最多 3 次后 503。
// 网页、MCP 等现有路径不经过这里。同步默认休眠（sync-mode.ts）：未启用时 POST sync 回 409 sync_disabled，不返回不完整的数据。
import pkg from '../package.json' with { type: 'json' };
import type { LiveCapability } from '../shared/live-protocol.ts';
import {
  unboundMethodsBetween,
  MAX_MUTATIONS,
  MIN_CLIENT_PROTOCOL,
  PAGE_BYTES,
  SYNC_PROTOCOL,
  parseCapabilities,
  computeViewId,
  encodeRejectReason,
  EMPTY_CAPABILITIES,
  SERVER_CAPABILITIES,
  parseRejectReason,
  type LedgerCapabilities,
  type SyncViewId,
  type RejectCode,
} from '../shared/sync-check.ts';
import type { Subscription } from '../shared/types.ts';
import { SCHEMA_FIELDS, inspectLedgerRequirements, projectDoc, type ProjectionContext } from '../shared/sync-projection.ts';
import type { Env } from './env.ts';
import type { SyncIdentity } from './sync-auth.ts';
import { ensureMigrated } from './migrate.ts';
import { parseStoredRates } from './fx.ts';
import { loadState, rotateGenerationStmts } from './store.ts';
import { expandSyncMutations, isMethodDelete, OP_VERSIONS, parseOpName, SyncExec, type PinnedDelete, type SyncOp } from './sync-ops.ts';
import { BatchStore, batchReadStmts } from './sync-store.ts';
import { forgetHostedSync, syncEnabled } from './sync-mode.ts';

export interface SyncRequest {
  client?: LedgerCapabilities;
  view?: SyncViewId;
  protocol: number;
  reqId: string;
  installId: string;
  ledgerId: string | null;
  register: boolean;
  drEpoch: string | null;
  cookie: { gen: string; seq: number } | null;
  ackedMid: number;
  mutations: Array<{ mid: number; op: SyncOp & { tid?: unknown } }>;
}

export interface Rejection {
  mid: number;
  code: RejectCode;
  detail: string;
  reason?: string;
  failedIndex?: number;
}

/**
 * 托管方注入的已验证主体（自部署不传：单用户，不做归属核对）。
 * - owner：稳定的设备／令牌家族标识。安装首次写入 sync_clients 时记下，之后该安装的进度、拒绝与作废只对同一 owner 开放，
 *   别的 owner 一律 403 install_owner_mismatch（不回进度、不改状态）。owner 不随刷新令牌变化；重新授权得到新 owner，
 *   旧 installId 不能换绑，客户端须换新 installId 重新注册（未确认的本地变更按首连合并处理）。
 * - canWrite：false = 只读令牌，任何会写 sync_clients 的结果（注册、推进、作废、记一次未知安装）都 403 insufficient_scope。
 */
export interface SyncPrincipal {
  owner?: string;
  canWrite?: boolean;
}

export interface SyncOptions {
  /** 已验证主体（托管方传入）；不传 = 自部署单用户 */
  principal?: SyncPrincipal;
  /** 单页对象字节上限（测试用小值验证分页）；默认 PAGE_BYTES */
  pageBytes?: number;
  /** 测试旁路：提交成功后回报每个执行过的操作（op.tid 原样带回）；不属于协议 */
  onCommitted?: (executed: Array<{ tid: unknown; ok: boolean; code?: RejectCode }>) => void;
  /** 测试钩子：第 3 步算完、第 4 步提交前（制造读算写交错） */
  beforeCommit?: () => Promise<void> | void;
  /** last_seen 的时间（毫秒） */
  now?: () => number;
  /** 实时提醒能力（shared/live-protocol.ts）：传入时鉴权且已启用同步的 hello 带上 live；不传 = 不支持，App 照常轮询 */
  live?: LiveCapability | null;
}

type Prepared =
  | { kind: 'error'; status: number; code: string; view?: string }
  | { kind: 'mismatch'; ledgerId: string }
  | { kind: 'gone'; ledgerId: string; drEpoch: string; row: ClientRow | null; insert: boolean; mark: boolean; last: number; rejections: Rejection[] }
  | {
      kind: 'run';
      ledgerId: string;
      drEpoch: string;
      gen: string;
      head: number;
      rev: number | null;
      projection: ProjectionContext;
      row: ClientRow | null;
      last: number;
      expected: number | null;
      rejections: Rejection[];
      fresh: Rejection[];
      executed: Array<{ tid: unknown; ok: boolean; code?: RejectCode }>;
      rotate: boolean;
      store: BatchStore | null;
    };

interface ClientRow {
  last: number;
  gone: number;
  owner: string | null;
}

export class SyncHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isStr = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/** 整请求校验（sync-design 3.5）：格式错误 400，协议或操作版本不认识 426，超量 413 */
export function parseSyncRequest(body: unknown): SyncRequest {
  return preflight(body).req;
}

function preflight(body: unknown) {
  const b = body as Record<string, unknown>;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new SyncHttpError(400, 'invalid_request');
  if (!isInt(b.protocol, 1)) throw new SyncHttpError(400, 'invalid_request');
  if (b.protocol < MIN_CLIENT_PROTOCOL) throw new SyncHttpError(426, 'client_too_old');
  if (b.protocol > SYNC_PROTOCOL) throw new SyncHttpError(426, 'server_too_old');
  if (!isStr(b.installId)) throw new SyncHttpError(400, 'invalid_request');
  if (b.ledgerId != null && !isStr(b.ledgerId)) throw new SyncHttpError(400, 'invalid_request');
  if (b.drEpoch != null && !isStr(b.drEpoch)) throw new SyncHttpError(400, 'invalid_request');
  const c = b.cookie as Record<string, unknown> | null | undefined;
  if (c != null && (typeof c !== 'object' || !isStr(c.gen) || !isInt(c.seq))) throw new SyncHttpError(400, 'invalid_request');
  const ackedMid = b.ackedMid ?? 0;
  if (!isInt(ackedMid)) throw new SyncHttpError(400, 'invalid_request');
  const muts = b.mutations ?? [];
  if (!Array.isArray(muts)) throw new SyncHttpError(400, 'invalid_request');
  if (muts.length > MAX_MUTATIONS) throw new SyncHttpError(413, 'too_many_mutations');
  let prev = 0;
  for (const m of muts as Array<Record<string, unknown>>) {
    if (!m || typeof m !== 'object' || !isInt(m.mid, 1) || m.mid <= prev || !m.op || typeof m.op !== 'object') throw new SyncHttpError(400, 'invalid_request');
    prev = m.mid;
    if (!parseOpName((m.op as SyncOp).name)) throw new SyncHttpError(426, 'op_version');
  }
  let client;
  try {
    client = parseCapabilities(b.client);
  } catch {
    throw new SyncHttpError(400, 'invalid_capabilities');
  }
  if (b.view !== undefined && !isStr(b.view)) throw new SyncHttpError(400, 'invalid_request');
  if (muts.length > 1 && muts.some((m) => parseOpName(m.op.name)?.base === 'import_ledger')) throw new SyncHttpError(400, 'invalid_request');
  let expanded;
  try {
    expanded = expandSyncMutations(muts);
  } catch {
    throw new SyncHttpError(400, 'invalid_atomic');
  }
  if (expanded.length > MAX_MUTATIONS) throw new SyncHttpError(413, 'too_many_mutations');
  const req: SyncRequest = {
    client,
    view: b.view as string | undefined,
    protocol: b.protocol,
    reqId: typeof b.reqId === 'string' ? b.reqId : '',
    installId: b.installId,
    ledgerId: (b.ledgerId as string | null | undefined) ?? null,
    register: b.register === true,
    drEpoch: (b.drEpoch as string | null | undefined) ?? null,
    cookie: c ? { gen: c.gen as string, seq: c.seq as number } : null,
    ackedMid,
    mutations: muts as SyncRequest['mutations'],
  };
  return { req, expanded };
}

const rejectionsStmt = (env: Env, installId: string, after: number) =>
  env.DB.prepare('SELECT mutation_id AS mid, code, detail FROM sync_rejections WHERE install_id = ?1 AND mutation_id > ?2 ORDER BY mutation_id').bind(
    installId,
    after,
  );

/** 第 2、3 步：读一致快照、判定资格、在内存行上执行。不写库 */
export async function prepareSync(env: Env, req: SyncRequest, principal?: SyncPrincipal, pinnedDeletes = new Map<string, PinnedDelete>()): Promise<Prepared> {
  return prepareValidated(env, preflight(req), principal, pinnedDeletes);
}

async function prepareValidated(
  env: Env,
  { req, expanded }: ReturnType<typeof preflight>,
  principal: SyncPrincipal | undefined,
  pinnedDeletes: Map<string, PinnedDelete>,
): Promise<Prepared> {
  const needLedger = req.mutations.length > 0 || SCHEMA_FIELDS.length > 0;
  const reads = [
    env.DB.prepare('SELECT key, value FROM sync_meta'),
    env.DB.prepare('SELECT seq FROM sync_head'),
    env.DB.prepare('SELECT last_mutation_id AS last, gone, owner FROM sync_clients WHERE install_id = ?1').bind(req.installId),
    rejectionsStmt(env, req.installId, req.ackedMid),
    ...(needLedger ? batchReadStmts(env) : [env.DB.prepare("SELECT value FROM kv WHERE key='rev'")]),
  ];
  const results = await env.DB.batch(reads);
  const meta = Object.fromEntries((results[0].results as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
  const head = Number((results[1].results[0] as { seq: number } | undefined)?.seq ?? 0);
  const row = (results[2].results[0] as ClientRow | undefined) ?? null;
  const rejections = results[3].results as unknown as Rejection[];
  const { generation: gen, ledgerId, drEpoch } = meta;
  // 休眠时 sync_objects 不完整（没有触发器），不能回任何进度或数据
  if (!syncEnabled(meta.mode)) return { kind: 'error', status: 409, code: 'sync_disabled' };

  // 写入资格（sync-design 3.2）：注册是单独一步、不带操作；未绑定账本只许纯拉取
  if (req.register && req.mutations.length) return { kind: 'error', status: 400, code: 'register_with_mutations' };
  if (!req.ledgerId && req.mutations.length) return { kind: 'error', status: 400, code: 'ledger_required' };
  if (req.ledgerId && req.ledgerId !== ledgerId) return { kind: 'mismatch', ledgerId };
  // 归属：安装属于首次写入它的主体；别的主体不得读进度、拒绝，也不得推进或作废它
  if (principal?.owner !== undefined && row && row.owner !== principal.owner) return { kind: 'error', status: 403, code: 'install_owner_mismatch' };
  const readOnly = principal?.canWrite === false;
  const denied: Prepared = { kind: 'error', status: 403, code: 'insufficient_scope' };
  const gone = (insert: boolean, mark: boolean): Prepared =>
    readOnly && (insert || mark) ? denied : { kind: 'gone', ledgerId, drEpoch, row, insert, mark, last: row?.last ?? 0, rejections };
  if (row?.gone) return gone(false, false);
  // 灾备纪元：只有从未见过纪元的首装注册可以为空
  if (req.drEpoch ? req.drEpoch !== drEpoch : !req.register) return gone(!row, !!row);
  // 只有显式注册过的安装有写入资格；物理回滚抹掉了注册或进度 → 作废
  if (!row && !req.register) return gone(true, false);
  if (row && req.ackedMid > row.last) return gone(false, true);
  // 物理回滚可能只抹掉其他端的写入，本机 ackedMid 仍相同。不能沿用超过当前库的游标或执行旧操作。
  if (row && req.cookie?.gen === gen && req.cookie.seq > head) return gone(false, true);

  if (readOnly && (!row || req.mutations.length)) return denied;

  const capabilities = req.client ?? EMPTY_CAPABILITIES;
  const store = needLedger ? new BatchStore(results.slice(4)) : null;
  const ledger = inspectLedgerRequirements(SCHEMA_FIELDS.length && store ? await store.loadState() : { subscriptions: [], methods: [] });
  const view = computeViewId(capabilities, ledger.activeSchema);
  if (req.view !== undefined && req.view !== view) return { kind: 'error', status: 409, code: 'projection_changed', view };
  const projection = { view, capabilities };
  let last = row?.last ?? 0;
  let expected: number | null = null;
  let rotate = false;
  const fresh: Rejection[] = [];
  const executed: Array<{ tid: unknown; ok: boolean; code?: RejectCode }> = [];
  if (store) {
    const exec = new SyncExec(env, store, projection, gen, pinnedDeletes);
    // Builds 260-263 sent the deletion first. Other legacy builds sent the unbindings first.
    const legacyOrder = !projection.capabilities.protocol.includes('method.delete.v1');
    const batchInitialLast = last;
    const deletes = new Set(expanded.filter(({ mid, op }) => mid > last && isMethodDelete(op)).map(({ mid }) => mid));
    const batchStart = deletes.size ? store.savepoint() : undefined;
    const defaultMethod = () => (store.rawKv('settings') as { defaultMethodId?: string } | undefined)?.defaultMethodId;
    const abortedMids = new Map<number, { code: RejectCode; methodId: string }>();
    const deletedByMid = new Map<number, string[]>();
    while (true) {
      if (batchStart !== undefined && abortedMids.size) store.rollback(batchStart);
      last = batchInitialLast;
      expected = null;
      rotate = false;
      fresh.length = 0;
      executed.length = 0;
      const unboundByMid = new Map<number, string[]>();
      const failedMethodDeletes: { deleteMid: number; targets: string[]; code: RejectCode }[] = [];
      for (const m of req.mutations) {
        if (m.mid <= last) continue;
        if (m.mid > last + 1) {
          expected = last + 1; // 编号缺口：本批其余不执行
          break;
        }
        const abort = abortedMids.get(m.mid);
        if (abort) {
          // A rolled-back rename can make the same name resolve to an unrelated card.
          const deleted = deletedByMid.get(m.mid)?.filter((id) => store.raw('methods', id));
          if (deleted?.length) failedMethodDeletes.push({ deleteMid: m.mid, targets: deleted, code: abort.code });
          fresh.push({ mid: m.mid, code: abort.code, detail: encodeRejectReason('cascade_aborted', 'method/' + abort.methodId) });
          if (!m.op.name.startsWith('noop@')) executed.push({ tid: m.op.tid, ok: false, code: abort.code });
          last = m.mid;
          continue;
        }
        const sp = store.savepoint();
        const beforeDefault = batchStart && defaultMethod();
        const r = await exec.run(m.op, m.mid);
        if (!r.ok) {
          store.rollback(sp);
          fresh.push({ mid: m.mid, code: r.code, detail: r.detail });
          const targets = r.failedDeleteTargets?.filter((id) => store.raw('methods', id) !== undefined);
          if (targets?.length) failedMethodDeletes.push({ deleteMid: m.mid, targets, code: r.code });
        } else {
          if (r.rotate) rotate = true;
          if (batchStart) {
            const lost = new Set(unboundMethodsBetween(undefined, undefined, beforeDefault, defaultMethod()));
            // The savepoint includes every subscription, even those removed by an atomic child.
            for (const [id, raw] of sp.subscriptions) {
              if (!store.subscriptionChanged(id, raw)) continue;
              const after = store.raw('subscriptions', id) as Subscription | undefined;
              for (const methodId of unboundMethodsBetween(JSON.parse(raw), after)) lost.add(methodId);
            }
            if (lost.size) {
              unboundByMid.set(m.mid, [...lost]);
              if (deletes.has(m.mid)) {
                const remaining = new Set(store.ids('methods'));
                deletedByMid.set(
                  m.mid,
                  [...sp.methods.keys()].filter((id) => !remaining.has(id)),
                );
              }
            }
          }
        }
        if (!m.op.name.startsWith('noop@')) executed.push({ tid: m.op.tid, ok: r.ok, ...(r.ok ? {} : { code: r.code }) });
        last = m.mid; // 语义失败也推进
      }
      if (!failedMethodDeletes.length) break;
      let added = false;
      for (const [mid, ids] of unboundByMid) {
        if (abortedMids.has(mid)) continue;
        for (const failure of failedMethodDeletes) {
          if (legacyOrder ? mid === failure.deleteMid : mid >= failure.deleteMid) continue;
          const methodId = ids.find((id) => failure.targets.includes(id));
          if (!methodId) continue;
          abortedMids.set(mid, { code: failure.code, methodId });
          added = true;
          break;
        }
      }
      if (!added) break;
    }
  }
  const rev = store ? store.initialRev() : results[4].results.length ? Number((results[4].results[0] as { value: string }).value) : null;
  return { kind: 'run', rev, projection, ledgerId, drEpoch, gen, head, row, last, expected, rejections, fresh, executed, rotate, store };
}

const utf8 = new TextEncoder();

const casFail = (e: unknown) => e instanceof Error && /CHECK constraint failed/i.test(e.message);
const casStmt = (env: Env) => env.DB.prepare('INSERT INTO sync_cas (ok) SELECT changes() = 1');

/** 第 4 步：一个 batch 提交。返回 false = 快照已变，需要重算 */
export async function commitSync(env: Env, req: SyncRequest, p: Prepared, opts: SyncOptions = {}): Promise<boolean> {
  const now = new Date(opts.now?.() ?? Date.now()).toISOString();
  const owner = opts.principal?.owner ?? null;
  const stmts: D1PreparedStatement[] = [];
  if (p.kind === 'gone') {
    if (p.insert)
      stmts.push(
        env.DB.prepare(
          'INSERT INTO sync_clients (install_id, last_mutation_id, last_seen, gone, owner) VALUES (?1, 0, ?2, 1, ?3) ON CONFLICT(install_id) DO NOTHING',
        ).bind(req.installId, now, owner),
        casStmt(env),
      );
    if (p.mark)
      stmts.push(
        env.DB.prepare('UPDATE sync_clients SET gone = 1 WHERE install_id = ?1 AND last_mutation_id IS ?2 AND gone = 0 AND owner IS ?3').bind(
          req.installId,
          p.row!.last,
          p.row!.owner,
        ),
        casStmt(env),
      );
  } else if (p.kind === 'run') {
    const changed = p.executed.length > 0 || p.fresh.length > 0 || p.last !== (p.row?.last ?? 0) || !p.row;
    if (!changed) return true; // 纯拉取或全部重发：没有要写的
    stmts.push(
      env.DB.prepare(
        "INSERT INTO sync_cas (ok) SELECT (SELECT seq FROM sync_head) IS ?1 AND (SELECT value FROM sync_meta WHERE key = 'generation') = ?2 AND (SELECT CAST(value AS INTEGER) FROM kv WHERE key='rev') IS ?3",
      ).bind(p.head, p.gen, p.rev),
    );
    if (!p.row)
      stmts.push(
        env.DB.prepare(
          'INSERT INTO sync_clients (install_id, last_mutation_id, last_seen, gone, owner) VALUES (?1, ?2, ?3, 0, ?4) ON CONFLICT(install_id) DO NOTHING',
        ).bind(req.installId, p.last, now, owner),
      );
    else
      stmts.push(
        env.DB.prepare(
          'UPDATE sync_clients SET last_mutation_id = ?1, last_seen = ?2 WHERE install_id = ?3 AND last_mutation_id IS ?4 AND gone = 0 AND owner IS ?5',
        ).bind(p.last, now, req.installId, p.row.last, p.row.owner),
      );
    stmts.push(casStmt(env), ...(p.store?.commitStmts(env) ?? []));
    for (const r of p.fresh)
      stmts.push(
        env.DB.prepare('INSERT OR REPLACE INTO sync_rejections (install_id, mutation_id, code, detail) VALUES (?1, ?2, ?3, ?4)').bind(
          req.installId,
          r.mid,
          r.code,
          r.detail,
        ),
      );
    if (p.rotate) stmts.push(...rotateGenerationStmts(env));
  } else return true;
  if (!stmts.length) return true;
  stmts.push(env.DB.prepare('DELETE FROM sync_cas'));
  try {
    await env.DB.batch(stmts);
    return true;
  } catch (e) {
    if (casFail(e)) return false;
    throw e;
  }
}

/** 拉取一页：cookie.seq 只越过已交付的对象；代际不符或无 cookie = 从 0 全量（只发未删除） */
export async function changesSince(
  env: Env,
  cookie: SyncRequest['cookie'],
  pageBytes = PAGE_BYTES,
  projection: ProjectionContext = { view: 'ledger.v1', capabilities: EMPTY_CAPABILITIES },
) {
  const LIMIT = 1000;
  const doc = `CASE o.kind
      WHEN 'sub' THEN (SELECT data FROM subscriptions WHERE id = o.id)
      WHEN 'method' THEN (SELECT data FROM methods WHERE id = o.id)
      WHEN 'kv' THEN (SELECT value FROM kv WHERE key = o.id)
      WHEN 'fx' THEN (SELECT json_object('rawRates', rates, 'source', source) FROM fx_daily WHERE date = o.id) END`;
  const [g, rows, fx, m, ...stateRows] = await env.DB.batch([
    env.DB.prepare("SELECT value FROM sync_meta WHERE key = 'generation'"),
    env.DB.prepare(
      `SELECT o.kind, o.id, o.seq, o.deleted, ${doc} AS doc FROM sync_objects o
       WHERE o.seq > CASE WHEN ?1 IS NULL OR ?1 <> (SELECT value FROM sync_meta WHERE key = 'generation') THEN 0 ELSE ?2 END
         AND (o.deleted = 0 OR (?1 IS NOT NULL AND ?1 = (SELECT value FROM sync_meta WHERE key = 'generation')))
       ORDER BY o.seq LIMIT ${LIMIT}`,
    ).bind(cookie?.gen ?? null, cookie?.seq ?? 0),
    env.DB.prepare("SELECT value FROM kv WHERE key = 'fx'"),
    env.DB.prepare("SELECT value FROM sync_meta WHERE key = 'mode'"),
    ...(SCHEMA_FIELDS.length ? batchReadStmts(env) : []),
  ]);
  // 与对象在同一份快照里核对：提交之后、拉取之前被停用（吊销最后一个令牌）也不会交出被清空的对象表
  if (!syncEnabled((m.results[0] as { value: string } | undefined)?.value)) throw new SyncHttpError(409, 'sync_disabled');
  const gen = (g.results[0] as { value: string }).value;
  const full = !cookie || cookie.gen !== gen;
  const list = rows.results as Array<{ kind: string; id: string; seq: number; deleted: number; doc: string | null }>;
  const objects: Array<[string, unknown]> = [];
  let bytes = 0;
  let seq = full ? 0 : cookie!.seq;
  let more = list.length === LIMIT;
  for (const r of list) {
    const key = `${r.kind}/${r.id}`;
    let d: unknown = r.deleted || r.doc == null ? null : JSON.parse(r.doc);
    if (r.kind === 'fx' && d && typeof d === 'object' && !Array.isArray(d)) {
      const fxDoc = d as { rawRates?: unknown; source?: unknown };
      const parsed = typeof fxDoc.rawRates === 'string' ? parseStoredRates(fxDoc.rawRates) : undefined;
      d = parsed?.ok ? { rates: parsed.rates, source: fxDoc.source } : null;
    }
    d = projectDoc(key, d, projection) ?? null;
    const text = d === null ? '' : JSON.stringify(d);
    const size = utf8.encode(key).length + utf8.encode(text).length;
    if (objects.length && bytes + size > pageBytes) {
      more = true;
      break;
    }
    if (!(full && d === null)) objects.push([key, d]);
    bytes += size;
    seq = r.seq;
  }
  const fxValue = (fx.results[0] as { value: string } | undefined)?.value;
  const ledger = inspectLedgerRequirements(stateRows.length ? await new BatchStore(stateRows).loadState() : { subscriptions: [], methods: [] });
  return {
    ledger,
    view: computeViewId(projection.capabilities, ledger.activeSchema),
    full,
    objects,
    cookie: { gen, seq },
    more,
    fx: fxValue ? JSON.parse(fxValue) : null,
  };
}

function exposeRejection(r: Rejection): Rejection {
  const parsed = parseRejectReason(r.detail);
  const child = parsed.reason === 'atomic_child_failed' ? /^atomic\[(\d+)\]:/.exec(parsed.detail) : null;
  return { ...r, ...parsed, ...(child ? { failedIndex: Number(child[1]) } : {}) };
}
const RETRIES = 3;

/** POST /sync：prepare + commit，快照变了重算，最多 3 次，仍冲突 503 */
export async function runSync(env: Env, req: SyncRequest, opts: SyncOptions = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  let validated;
  try {
    validated = preflight(req);
  } catch (e) {
    if (e instanceof SyncHttpError) return { status: e.status, body: { error: e.code, code: e.code } };
    throw e;
  }
  req = validated.req;
  // 表结构迁移按库只做一次；一次性数据迁移（与 GET /api/state 同一路径）先落库，迁移写入正常涨序号（sync-design 5.4）
  await ensureMigrated(env);
  if (req.mutations.length) await loadState(env);
  // Re-reading the ledger must not redirect a named delete to a different wallet.
  const pinnedDeletes = new Map<string, PinnedDelete>();
  for (let i = 0; i < RETRIES; i++) {
    const p = await prepareValidated(env, validated, opts.principal, pinnedDeletes);
    if (p.kind === 'error') return { status: p.status, body: { error: p.code, code: p.code, ...(p.view ? { view: p.view } : {}) } };
    if (p.kind === 'mismatch') return { status: 200, body: { reqId: req.reqId, ledgerMismatch: true, ledgerId: p.ledgerId } };
    await opts.beforeCommit?.();
    if (!(await commitSync(env, req, p, opts))) continue;
    if (p.kind === 'gone')
      return {
        status: 200,
        body: { reqId: req.reqId, ledgerId: p.ledgerId, drEpoch: p.drEpoch, gone: { lastMutationId: p.last, rejections: p.rejections.map(exposeRejection) } },
      };
    opts.onCommitted?.(p.executed);
    let page: Awaited<ReturnType<typeof changesSince>>;
    try {
      page = await changesSince(env, req.cookie, opts.pageBytes, p.projection);
    } catch (e) {
      if (e instanceof SyncHttpError) return { status: e.status, body: { error: e.code, code: e.code } };
      throw e;
    }
    return {
      status: 200,
      body: {
        reqId: req.reqId,
        ledgerId: p.ledgerId,
        drEpoch: p.drEpoch,
        lastMutationId: p.last,
        expected: p.expected,
        rejections: [...p.rejections, ...p.fresh].filter((r) => r.mid > req.ackedMid).map(exposeRejection),
        ...page,
      },
    };
  }
  return { status: 503, body: { error: 'conflict', code: 'conflict' } };
}

/**
 * GET hello：协议、操作版本、引擎版本；鉴权后附账本规模与 ledgerId（首次连接判断）。
 * opts.live：鉴权且同步已启用时原样附上 live（实时提醒的传输方式与路径）；匿名与休眠时不带，匿名 hello 不透露运行方式。
 */
export async function hello(env: Env, authed: boolean, opts: { live?: LiveCapability | null } = {}) {
  const base = { capabilities: SERVER_CAPABILITIES, protocol: SYNC_PROTOCOL, minClientProtocol: MIN_CLIENT_PROTOCOL, ops: OP_VERSIONS, engine: pkg.version };
  if (!authed) return base;
  const [subs, methods, people, meta, mode] = await env.DB.batch([
    env.DB.prepare('SELECT count(*) AS n FROM subscriptions'),
    env.DB.prepare('SELECT count(*) AS n FROM methods'),
    env.DB.prepare("SELECT coalesce(json_array_length(value), 0) AS n FROM kv WHERE key = 'people'"),
    env.DB.prepare("SELECT value FROM sync_meta WHERE key = 'ledgerId'"),
    env.DB.prepare("SELECT value FROM sync_meta WHERE key = 'mode'"),
  ]);
  const n = (r: D1Result) => Number((r.results[0] as { n: number } | undefined)?.n ?? 0);
  const enabled = syncEnabled((mode.results[0] as { value: string } | undefined)?.value);
  const ledger = enabled ? inspectLedgerRequirements(SCHEMA_FIELDS.length ? await loadState(env, false) : { subscriptions: [], methods: [] }) : undefined;
  return {
    ...base,
    ...(ledger ? { ledger, view: computeViewId(SERVER_CAPABILITIES, ledger.activeSchema) } : {}),
    counts: { sub: n(subs), method: n(methods), people: n(people) },
    ledgerId: (meta.results[0] as { value: string } | undefined)?.value ?? null,
    // 休眠时 hello 照常回 200，POST sync 才回 409 sync_disabled；App 可据此提前提示
    syncEnabled: enabled,
    ...(enabled && opts.live ? { live: opts.live } : {}),
  };
}

/**
 * 同步接口的处理器，可单独挂载。path 为挂载点之后的部分：'hello' 或 'sync'。
 * identity：调用方已验证的同步主体（aud=sync）；未验证传 null。自部署由 index.ts 用同步令牌验出，
 * 官方托管由外层验过自己的 aud=sync 令牌后注入，本函数不验令牌。
 */
export async function syncHandler(req: Request, env: Env, path: string, identity: SyncIdentity | null, opts: SyncOptions = {}): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
  const authed = identity?.aud === 'sync';
  if (path === 'hello' && req.method === 'GET') return (await ensureMigrated(env), json(await hello(env, authed, { live: opts.live })));
  if (path !== 'sync') return json({ error: 'not_found' }, 404);
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
  if (!authed) return Response.json({ error: 'invalid_token', code: 'invalid_token' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_request', code: 'invalid_request' }, 400);
  }
  try {
    const principal = identity!.owner !== undefined || identity!.canWrite !== undefined ? { owner: identity!.owner, canWrite: identity!.canWrite } : undefined;
    const r = await runSync(env, parseSyncRequest(body), { ...opts, ...(principal ? { principal } : {}) });
    const response = json(r.body, r.status);
    // 账本不匹配、安装作废也可能返回 200。只有完整拉取且没有编号缺口和未确认拒绝才记时间。
    if (
      identity?.onSynced &&
      !req.signal.aborted &&
      r.status === 200 &&
      r.body.more === false &&
      r.body.expected === null &&
      Array.isArray(r.body.rejections) &&
      !r.body.rejections.length
    ) {
      await identity.onSynced().catch(() => console.warn('[sync] Could not record sync time'));
    }
    return response;
  } catch (e) {
    if (e instanceof SyncHttpError) return json({ error: e.code, code: e.code }, e.status);
    throw e;
  }
}

/**
 * 灾备规程（sync-design 第 7 节）：物理回滚之后、恢复服务之前执行一次。
 * 所有安装作废，代际与灾备纪元换新随机值；回滚点之后已确认的变化随回滚丢失，可由设备「用这台设备的账本恢复服务器」找回。
 */
export async function disasterRecovery(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('UPDATE sync_clients SET gone = 1 WHERE gone = 0'),
    ...rotateGenerationStmts(env),
    env.DB.prepare("UPDATE sync_meta SET value = lower(hex(randomblob(8))) WHERE key = 'drEpoch'"),
  ]);
  // 恢复的库 mode 可能不是 hosted 了：清掉 enableHostedSync 的记忆，下一次 enableSync 重新核对并启用
  forgetHostedSync(env);
}
