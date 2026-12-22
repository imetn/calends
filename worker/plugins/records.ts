// 插件结构化集合（plugin_data 里 kind = 'record' 的行）：按清单声明的集合 Schema 校验写入，类型保序索引、键集游标分页、行级 CAS、
// 软删除复活、O(1) 用量账本（plugins.record_*）与日写预算。所有写入是一个零触发器的 DB.batch：
// 守卫约束失败让整批回滚（cas / quota / rate 分别映射 409 / 413 / 429），
// 成功时只推进 plugin_data_rev，不推进 plugin_rev 与账本 kv.rev。
import {
  PLUGIN_RECORD_ID_RE,
  encodeIndexValue,
  indexKindOf,
  validateJsonSchema,
  type IndexKind,
  type PluginCollectionDecl,
} from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { proxyOnlyPeople } from '../../shared/plugin-mask.ts';
import { getPeople, loadSubs } from '../store.ts';
import {
  bumpPluginDataRevStmt,
  getPlugin,
  getPluginDataRev,
  guardFailure,
  guardStmt,
  pluginLiveGuardStmt,
  pluginUnavailable,
  type InstalledPlugin,
} from './store.ts';

export const RECORD_MAX_BYTES = 32 * 1024;
export const PLUGIN_RECORD_MAX_ROWS = 5000;
export const PLUGIN_RECORD_MAX_BYTES = 2 * 1024 * 1024;
export const TOTAL_RECORD_MAX_ROWS = 15_000;
export const TOTAL_RECORD_MAX_BYTES = 6 * 1024 * 1024;
export const RECORD_WRITES_PER_DAY = 5000;
export const BATCH_MAX_OPS = 50;
export const BATCH_MAX_BODY_BYTES = 512 * 1024;
/** 单条记录最多引用的订阅 ID 数 */
export const RECORD_MAX_REFS = 50;
export const QUERY_DEFAULT_LIMIT = 50;
export const QUERY_MAX_LIMIT = 100;
/** 记录版本号与结构版本的上限：备份与 expectedVersion 都按它校验，远低于 SQLite 整数与 JS 安全整数的边界 */
export const RECORD_VERSION_MAX = 1_000_000_000;
export const isRecordVersion = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= RECORD_VERSION_MAX;

const enc = new TextEncoder();
const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);

export interface PluginRecord {
  id: string;
  version: number;
  schemaVer: number;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  /** 只在集合声明了 refs 且插件有 subscriptions:summary 时出现：引用了不存在（或代付）订阅的 ID */
  danglingRefs?: string[];
}

interface RecordRow {
  record_id: string;
  version: number;
  schema_ver: number;
  data: string;
  idx1: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 读写同一条规则：停用的插件既不能读也不能写（吊销在路由层拦） */
async function accessPlugin(env: Env, pluginId: string): Promise<InstalledPlugin> {
  const plugin = await getPlugin(env, pluginId);
  if (!plugin) throw bad('plugin not found', 'not_found', 404);
  if (!plugin.grantedCaps.writes.includes('plugin:records')) throw bad('plugin may not use records', 'forbidden', 403);
  if (plugin.status !== 'enabled') throw bad('plugin is not enabled', 'forbidden', 403);
  return plugin;
}

/** 在已读到的清单里找集合声明：批量写入只读一次插件，不按条查库 */
function collectionOf(plugin: InstalledPlugin, collectionId: string): PluginCollectionDecl {
  const collection = plugin.manifest.contributes.collections?.find((c) => c.id === collectionId);
  if (!collection) throw bad('collection not found', 'unknown_collection', 404);
  return collection;
}

async function access(env: Env, pluginId: string, collectionId: string): Promise<{ plugin: InstalledPlugin; collection: PluginCollectionDecl }> {
  const plugin = await accessPlugin(env, pluginId);
  return { plugin, collection: collectionOf(plugin, collectionId) };
}

const checkRecordId = (id: unknown): string => {
  if (typeof id !== 'string' || !PLUGIN_RECORD_ID_RE.test(id)) throw bad('invalid record id', 'invalid_record_id');
  return id;
};

const kindOf = (c: PluginCollectionDecl, i: number): IndexKind => indexKindOf(c.schema.properties?.[c.indexes[i]])!;

/** 恢复备份用：每个索引字段各自编码，某个字段编不出来只让它为空，不连带另外两个 */
export function indexValuesLenient(c: PluginCollectionDecl, data: Record<string, unknown>): [string | null, string | null, string | null] {
  const out: [string | null, string | null, string | null] = [null, null, null];
  c.indexes.forEach((f, i) => {
    try {
      const kind = indexKindOf(c.schema.properties?.[f]);
      out[i] = kind ? encodeIndexValue(data[f], kind) : null;
    } catch {
      out[i] = null;
    }
  });
  return out;
}

/** 按集合声明重算 idx1..idx3；字符串超过 128 字节抛 index_value_too_long */
export function indexValues(c: PluginCollectionDecl, data: Record<string, unknown>): [string | null, string | null, string | null] {
  const out: [string | null, string | null, string | null] = [null, null, null];
  c.indexes.forEach((f, i) => {
    try {
      out[i] = encodeIndexValue(data[f], kindOf(c, i));
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'invalid_index_value';
      throw bad(`index ${f}: ${code}`, code);
    }
  });
  return out;
}

/** 记录里引用的订阅 ID（去重） */
function refIds(c: PluginCollectionDecl, data: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const f of c.refs?.subscriptionIdFields ?? []) {
    const v = data[f];
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === 'string' && x) out.add(x);
  }
  return [...out];
}

/** 校验并规范化一条记录：Schema、体积与引用数；返回准备写入的文本与索引 */
function prepareData(c: PluginCollectionDecl, raw: unknown) {
  const checked = validateJsonSchema(c.schema, raw);
  if (!checked.ok) throw Object.assign(bad('record does not match collection schema', 'invalid_record'), { issues: checked.issues.slice(0, 20) });
  const data = checked.value as Record<string, unknown>;
  const text = JSON.stringify(data);
  const size = enc.encode(text).byteLength;
  if (size > RECORD_MAX_BYTES) throw bad('record too large', 'record_too_large', 413);
  if (refIds(c, data).length > RECORD_MAX_REFS) throw bad('too many subscription references', 'too_many_refs');
  return { text, size, idx: indexValues(c, data) };
}

/** 引用了不存在或代付订阅的 ID：只查记录里出现的 ID，不暴露订阅列表 */
async function danglingFor(env: Env, plugin: InstalledPlugin, c: PluginCollectionDecl, records: PluginRecord[]): Promise<void> {
  if (!c.refs?.subscriptionIdFields.length || !plugin.grantedCaps.data.includes('subscriptions:summary')) return;
  const all = [...new Set(records.flatMap((r) => refIds(c, r.data)))];
  if (!all.length) {
    for (const r of records) r.danglingRefs = [];
    return;
  }
  const rows = await env.DB.prepare(
    `SELECT id FROM subscriptions WHERE id IN (SELECT value FROM json_each(?1))
       AND (json_type(data, '$.proxy') IS NULL OR json_type(data, '$.proxy') IN ('null', 'false') OR json_extract(data, '$.proxy') IN (0, ''))`,
  )
    .bind(JSON.stringify(all))
    .all<{ id: string }>();
  const live = new Set(rows.results.map((r) => r.id));
  for (const r of records) r.danglingRefs = refIds(c, r.data).filter((id) => !live.has(id));
}

export interface CollectionRefs {
  subscriptions: string[];
  people: string[];
}

/**
 * 插槽的 when.refs：这些集合现存记录引用了哪些订阅与人员。只算顶层字段。
 * 没有对应读授权的一类返回空；代付订阅、只在代付里的人、账本里已不存在的对象都不返回。
 */
export async function referencedIds(env: Env, pluginId: string, collections: string[]): Promise<{ rev: number; refs: Record<string, CollectionRefs> }> {
  const plugin = await accessPlugin(env, pluginId);
  if (!collections.length || collections.length > 16) throw bad('invalid collections', 'invalid_collections');
  const decls = collections.map((id) => collectionOf(plugin, id));
  // 版本号先读：之后到达的写入只会让缓存偏旧一版，下次对账即更正
  const rev = await getPluginDataRev(env);
  const granted = plugin.grantedCaps.data;
  const subs = granted.includes('subscriptions:summary') || granted.includes('people:summary') ? await loadSubs(env) : [];
  const liveSubs = new Set(granted.includes('subscriptions:summary') ? subs.filter((s) => !s.proxy).map((s) => s.id) : []);
  const hidden = proxyOnlyPeople({ subscriptions: subs });
  const livePeople = new Set(granted.includes('people:summary') ? (await getPeople(env)).map((p) => p.id).filter((id) => !hidden.has(id)) : []);
  const refs: Record<string, CollectionRefs> = {};
  for (const c of decls) {
    const out = { subscriptions: new Set<string>(), people: new Set<string>() };
    const take = (data: Record<string, unknown>, fields: string[] | undefined, live: Set<string>, into: Set<string>) => {
      for (const f of fields ?? []) {
        const v = Object.hasOwn(data, f) ? data[f] : undefined;
        for (const x of Array.isArray(v) ? v : [v]) if (typeof x === 'string' && live.has(x)) into.add(x);
      }
    };
    if (c.refs && (liveSubs.size || livePeople.size)) {
      const rows = await env.DB.prepare("SELECT data FROM plugin_data WHERE plugin_id = ?1 AND kind = 'record' AND collection = ?2 AND deleted_at IS NULL")
        .bind(pluginId, c.id)
        .all<{ data: string }>();
      for (const row of rows.results) {
        const data = JSON.parse(row.data) as Record<string, unknown>;
        take(data, c.refs.subscriptionIdFields, liveSubs, out.subscriptions);
        take(data, c.refs.personIdFields, livePeople, out.people);
      }
    }
    refs[c.id] = { subscriptions: [...out.subscriptions], people: [...out.people] };
  }
  return { rev, refs };
}

const toRecord = (r: RecordRow): PluginRecord => ({
  id: r.record_id,
  version: r.version,
  schemaVer: r.schema_ver,
  data: JSON.parse(r.data) as Record<string, unknown>,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}),
});

// ---------- 读取 ----------

export type RecordSort = 'updated_desc' | 'updated_asc' | 'idx1_asc' | 'idx1_desc';
const SORTS: readonly RecordSort[] = ['updated_desc', 'updated_asc', 'idx1_asc', 'idx1_desc'];

/** 查询串里的索引值按该索引的类型编码，保证与写入时的编码一致 */
function queryIndexValue(c: PluginCollectionDecl, i: number, raw: string): string {
  if (i >= c.indexes.length) throw bad(`collection has no idx${i + 1}`, 'unknown_index');
  const kind = kindOf(c, i);
  let v: unknown = raw;
  if (kind === 'boolean') {
    if (raw !== 'true' && raw !== 'false' && raw !== '1' && raw !== '0') throw bad('invalid index value', 'invalid_index_value');
    v = raw === 'true' || raw === '1';
  } else if (kind === 'number' || kind === 'integer') {
    v = raw.trim() === '' ? NaN : Number(raw);
  }
  try {
    return encodeIndexValue(v, kind)!;
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'invalid_index_value';
    throw bad(`invalid index value: ${code}`, code);
  }
}

const b64url = (s: string) =>
  btoa(String.fromCharCode(...enc.encode(s)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
/** 游标上限：128 字节的控制字符串在 JSON 里每个字符膨胀成 6 个，base64 后约 1.1 KB */
const CURSOR_MAX_CHARS = 1400;
const encodeCursor = (k: string, id: string) => b64url(JSON.stringify([k, id]));
function decodeCursor(raw: string): [string, string] {
  try {
    if (raw.length > CURSOR_MAX_CHARS) throw new Error('too long');
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    const v = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && v[0].length <= 300 && PLUGIN_RECORD_ID_RE.test(v[1]))
      return [v[0], v[1]];
  } catch {
    /* handled below */
  }
  throw bad('invalid cursor', 'invalid_cursor');
}

export interface RecordQuery {
  idx1?: string;
  idx2?: string;
  idx3?: string;
  idx1Gte?: string;
  idx1Lte?: string;
  sort?: string;
  cursor?: string;
  limit?: string | number;
  includeDeleted?: string | boolean;
}

/** URLSearchParams 转查询参数：只取认识的键 */
export const recordQueryFrom = (q: URLSearchParams): RecordQuery => {
  const out: Record<string, string> = {};
  for (const k of ['idx1', 'idx2', 'idx3', 'idx1Gte', 'idx1Lte', 'sort', 'cursor', 'limit', 'includeDeleted']) {
    const v = q.get(k);
    if (v !== null) out[k] = v;
  }
  return out;
};

/**
 * 查询一个集合：idx1..idx3 精确匹配、idx1 区间、四种排序与 (排序键, record_id) 键集游标。
 * 按 idx1 排序时强制只看未删除且 idx1 非空的行（命中部分索引）；includeDeleted 只对按更新时间排序生效。
 */
export async function queryRecords(
  env: Env,
  pluginId: string,
  collectionId: string,
  q: RecordQuery = {},
  o: { cursors?: boolean; maxLimit?: number } = {},
): Promise<{ records: PluginRecord[]; nextCursor: string | null; cursors?: string[] }> {
  const { plugin, collection } = await access(env, pluginId, collectionId);
  const sort = (q.sort ?? 'updated_desc') as RecordSort;
  if (!SORTS.includes(sort)) throw bad('invalid sort', 'invalid_sort');
  const limitRaw = q.limit === undefined || q.limit === '' ? QUERY_DEFAULT_LIMIT : Number(q.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1) throw bad('invalid limit', 'invalid_limit');
  const limit = Math.min(limitRaw, o.maxLimit ?? QUERY_MAX_LIMIT);
  const byIdx = sort.startsWith('idx1');
  if (byIdx && !collection.indexes.length) throw bad('collection has no idx1', 'unknown_index');
  const includeDeleted = !byIdx && (q.includeDeleted === '1' || q.includeDeleted === true || q.includeDeleted === 'true');
  const where = ['plugin_id = ?1', "kind = 'record'", 'collection = ?2'];
  const binds: unknown[] = [pluginId, collectionId];
  const add = (cond: (n: string) => string, v: unknown) => {
    binds.push(v);
    where.push(cond(`?${binds.length}`));
  };
  if (!includeDeleted) where.push('deleted_at IS NULL');
  if (byIdx) where.push('idx1 IS NOT NULL');
  (['idx1', 'idx2', 'idx3'] as const).forEach((k, i) => {
    if (q[k] !== undefined) add((n) => `${k} = ${n}`, queryIndexValue(collection, i, q[k]!));
  });
  if (q.idx1Gte !== undefined) add((n) => `idx1 >= ${n}`, queryIndexValue(collection, 0, q.idx1Gte));
  if (q.idx1Lte !== undefined) add((n) => `idx1 <= ${n}`, queryIndexValue(collection, 0, q.idx1Lte));
  const col = byIdx ? 'idx1' : 'updated_at';
  const desc = sort.endsWith('desc');
  if (q.cursor) {
    const [k, id] = decodeCursor(q.cursor);
    binds.push(k, id);
    const kn = `?${binds.length - 1}`;
    const idn = `?${binds.length}`;
    where.push(`(${col} ${desc ? '<' : '>'} ${kn} OR (${col} = ${kn} AND record_id ${desc ? '<' : '>'} ${idn}))`);
  }
  binds.push(limit + 1);
  const dir = desc ? 'DESC' : 'ASC';
  const rows = await env.DB.prepare(
    `SELECT record_id, version, schema_ver, data, idx1, deleted_at, created_at, updated_at FROM plugin_data
     WHERE ${where.join(' AND ')} ORDER BY ${col} ${dir}, record_id ${dir} LIMIT ?${binds.length}`,
  )
    .bind(...binds)
    .all<RecordRow>();
  const page = rows.results.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.results.length > limit && last ? encodeCursor(byIdx ? last.idx1! : last.updated_at, last.record_id) : null;
  const records = page.map(toRecord);
  await danglingFor(env, plugin, collection, records);
  // 逐条的续读游标：调用方（MCP 元工具）按体积截断时，从最后一条装进去的记录之后接着读
  if (o.cursors) return { records, nextCursor, cursors: page.map((r) => encodeCursor(byIdx ? r.idx1! : r.updated_at, r.record_id)) };
  return { records, nextCursor };
}

export async function getRecord(env: Env, pluginId: string, collectionId: string, recordId: string): Promise<PluginRecord> {
  const { plugin, collection } = await access(env, pluginId, collectionId);
  checkRecordId(recordId);
  const row = await env.DB.prepare(
    `SELECT record_id, version, schema_ver, data, idx1, deleted_at, created_at, updated_at FROM plugin_data WHERE ${ROW_KEY} AND deleted_at IS NULL`,
  )
    .bind(pluginId, collectionId, recordId)
    .first<RecordRow>();
  if (!row) throw bad('record not found', 'not_found', 404);
  const record = toRecord(row);
  await danglingFor(env, plugin, collection, [record]);
  return record;
}

// ---------- 写入 ----------

export type RecordOp =
  | { op: 'put'; collection: string; recordId: string; data: unknown; expectedVersion?: number }
  | { op: 'delete'; collection: string; recordId: string; expectedVersion?: number; hard?: boolean };

const checkExpected = (v: unknown): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (v !== 0 && !isRecordVersion(v)) throw bad('invalid expectedVersion', 'invalid_request');
  return v as number;
};

/** 解析批量请求体里的一条操作 */
export function parseRecordOp(raw: unknown): RecordOp {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('invalid operation', 'invalid_request');
  const o = raw as Record<string, unknown>;
  if (typeof o.collection !== 'string') throw bad('invalid collection', 'invalid_request');
  const recordId = checkRecordId(o.recordId);
  const expectedVersion = checkExpected(o.expectedVersion);
  if (o.op === 'put') return { op: 'put', collection: o.collection, recordId, data: o.data, expectedVersion };
  if (o.op === 'delete') {
    if (o.hard !== undefined && typeof o.hard !== 'boolean') throw bad('invalid hard', 'invalid_request');
    return { op: 'delete', collection: o.collection, recordId, expectedVersion, hard: o.hard === true };
  }
  throw bad('invalid op', 'invalid_request');
}

const ROW_KEY = "plugin_id = ?1 AND kind = 'record' AND collection = ?2 AND record_id = ?3";

/**
 * 原子执行一批写入（单条写入也走这里）：插件只读一次，每条带 CAS 守卫、用量增量与写入语句，
 * 开头是插件仍在且已启用的守卫（与卸载、停用并发时整批回滚，不留孤儿记录），末尾配额守卫、日写预算守卫与 plugin_data_rev。
 * expectedVersion：缺省不比较；0 表示「此前不存在（软删除视为不存在）」；n 表示当前未删除版本必须是 n。
 * 配额守卫只拦用量比写入前更大的批次：实例暂时超额时，缩小记录与删除仍可写入。
 * 返回每条操作写入后的版本号（删除不存在的记录为 null）。
 */
export async function writeRecords(env: Env, pluginId: string, ops: RecordOp[]): Promise<Array<number | null>> {
  if (!ops.length) return [];
  const { stmts, returning } = await recordWriteStmts(env, await accessPlugin(env, pluginId), ops);
  let res: D1Result[];
  try {
    res = await env.DB.batch(stmts);
  } catch (e) {
    throw recordWriteError(e) ?? e;
  }
  return returning.map((i) => (res[i] as D1Result<{ version: number }>).results?.[0]?.version ?? null);
}

/** 守卫失败换成对应的接口错误；其他错误返回 undefined */
export function recordWriteError(e: unknown): HttpError | undefined {
  const kind = guardFailure(e);
  if (kind === 'live') return pluginUnavailable();
  if (kind === 'cas') return bad('record changed elsewhere', 'write_conflict', 409);
  if (kind === 'quota') return bad('plugin record quota exceeded', 'quota_exceeded', 413);
  if (kind === 'rate') return bad('daily record write budget exceeded', 'rate_limited', 429);
  return undefined;
}

/** 只生成语句不执行：插件操作把它们和账本改动放进同一个 batch。returning 是各条写入在 stmts 里的位置 */
export async function recordWriteStmts(env: Env, plugin: InstalledPlugin, ops: RecordOp[]): Promise<{ stmts: D1PreparedStatement[]; returning: number[] }> {
  const pluginId = plugin.id;
  if (ops.length > BATCH_MAX_OPS) throw bad(`at most ${BATCH_MAX_OPS} operations`, 'too_many_operations');
  const seen = new Set<string>();
  for (const o of ops) {
    const k = `${o.collection}\u0000${o.recordId}`;
    if (seen.has(k)) throw bad('duplicate record in batch', 'duplicate_batch_key');
    seen.add(k);
  }
  // 先在内存里校验整批，任何一条不合格都不碰库
  const prepared = ops.map((o) => {
    const collection = collectionOf(plugin, o.collection);
    return { o, collection, put: o.op === 'put' ? prepareData(collection, o.data) : undefined };
  });
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const stmts: D1PreparedStatement[] = [
    pluginLiveGuardStmt(env, plugin),
    // 跨 UTC 日自动归零；只向前推进，乱序到达的前一天提交不会把今天的计数清零
    env.DB.prepare('UPDATE plugins SET writes_day = ?2, writes_today = 0 WHERE id = ?1 AND writes_day < ?2').bind(pluginId, day),
  ];
  const returning: number[] = [];
  for (const { o, collection, put } of prepared) {
    const key = [pluginId, o.collection, o.recordId];
    if (o.expectedVersion !== undefined)
      stmts.push(
        guardStmt(
          env,
          'cas',
          `(SELECT version FROM plugin_data WHERE ${ROW_KEY} AND deleted_at IS NULL) IS NOT ?4`,
          ...key,
          o.expectedVersion === 0 ? null : o.expectedVersion,
        ),
      );
    if (put) {
      const { text, size, idx } = put;
      // 用量增量先于写入：按旧行（含软删除行）算行数与字节差
      stmts.push(
        env.DB.prepare(
          `UPDATE plugins SET
             record_rows = record_rows + (CASE WHEN EXISTS (SELECT 1 FROM plugin_data WHERE ${ROW_KEY}) THEN 0 ELSE 1 END),
             record_bytes = MAX(0, record_bytes - COALESCE((SELECT size FROM plugin_data WHERE ${ROW_KEY}), 0) + ?4),
             writes_today = writes_today + 1
           WHERE id = ?1`,
        ).bind(...key, size),
      );
      returning.push(stmts.length);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO plugin_data (plugin_id, kind, collection, record_id, version, schema_ver, data, size, idx1, idx2, idx3, deleted_at, created_at, updated_at)
           VALUES (?1, 'record', ?2, ?3, 1, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?10)
           ON CONFLICT(plugin_id, kind, collection, record_id) DO UPDATE SET
             version = plugin_data.version + 1, schema_ver = excluded.schema_ver, data = excluded.data, size = excluded.size,
             idx1 = excluded.idx1, idx2 = excluded.idx2, idx3 = excluded.idx3,
             created_at = CASE WHEN plugin_data.deleted_at IS NOT NULL THEN excluded.created_at ELSE plugin_data.created_at END,
             deleted_at = NULL, updated_at = excluded.updated_at
           RETURNING version`,
        ).bind(...key, collection.schemaVer, text, size, idx[0], idx[1], idx[2], now),
      );
    } else if (o.op === 'delete' && o.hard) {
      stmts.push(
        env.DB.prepare(
          `UPDATE plugins SET
             record_rows = MAX(0, record_rows - (SELECT COUNT(*) FROM plugin_data WHERE ${ROW_KEY})),
             record_bytes = MAX(0, record_bytes - COALESCE((SELECT size FROM plugin_data WHERE ${ROW_KEY}), 0)),
             writes_today = writes_today + 1
           WHERE id = ?1`,
        ).bind(...key),
      );
      returning.push(stmts.length);
      stmts.push(env.DB.prepare(`DELETE FROM plugin_data WHERE ${ROW_KEY} RETURNING version`).bind(...key));
    } else {
      // 软删除仍计入配额（行数与字节不变），只记一次写入
      stmts.push(env.DB.prepare('UPDATE plugins SET writes_today = writes_today + 1 WHERE id = ?1').bind(pluginId));
      returning.push(stmts.length);
      stmts.push(
        env.DB.prepare(
          `UPDATE plugin_data SET deleted_at = ?4, version = version + 1, updated_at = ?4 WHERE ${ROW_KEY} AND deleted_at IS NULL RETURNING version`,
        ).bind(...key, now),
      );
    }
  }
  if (prepared.some((x) => x.put)) {
    // 写入前的用量（一次查询）：超额且比写入前更大才拒绝，缩小与删除照常通过
    const pre = await env.DB.prepare(
      `SELECT COALESCE((SELECT record_rows FROM plugins WHERE id = ?1), 0) AS rows, COALESCE((SELECT record_bytes FROM plugins WHERE id = ?1), 0) AS bytes,
         (SELECT COALESCE(SUM(record_rows), 0) FROM plugins) AS total_rows, (SELECT COALESCE(SUM(record_bytes), 0) FROM plugins) AS total_bytes`,
    )
      .bind(pluginId)
      .first<{ rows: number; bytes: number; total_rows: number; total_bytes: number }>();
    stmts.push(
      guardStmt(
        env,
        'quota',
        `((SELECT record_rows FROM plugins WHERE id = ?1) > ?2 AND (SELECT record_rows FROM plugins WHERE id = ?1) > ?6)
         OR ((SELECT record_bytes FROM plugins WHERE id = ?1) > ?3 AND (SELECT record_bytes FROM plugins WHERE id = ?1) > ?7)
         OR ((SELECT SUM(record_rows) FROM plugins) > ?4 AND (SELECT SUM(record_rows) FROM plugins) > ?8)
         OR ((SELECT SUM(record_bytes) FROM plugins) > ?5 AND (SELECT SUM(record_bytes) FROM plugins) > ?9)`,
        pluginId,
        PLUGIN_RECORD_MAX_ROWS,
        PLUGIN_RECORD_MAX_BYTES,
        TOTAL_RECORD_MAX_ROWS,
        TOTAL_RECORD_MAX_BYTES,
        pre?.rows ?? 0,
        pre?.bytes ?? 0,
        pre?.total_rows ?? 0,
        pre?.total_bytes ?? 0,
      ),
    );
  }
  stmts.push(guardStmt(env, 'rate', '(SELECT writes_today FROM plugins WHERE id = ?1) > ?2', pluginId, RECORD_WRITES_PER_DAY));
  stmts.push(bumpPluginDataRevStmt(env));
  return { stmts, returning };
}

/** 一个集合里全部未删除的记录（插件操作按名称查找与查重用）；总量受插件配额限制 */
export async function allRecords(env: Env, pluginId: string, collectionId: string): Promise<PluginRecord[]> {
  const rows = await env.DB.prepare(
    `SELECT record_id, version, schema_ver, data, idx1, deleted_at, created_at, updated_at FROM plugin_data
     WHERE plugin_id = ?1 AND kind = 'record' AND collection = ?2 AND deleted_at IS NULL ORDER BY created_at, record_id`,
  )
    .bind(pluginId, collectionId)
    .all<RecordRow>();
  return rows.results.map(toRecord);
}

/** 按集合 Schema 校验并返回规范化后的内容；不合格时抛出带字段路径的说明 */
export function checkRecordData(plugin: InstalledPlugin, collectionId: string, raw: unknown): Record<string, unknown> {
  try {
    return JSON.parse(prepareData(collectionOf(plugin, collectionId), raw).text) as Record<string, unknown>;
  } catch (e) {
    const issues = (e as { issues?: Array<{ path: string; code: string }> }).issues;
    if (!issues) throw e;
    throw bad(`invalid values: ${issues.map((x) => `${x.path.replace(/^\$\.?/, '')} ${x.code}`).join('; ')}`, 'invalid_record');
  }
}

export async function putRecord(env: Env, pluginId: string, collectionId: string, recordId: string, body: { data?: unknown; expectedVersion?: unknown }) {
  const [version] = await writeRecords(env, pluginId, [
    { op: 'put', collection: collectionId, recordId: checkRecordId(recordId), data: body?.data, expectedVersion: checkExpected(body?.expectedVersion) },
  ]);
  return { version };
}

export async function deleteRecord(
  env: Env,
  pluginId: string,
  collectionId: string,
  recordId: string,
  opts: { expectedVersion?: unknown; hard?: unknown } = {},
) {
  const [version] = await writeRecords(env, pluginId, [
    {
      op: 'delete',
      collection: collectionId,
      recordId: checkRecordId(recordId),
      expectedVersion: checkExpected(opts.expectedVersion),
      hard: opts.hard === true,
    },
  ]);
  return { version, deleted: version !== null };
}

export async function batchRecords(env: Env, pluginId: string, body: { ops?: unknown }) {
  if (!Array.isArray(body?.ops)) throw bad('ops must be an array', 'invalid_request');
  if (body.ops.length > BATCH_MAX_OPS) throw bad(`at most ${BATCH_MAX_OPS} operations`, 'too_many_operations');
  const versions = await writeRecords(env, pluginId, body.ops.map(parseRecordOp));
  return { versions };
}
