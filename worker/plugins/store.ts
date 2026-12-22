// 插件存储：注册表、随包资源、安装与升级、回滚、配置与只写密钥、插件自己的 kv、挂在核心记录上的扩展数据与孤儿清扫。
// 全部数据在 0015_plugins.sql / 0016_plugin_records.sql 的独立表里，不碰核心表、不推进账本 kv.rev；
// 插件元数据改动推进 plugin_meta.plugin_rev，kv、扩展数据与集合记录推进独立的 plugin_data_rev。
// 核心存储层（worker/store.ts）不导入这里：需要与账本同事务提交的语句，由调用方作为 extraStmts 传给它。
import {
  HOST_CONFIG_KEYS,
  PLUGIN_ICON_MAX_BYTES,
  pluginSourceOriginKey,
  PLUGIN_KV_KEY_RE,
  assessPluginRisk,
  compareSemverLoose,
  indexKindOf,
  isPluginSvgIcon,
  isSafeSvgIcon,
  normalizeAssetPath,
  validateJsonSchema,
  validatePluginManifest,
  type Issue,
  type PluginCapabilities,
  type PluginCollectionDecl,
  type PluginManifest,
  type PluginRisk,
  type RiskReason,
} from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { knownRevokedIds } from './github.ts';

export type PluginStatus = 'enabled' | 'disabled' | 'missing_assets' | 'error';
/** 来源：official 只由服务端在官方目录安装时写入；registry 是验签目录；其余都是 local */
export type PluginSourceType = 'official' | 'registry' | 'github' | 'local';
export const PLUGIN_SOURCE_TYPES: readonly PluginSourceType[] = ['official', 'registry', 'github', 'local'];

/**
 * 规范的来源归属：升级时据此判断是否换了来源（与设置页同一个函数，见 shared/plugin-contract.ts）。
 */
export const sourceOriginKey = pluginSourceOriginKey;
export const asSourceType = (v: unknown): PluginSourceType => (PLUGIN_SOURCE_TYPES.includes(v as PluginSourceType) ? (v as PluginSourceType) : 'local');

export interface InstalledPlugin {
  id: string;
  version: string;
  tier: 1 | 2 | 3;
  status: PluginStatus;
  manifest: PluginManifest;
  sourceType: PluginSourceType;
  sourceRef?: string;
  /** 随包（来源）给出的默认配置 */
  sourceConfig: Record<string, unknown>;
  /** 用户改过的配置：覆盖来源配置 */
  userConfig: Record<string, unknown>;
  grantedCaps: PluginCapabilities;
  installedAt: string;
  updatedAt: string;
  lastError?: string;
}

export const MAX_PLUGINS = 20;
/** 没有对象存储时资源存 D1 plugin_blobs：单文件 256 KiB、每个插件 512 KiB */
export const D1_ASSET_MAX_BYTES = 256 * 1024;
export const D1_PLUGIN_MAX_BYTES = 512 * 1024;
/** 有对象存储（R2 / Docker 数据目录）：单文件 512 KiB、每个插件 2 MiB */
export const R2_ASSET_MAX_BYTES = 512 * 1024;
export const R2_PLUGIN_MAX_BYTES = 2 * 1024 * 1024;
export const KV_PLUGIN_MAX_BYTES = 1024 * 1024;
export const KV_VALUE_MAX_BYTES = 64 * 1024;
export const ENTITY_MAX_BYTES = 32 * 1024;
export const SECRET_MAX = 16;
export const SECRET_VALUE_MAX = 4096;
const KEY_RE = PLUGIN_KV_KEY_RE;
export const SECRET_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const ENTITY_TYPES: ReadonlySet<string> = new Set(['subscription']);
const ENTITY_ID_RE = /^[\w-]{1,100}$/;
export const blobKey = (sha: string) => `plugins/blobs/${sha}`;

const enc = new TextEncoder();
const bytesOf = (s: string) => enc.encode(s).byteLength;

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : (data as Uint8Array<ArrayBuffer>));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** 键按字典序排好的 JSON：同一份数据无论字段顺序如何，哈希都一样 */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);
const issuesError = (code: string, issues: Issue[], status = 400) =>
  Object.assign(bad(`${code}: ${issues.map((i) => `${i.path} ${i.code}`).join('; ')}`.slice(0, 500), code, status), { issues });

// ---------- plugin_rev 与注册表缓存 ----------

export async function getPluginRev(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT CAST(value AS INTEGER) AS rev FROM plugin_meta WHERE key = 'plugin_rev'").first<{ rev: number }>();
  return row?.rev ?? 0;
}

/** 推进 plugin_rev 的语句：放进插件元数据写入的同一个 batch，浏览器与自动备份据此知道插件变了 */
export const bumpPluginRevStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare("UPDATE plugin_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = datetime('now') WHERE key = 'plugin_rev'");

/**
 * 推进 plugin_data_rev：kv、扩展数据与集合记录的高频写入只推进它，不让浏览器重读插件列表；
 * 行在第一次写入时创建（0016 不预置数据行）。
 */
export const bumpPluginDataRevStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare(
    "INSERT INTO plugin_meta (key, value, updated_at) VALUES ('plugin_data_rev', '1', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(plugin_meta.value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at",
  );

export async function getPluginDataRev(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT CAST(value AS INTEGER) AS rev FROM plugin_meta WHERE key = 'plugin_data_rev'").first<{ rev: number }>();
  return row?.rev ?? 0;
}

/** 自动备份的插件改动指纹：两个版本号都只增不减，和变了即有改动；没有数据版本号时与旧版的 plugin_rev 相同 */
export async function getPluginChangeRev(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(CAST(value AS INTEGER)), 0) AS rev FROM plugin_meta WHERE key IN ('plugin_rev', 'plugin_data_rev')",
  ).first<{ rev: number }>();
  return row?.rev ?? 0;
}

/**
 * 零触发器回滚守卫：条件成立时向 plugin_guard 插入一行违反对应 CHECK 的数据，让整批 DB.batch 回滚；
 * 条件不成立时什么也不插入。错误消息里的列名（cas_ok / quota_ok / rate_ok / live_ok）区分 409 / 413 / 429 / 插件已不可写。
 */
export type GuardKind = 'cas' | 'quota' | 'rate' | 'live';
const GUARD_COLUMNS: ReadonlyArray<[GuardKind, string]> = [
  ['cas', 'cas_ok'],
  ['quota', 'quota_ok'],
  ['rate', 'rate_ok'],
  ['live', 'live_ok'],
];
export const guardStmt = (env: Env, kind: GuardKind, failWhen: string, ...binds: unknown[]): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO plugin_guard (kind, ${GUARD_COLUMNS.map(([, c]) => c).join(', ')}) SELECT '${kind}', ${GUARD_COLUMNS.map(([k]) => (k === kind ? 0 : 1)).join(', ')} WHERE ${failWhen}`,
  ).bind(...binds);

/** 插件仍在且已启用：放进插件数据写入的同一个 batch，与卸载、停用并发时整批回滚，不留孤儿行 */
export const pluginLiveGuardStmt = (env: Env, pluginId: string): D1PreparedStatement =>
  guardStmt(env, 'live', "(SELECT status FROM plugins WHERE id = ?1) IS NOT 'enabled'", pluginId);

/** 守卫失败的类型；其他错误返回 undefined */
export function guardFailure(e: unknown): GuardKind | undefined {
  const msg = String((e as { message?: unknown })?.message ?? e);
  if (!/CHECK constraint failed/i.test(msg)) return undefined;
  for (const [k, c] of GUARD_COLUMNS) if (msg.includes(c)) return k;
  return undefined;
}

/** 进程内注册表缓存：按 env.DB 分键（托管时一个进程挂多个库），plugin_rev 变了才重读 */
const registry = new WeakMap<D1Database, { rev: number; plugins: InstalledPlugin[] }>();

interface PluginRow {
  id: string;
  version: string;
  tier: number;
  status: string;
  manifest: string;
  source_type: string;
  source_ref: string | null;
  source_config: string | null;
  user_config: string | null;
  granted_caps: string;
  installed_at: string;
  updated_at: string;
  last_error: string | null;
}

const parseObj = (s: string | null): Record<string, unknown> => {
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

/** 已存清单按现行规则是否仍然成立；不成立的插件保留清单与数据，但不能启用或回滚到它 */
export const manifestValid = (m: unknown) => validatePluginManifest(m, { allowReserved: true }).ok;

function fromRow(r: PluginRow): InstalledPlugin {
  const manifest = JSON.parse(r.manifest) as PluginManifest;
  const stored = (['enabled', 'disabled', 'missing_assets', 'error'].includes(r.status) ? r.status : 'error') as PluginStatus;
  const valid = manifestValid(manifest);
  const lastError = valid ? r.last_error : 'invalid_manifest';
  return {
    id: r.id,
    version: r.version,
    tier: (r.tier === 2 || r.tier === 3 ? r.tier : 1) as 1 | 2 | 3,
    // 停用的保持停用，升级到新版后不会被顺带打开
    status: valid || stored === 'disabled' ? stored : 'error',
    manifest,
    sourceType: asSourceType(r.source_type),
    ...(r.source_ref ? { sourceRef: r.source_ref } : {}),
    sourceConfig: parseObj(r.source_config),
    userConfig: parseObj(r.user_config),
    grantedCaps: JSON.parse(r.granted_caps) as PluginCapabilities,
    installedAt: r.installed_at,
    updatedAt: r.updated_at,
    ...(lastError ? { lastError } : {}),
  };
}

export const pluginRowsStmt = (env: Env) => env.DB.prepare('SELECT * FROM plugins ORDER BY installed_at, id');

/** 全部已装插件（含停用的）；与 plugin_rev 同一个快照读取，缓存命中时只读一行 */
export async function listPlugins(env: Env): Promise<{ rev: number; plugins: InstalledPlugin[] }> {
  const rev = await getPluginRev(env);
  const hit = registry.get(env.DB);
  if (hit && hit.rev === rev) return hit;
  const [revRow, rows] = await env.DB.batch([
    env.DB.prepare("SELECT CAST(value AS INTEGER) AS rev FROM plugin_meta WHERE key = 'plugin_rev'"),
    pluginRowsStmt(env),
  ]);
  const snap = { rev: (revRow as D1Result<{ rev: number }>).results[0]?.rev ?? 0, plugins: (rows as D1Result<PluginRow>).results.map(fromRow) };
  registry.set(env.DB, snap);
  return snap;
}

export async function getPlugin(env: Env, id: string): Promise<InstalledPlugin | undefined> {
  return (await listPlugins(env)).plugins.find((p) => p.id === id);
}

async function mustGet(env: Env, id: string): Promise<InstalledPlugin> {
  const p = await getPlugin(env, id);
  if (!p) throw bad('plugin not found', 'not_found', 404);
  return p;
}

/** 丢掉本进程对这个库的注册表缓存（批量替换插件数据之后） */
export const forgetRegistry = (env: Env) => void registry.delete(env.DB);

export const pluginFromRow = fromRow;
export type { PluginRow };

/** 插件写入：语句与 plugin_rev 推进放在同一个事务里，写完清掉本进程的缓存 */
async function commit(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  await env.DB.batch([...stmts, bumpPluginRevStmt(env)]);
  registry.delete(env.DB);
}

// ---------- 随包资源 ----------

export interface BundleAssets {
  [path: string]: string;
}
export interface CheckedAsset {
  path: string;
  contentType: string;
  sha256: string;
  size: number;
  content: string;
}

/**
 * 插件资源仓库，按内容哈希寻址：有对象存储（Cloudflare R2 / Docker 数据目录）时内容存 plugins/blobs/<sha256>
 * （单文件 512 KiB、每个插件 2 MiB）；没有时存 D1 的 plugin_blobs（单文件 256 KiB、每个插件 512 KiB），
 * plugin_assets 只留路径与哈希（content 为空串）。0016 之前内联在 plugin_assets.content 里的旧行照样能读。
 * 同一份内容只存一次，上一版本（plugin_revisions）引用的内容在清扫时同样受保护，回滚无需重新下载。
 * 写入与读取都核对 SHA-256，对不上就拒绝。
 */
export const PluginAssetStore = {
  /** 校验一个插件包的全部资源：路径、类型、大小、与清单声明的哈希一致；返回准备写入的条目 */
  async check(env: Env, manifest: PluginManifest, assets: unknown): Promise<CheckedAsset[]> {
    const declared = manifest.assets ?? {};
    if (assets === undefined || assets === null) assets = {};
    if (typeof assets !== 'object' || Array.isArray(assets)) throw bad('assets must be an object', 'invalid_assets');
    const given = assets as Record<string, unknown>;
    const out: CheckedAsset[] = [];
    const r2 = !!env.FILES;
    const fileMax = r2 ? R2_ASSET_MAX_BYTES : D1_ASSET_MAX_BYTES;
    let total = 0;
    for (const [p, content] of Object.entries(given)) {
      const norm = normalizeAssetPath(p);
      if (!norm) throw bad(`invalid asset path: ${p}`, 'invalid_asset_path');
      if (typeof content !== 'string') throw bad(`asset must be UTF-8 text: ${p}`, 'invalid_asset');
      if (!Object.hasOwn(declared, p)) throw bad(`asset not declared in manifest: ${p}`, 'undeclared_asset');
      const size = bytesOf(content);
      if (size > fileMax) throw bad(`asset too large: ${p}`, 'asset_too_large', 413);
      if (isPluginSvgIcon(manifest.icon) && p === manifest.icon) {
        if (size > PLUGIN_ICON_MAX_BYTES) throw bad(`plugin icon too large: ${p}`, 'icon_too_large', 413);
        if (!isSafeSvgIcon(content)) throw bad(`invalid plugin svg icon: ${p}`, 'invalid_icon');
      }
      total += size;
      const sha256 = await sha256Hex(content);
      if (sha256 !== declared[p]) throw bad(`asset hash mismatch: ${p}`, 'asset_hash_mismatch');
      out.push({ path: p, contentType: norm.contentType, sha256, size, content });
    }
    if (total > (r2 ? R2_PLUGIN_MAX_BYTES : D1_PLUGIN_MAX_BYTES)) throw bad('plugin assets too large', 'plugin_too_large', 413);
    for (const p of Object.keys(declared)) if (!Object.hasOwn(given, p)) throw bad(`asset missing from bundle: ${p}`, 'missing_asset');
    return out;
  },

  /**
   * 写入资源：对象存储先写内容（按哈希去重），D1 兜底返回同一事务里要执行的语句。
   * 先把这个插件的旧内联行搬进 plugin_blobs，升级后上一版本的资源仍可按哈希读到（回滚要用）。
   * repair 时无条件覆盖同哈希的内容（损坏的内容才真正被修好）；对象存储里已有但上传超过 30 分钟的对象重新写一次，
   * 刷新上传时间，避免清扫（按一小时宽限删无人引用的对象）恰好在清单提交前删掉它。
   */
  async writeStmts(
    env: Env,
    pluginId: string,
    _manifest: PluginManifest,
    items: CheckedAsset[],
    opts: { repair?: boolean } = {},
  ): Promise<D1PreparedStatement[]> {
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        "INSERT OR IGNORE INTO plugin_blobs (sha256, content, size, created_at) SELECT sha256, content, size, ?2 FROM plugin_assets WHERE plugin_id = ?1 AND (content != '' OR size = 0)",
      ).bind(pluginId, now),
      env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id = ?1').bind(pluginId),
    ];
    if (env.FILES) {
      for (const a of items) {
        const head = opts.repair ? null : await env.FILES.head(blobKey(a.sha256));
        if (!head || Date.now() - head.uploaded.getTime() > BLOB_REFRESH_MS)
          await env.FILES.put(blobKey(a.sha256), enc.encode(a.content), { httpMetadata: { contentType: a.contentType } });
      }
      return stmts;
    }
    const verb = opts.repair ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';
    for (const a of items)
      stmts.push(
        env.DB.prepare(`${verb} INTO plugin_blobs (sha256, content, size, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(a.sha256, a.content, a.size, now),
      );
    stmts.push(...assetMetaStmts(env, pluginId, items, now));
    return stmts;
  },

  /** 读取一个资源：只认清单里声明过的路径，按哈希找内容；各处存储依次核对，都对不上时 fail-closed */
  async read(
    env: Env,
    plugin: Pick<InstalledPlugin, 'id' | 'manifest'>,
    rawPath: string,
  ): Promise<{ content: Uint8Array; contentType: string; sha256: string } | undefined> {
    const norm = normalizeAssetPath(rawPath);
    const want = norm && plugin.manifest.assets?.[norm.path];
    if (!norm || !want) return undefined;
    const r = await loadVerified(env, plugin.id, norm.path, want);
    if (r === 'missing') return undefined;
    if (r === 'corrupt') throw bad('asset integrity check failed', 'asset_integrity', 502);
    return { content: r, contentType: norm.contentType, sha256: want };
  },

  /**
   * 清单声明的资源是否都在且完好（对象存储、plugin_blobs 或旧内联行）：逐个读出内容，核对字节数与 SHA-256，
   * 不只看行或对象是否存在。恢复备份、回滚与重新启用前据此判断。
   */
  async complete(env: Env, pluginId: string, manifest: PluginManifest): Promise<boolean> {
    for (const [p, sha] of Object.entries(manifest.assets ?? {})) if (!((await loadVerified(env, pluginId, p, sha)) instanceof Uint8Array)) return false;
    return true;
  },
};

/** 对象存储里已有的同哈希对象超过这个时长就重写一次，刷新上传时间 */
const BLOB_REFRESH_MS = 30 * 60_000;

/**
 * 按哈希读一个资源并核对：依次试对象存储、plugin_blobs 与旧内联行，返回第一份字节数与哈希都对得上的内容；
 * 没有任何副本时为 missing，有副本但都损坏时为 corrupt。
 */
async function loadVerified(env: Env, pluginId: string, path: string, sha: string): Promise<Uint8Array | 'missing' | 'corrupt'> {
  let seen = false;
  const ok = async (bytes: Uint8Array, size?: number) => {
    seen = true;
    return (size === undefined || size === bytes.byteLength) && (await sha256Hex(bytes)) === sha;
  };
  if (env.FILES) {
    const obj = await env.FILES.get(blobKey(sha));
    if (obj) {
      const bytes = new Uint8Array(await obj.arrayBuffer());
      if (await ok(bytes, obj.size)) return bytes;
    }
  }
  const blob = await env.DB.prepare('SELECT content, size FROM plugin_blobs WHERE sha256 = ?1').bind(sha).first<{ content: string; size: number }>();
  if (blob) {
    const bytes = enc.encode(blob.content);
    if (await ok(bytes, blob.size)) return bytes;
  }
  // 0016 之前的内联行
  const row = await env.DB.prepare("SELECT content, size FROM plugin_assets WHERE plugin_id = ?1 AND path = ?2 AND sha256 = ?3 AND (content != '' OR size = 0)")
    .bind(pluginId, path, sha)
    .first<{ content: string; size: number }>();
  if (row) {
    const bytes = enc.encode(row.content);
    if (await ok(bytes, row.size)) return bytes;
  }
  return seen ? 'corrupt' : 'missing';
}

/** D1 兜底时 plugin_assets 的轻元数据行：content 为空串，内容在 plugin_blobs */
function assetMetaStmts(env: Env, pluginId: string, items: Array<Pick<CheckedAsset, 'path' | 'contentType' | 'sha256' | 'size'>>, now: string) {
  return items.map((a) =>
    env.DB.prepare("INSERT INTO plugin_assets (plugin_id, path, content_type, sha256, size, content, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6)").bind(
      pluginId,
      a.path,
      a.contentType,
      a.sha256,
      a.size,
      now,
    ),
  );
}

// ---------- 配置与密钥 ----------

/**
 * 宿主自己的开关（如 Tier 3 事件投递 outboxEnabled）：只存在用户配置里，安装包不能预设，也不参与插件 Schema 校验；
 * 通用配置接口写不到它们，只有 /outbox/enabled 与 /mcp 两个专用接口能改。
 */
export { HOST_CONFIG_KEYS };
/** 只取宿主开关（通用配置写入时原样保留） */
const hostGrantsOf = (cfg: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(HOST_CONFIG_KEYS.filter((k) => Object.hasOwn(cfg, k)).map((k) => [k, cfg[k]]));
/** 跨来源覆盖、跨来源回滚、恢复备份时一律关掉的宿主授权（事件投递与 MCP）：要用户对新来源重新打开 */
export function withoutHostGrants(cfg: Record<string, unknown>): Record<string, unknown> {
  const out = { ...cfg };
  for (const k of HOST_CONFIG_KEYS) delete out[k];
  return out;
}
/** 在 SQL 里去掉宿主授权：保留同一时刻并发写入的其余用户配置 */
const stripHostGrantsSql = (col: string) => `json_remove(COALESCE(${col}, '{}'), ${HOST_CONFIG_KEYS.map((k) => `'$.${k}'`).join(', ')})`;
/** 换来源时作废的旧来源状态：排队中的事件与密钥都是给旧来源的 */
const sourceChangeStmts = (env: Env, id: string): D1PreparedStatement[] => [
  env.DB.prepare("DELETE FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending'").bind(id),
  env.DB.prepare('DELETE FROM plugin_secrets WHERE plugin_id = ?1').bind(id),
];
/** 清单声明的 Webhook 渠道字段：安装包与备份的来源配置都不得预设 */
export const webhookFieldKeys = (m: PluginManifest): Set<string> => new Set((m.contributes.webhooks ?? []).flatMap((w) => w.fields.map((f) => f.key)));
/**
 * 激活的主题属于这个插件、但新清单里已没有它时清掉；条件全在 SQL 里，与同批写入原子生效。
 */
const dropMissingThemeStmt = (env: Env, id: string, next: PluginManifest): D1PreparedStatement =>
  env.DB.prepare(
    "DELETE FROM plugin_meta WHERE key = 'active_theme' AND json_valid(value) AND json_extract(value, '$.pluginId') = ?1 AND json_extract(value, '$.themeId') NOT IN (SELECT value FROM json_each(?2))",
  ).bind(id, JSON.stringify((next.contributes.themes ?? []).map((t) => t.id)));

/** 来源配置与用户配置合并后的生效配置；声明了 Schema 时按它校验 */
export function effectiveConfig(
  p: Pick<InstalledPlugin, 'manifest' | 'sourceConfig' | 'userConfig'>,
): { ok: true; value: Record<string, unknown> } | { ok: false; issues: Issue[] } {
  const merged: Record<string, unknown> = { ...p.sourceConfig, ...p.userConfig };
  for (const k of HOST_CONFIG_KEYS) delete merged[k];
  if (!p.manifest.config) return { ok: true, value: merged };
  const r = validateJsonSchema(p.manifest.config, merged);
  return r.ok ? { ok: true, value: r.value as Record<string, unknown> } : r;
}

function cleanConfig(raw: unknown, path: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad(`${path} must be an object`, 'invalid_config');
  const s = JSON.stringify(raw);
  if (bytesOf(s) > 16 * 1024) throw bad(`${path} too large`, 'invalid_config', 413);
  return JSON.parse(s, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
}

/** 密钥值：字符串、不超过 4096 字符、不含换行与 NUL（备份恢复用同一条规则） */
export const isValidSecretValue = (v: unknown): v is string => typeof v === 'string' && v.length <= SECRET_VALUE_MAX && !/[\r\n\0]/.test(v);

/** 密钥只写不读：值为 null 表示删除，空串视为不改 */
function secretStmts(env: Env, pluginId: string, raw: unknown): D1PreparedStatement[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('secrets must be an object', 'invalid_secrets');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > SECRET_MAX) throw bad('too many secrets', 'invalid_secrets');
  const now = new Date().toISOString();
  const out: D1PreparedStatement[] = [];
  for (const [k, v] of entries) {
    if (!SECRET_KEY_RE.test(k)) throw bad(`invalid secret key: ${k}`, 'invalid_secrets');
    if (v === null) out.push(env.DB.prepare('DELETE FROM plugin_secrets WHERE plugin_id = ?1 AND key = ?2').bind(pluginId, k));
    else if (!isValidSecretValue(v)) throw bad(`invalid secret value: ${k}`, 'invalid_secrets');
    else if (v)
      out.push(
        env.DB.prepare(
          'INSERT INTO plugin_secrets (plugin_id, key, value, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).bind(pluginId, k, v, now),
      );
  }
  return out;
}

/** 给浏览器看的密钥：只说哪些键已设置 */
export async function listSecretKeys(env: Env, pluginId: string): Promise<Array<{ key: string; set: true }>> {
  const rows = await env.DB.prepare('SELECT key FROM plugin_secrets WHERE plugin_id = ?1 ORDER BY key').bind(pluginId).all<{ key: string }>();
  return rows.results.map((r) => ({ key: r.key, set: true as const }));
}

/** 服务端内部用的密钥明文（Webhook 渲染）；绝不经接口返回 */
export async function readSecrets(env: Env, pluginId: string): Promise<Record<string, string>> {
  const rows = await env.DB.prepare('SELECT key, value FROM plugin_secrets WHERE plugin_id = ?1').bind(pluginId).all<{ key: string; value: string }>();
  return Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
}

// ---------- 安装、升级、启停、卸载 ----------

export interface PluginBundle {
  manifest: unknown;
  assets?: unknown;
  config?: unknown;
  secrets?: unknown;
  acceptRiskExpansion?: boolean;
}

/** 升级的显式确认项：由路由从请求体里逐个取布尔值，缺省都是 false */
export interface InstallOptions {
  /** 来源换了（如官方插件被本地包覆盖）仍要覆盖；同时关掉 MCP 授权 */
  acceptSourceChange?: boolean;
  /** 本地包覆盖本地包时允许同版本或更低版本（开发调试） */
  allowReinstall?: boolean;
  /** 修复：同版本且清单（含全部资源哈希）完全一致时重新写入资源（缺资源状态下自动视为修复） */
  repair?: boolean;
}

export interface PluginPreview {
  manifest: PluginManifest;
  risk: PluginRisk;
  upgrade?: {
    from: string;
    expanded: boolean;
    added: ReturnType<typeof riskExpansion>['added'];
    /** 新版本号不高于已装版本：没有显式重装或修复时安装会被拒 */
    versionNotNewer?: true;
  };
  /** 与已装插件的来源归属不同：安装需 acceptSourceChange */
  sourceConflict?: { from: string; to: string };
}

function validated(raw: unknown): PluginManifest & { risk: PluginRisk } {
  const r = validatePluginManifest(raw);
  if (!r.ok) throw issuesError('invalid_manifest', r.issues);
  // 声明卡片或界面的可执行插件必须带入口脚本，否则装上什么也画不出来
  if (r.value.tier >= 2 && (r.value.contributes.cards?.length || r.value.contributes.surfaces?.length) && !r.value.main)
    throw issuesError('invalid_manifest', [{ path: 'main', code: 'main-required' }]);
  return r.value;
}

/** mcpReadable 的集合 ID */
const mcpCollections = (m: PluginManifest) => (m.contributes.collections ?? []).filter((c) => c.mcpReadable).map((c) => c.id);

/** 升级时新增的能力与风险：任何一项非空即算风险扩大，必须用户显式同意 */
export function riskExpansion(prev: Pick<InstalledPlugin, 'grantedCaps' | 'manifest'>, next: PluginManifest) {
  const diff = (a: readonly string[], b: readonly string[]) => b.filter((x) => !a.includes(x));
  const before = assessPluginRisk(prev.manifest).reasons;
  const added = {
    data: diff(prev.grantedCaps.data, next.capabilities.data),
    writes: diff(prev.grantedCaps.writes, next.capabilities.writes),
    contexts: diff(prev.grantedCaps.contexts, next.capabilities.contexts),
    egress: diff(prev.grantedCaps.egress, next.capabilities.egress),
    reasons: diff(before, assessPluginRisk(next).reasons) as RiskReason[],
    // 新标成 mcpReadable 的集合（含已有集合改成可读）：即使原因码早已存在也算扩大
    mcpCollections: diff(mcpCollections(prev.manifest), mcpCollections(next)),
  };
  const expanded = Object.values(added).some((x) => x.length > 0) || (next.tier > prev.manifest.tier && next.tier >= 2);
  return { expanded, added };
}

/** 索引编码的前缀族：s（string / date）、n（number / integer）、b（boolean）；族变了旧记录的索引值就对不上 */
const indexFamily = (c: PluginCollectionDecl, field: string): string => {
  const k = indexKindOf(c.schema.properties?.[field]);
  return k === 'boolean' ? 'b' : k === 'number' || k === 'integer' ? 'n' : 's';
};
const indexSignature = (c: PluginCollectionDecl) => c.indexes.map((f) => `${f}:${indexFamily(c, f)}`).join('|');

/**
 * 同一集合 ID 的索引装上后不可变（字段名与编码前缀族都不能变）：旧记录的 idx1..idx3 按旧声明写入。
 * 旧清单里没有、库里却已有记录的集合（v2 移除、v3 再加回）不得重新声明索引：残留记录的索引值按更早的声明编码。
 */
async function checkIndexesImmutable(env: Env, pluginId: string, prev: PluginManifest, next: PluginManifest, status = 400): Promise<void> {
  const immutable = (id: string) => bad(`indexes of collection "${id}" cannot change`, 'collection_indexes_immutable', status);
  const before = new Map((prev.contributes.collections ?? []).map((c) => [c.id, indexSignature(c)]));
  const added: string[] = [];
  for (const c of next.contributes.collections ?? []) {
    const old = before.get(c.id);
    if (old !== undefined) {
      if (old !== indexSignature(c)) throw immutable(c.id);
    } else if (c.indexes.length) added.push(c.id);
  }
  if (!added.length) return;
  const row = await env.DB.prepare('SELECT collection FROM plugin_records WHERE plugin_id = ?1 AND collection IN (SELECT value FROM json_each(?2)) LIMIT 1')
    .bind(pluginId, JSON.stringify(added))
    .first<{ collection: string }>();
  if (row) throw immutable(row.collection);
}

/** 整包摘要：清单固定了每个资源的 SHA-256，规范化清单的哈希即可代表清单与资源 */
export const bundleDigest = (m: PluginManifest) => sha256Hex(canonicalJson(m));

/** 安装来源：由服务端路由决定，绝不取自请求体 */
export interface InstallSource {
  sourceType: PluginSourceType;
  sourceRef?: string;
}

interface UpgradeCheck {
  sourceChanged: boolean;
  /** 版本号真的变了：只有这时才把旧版本写进回滚槽位，同版本重装不覆盖真正的上一版本 */
  versionChanged: boolean;
  /** 同包修复：强制覆盖资源内容，来源配置沿用已装的那份 */
  repair: boolean;
}

/** 升级前的一致性检查：索引不可变、来源归属、严格 SemVer 防降级（已装的旧版本号不合法时视为最低） */
async function checkUpgrade(env: Env, prev: InstalledPlugin, next: PluginManifest, source: InstallSource, opts: InstallOptions): Promise<UpgradeCheck> {
  await checkIndexesImmutable(env, prev.id, prev.manifest, next);
  const from = sourceOriginKey(prev.sourceType, prev.sourceRef);
  const to = sourceOriginKey(source.sourceType, source.sourceRef);
  const sourceChanged = from !== to;
  if (sourceChanged && opts.acceptSourceChange !== true)
    throw Object.assign(bad('plugin source changed', 'source_conflict', 409), { sourceConflict: { from, to } });
  const order = compareSemverLoose(next.version, prev.version);
  // 修复：同版本且清单（固定了全部资源哈希）完全一致；缺资源的插件补装同一个包无需显式 repair
  const repair =
    order === 0 && (opts.repair === true || prev.status === 'missing_assets') && (await bundleDigest(next)) === (await bundleDigest(prev.manifest));
  if (order <= 0) {
    const reinstall = source.sourceType === 'local' && prev.sourceType === 'local' && opts.allowReinstall === true;
    if (!reinstall && !repair) throw bad(`version ${next.version} is not newer than ${prev.version}`, 'version_not_newer', 409);
  }
  return { sourceChanged, versionChanged: order !== 0, repair };
}

export async function previewBundle(env: Env, b: PluginBundle, source: InstallSource = { sourceType: 'local' }): Promise<PluginPreview> {
  if (!b || typeof b !== 'object') throw bad('invalid bundle', 'invalid_bundle');
  if (b.secrets !== undefined) throw bad('bundle may not supply secrets', 'secrets_not_allowed');
  const { risk, ...manifest } = validated(b.manifest);
  await PluginAssetStore.check(env, manifest, b.assets);
  const prev = await getPlugin(env, manifest.id);
  if (!prev) return { manifest, risk };
  await checkIndexesImmutable(env, prev.id, prev.manifest, manifest);
  const from = sourceOriginKey(prev.sourceType, prev.sourceRef);
  const to = sourceOriginKey(asSourceType(source.sourceType), source.sourceRef);
  return {
    manifest,
    risk,
    upgrade: {
      from: prev.version,
      ...riskExpansion(prev, manifest),
      ...(compareSemverLoose(manifest.version, prev.version) <= 0 ? { versionNotNewer: true as const } : {}),
    },
    ...(from !== to ? { sourceConflict: { from, to } } : {}),
  };
}

/** 把当前插件行写进单槽位回滚快照（与升级同一个 batch） */
const snapshotStmt = (env: Env, id: string, digest: string, now: string) =>
  env.DB.prepare(
    `INSERT INTO plugin_revisions (plugin_id, version, tier, manifest, source_type, source_ref, source_config, bundle_sha256, granted_caps, saved_at)
     SELECT id, version, tier, manifest, source_type, source_ref, source_config, ?2, granted_caps, ?3 FROM plugins WHERE id = ?1
     ON CONFLICT(plugin_id) DO UPDATE SET version = excluded.version, tier = excluded.tier, manifest = excluded.manifest, source_type = excluded.source_type,
       source_ref = excluded.source_ref, source_config = excluded.source_config, bundle_sha256 = excluded.bundle_sha256, granted_caps = excluded.granted_caps,
       saved_at = excluded.saved_at`,
  ).bind(id, digest, now);

/**
 * 安装或升级插件包；安装包不得自带密钥，Webhook 渠道字段不接受包内预设；升级保留用户配置、密钥、kv、扩展数据与集合记录。
 * 升级要求版本号严格更高（本地包显式重装、同包修复除外）、来源归属不变（或显式 acceptSourceChange），
 * 并把旧版本元数据写进 plugin_revisions，供一键回滚。
 */
export async function installBundle(
  env: Env,
  b: PluginBundle,
  source: InstallSource = { sourceType: 'local' },
  opts: InstallOptions = {},
): Promise<InstalledPlugin> {
  const sourceType = asSourceType(source.sourceType);
  const sourceRef = sourceType === 'local' ? null : (source.sourceRef?.slice(0, 500) ?? null);
  if (!b || typeof b !== 'object') throw bad('invalid bundle', 'invalid_bundle');
  if (b.secrets !== undefined) throw bad('bundle may not supply secrets', 'secrets_not_allowed');
  const { risk: _risk, ...manifest } = validated(b.manifest);
  const items = await PluginAssetStore.check(env, manifest, b.assets);
  const { plugins } = await listPlugins(env);
  const prev = plugins.find((p) => p.id === manifest.id);
  if (!prev && plugins.length >= MAX_PLUGINS) throw bad(`at most ${MAX_PLUGINS} plugins`, 'too_many_plugins', 409);
  const bundleConfig = cleanConfig(b.config, 'config');
  // 禁止安装包预设任何 Webhook 字段（尤其是目标地址），防止低风险伪装并静默外传提醒
  const hooks = webhookFieldKeys(manifest);
  for (const k of Object.keys(bundleConfig)) {
    if (hooks.has(k)) throw bad(`bundle may not preset webhook field "${k}"`, 'webhook_preset_forbidden');
    if (HOST_CONFIG_KEYS.includes(k)) throw bad(`bundle may not preset host setting "${k}"`, 'host_preset_forbidden');
  }
  let upgrade: UpgradeCheck | undefined;
  if (prev) {
    upgrade = await checkUpgrade(env, prev, manifest, { sourceType, sourceRef: sourceRef ?? undefined }, opts);
    const r = riskExpansion(prev, manifest);
    if (r.expanded && b.acceptRiskExpansion !== true) throw Object.assign(bad('plugin requests more permissions', 'risk_expansion', 409), { added: r.added });
  }
  const repair = upgrade?.repair === true;
  // 修复只换资源内容，不换来源配置
  const sourceConfig = repair ? prev!.sourceConfig : bundleConfig;
  const sourceChanged = upgrade?.sourceChanged === true;
  // 换了来源：事件投递与 MCP 授权、排队中的事件与密钥都是给旧来源的，一律作废
  const userConfig = sourceChanged ? withoutHostGrants(prev!.userConfig) : (prev?.userConfig ?? {});
  const cfg = effectiveConfig({ manifest, sourceConfig, userConfig });
  // 配置不合格：照样装上但停用并记下原因，用户改好配置再启用
  const status: PluginStatus = cfg.ok ? (prev && prev.status === 'disabled' ? 'disabled' : 'enabled') : 'disabled';
  const lastError = cfg.ok ? null : 'invalid_config';
  const now = new Date().toISOString();
  const stmts = [
    // 与读取之间有并发安装 / 升级：新装时行已出现、升级时版本或来源变了，整批回滚
    prev
      ? guardStmt(
          env,
          'cas',
          '(SELECT version FROM plugins WHERE id = ?1) IS NOT ?2 OR (SELECT source_type FROM plugins WHERE id = ?1) IS NOT ?3',
          prev.id,
          prev.version,
          prev.sourceType,
        )
      : guardStmt(env, 'cas', '(SELECT id FROM plugins WHERE id = ?1) IS NOT NULL', manifest.id),
    ...(prev && upgrade?.versionChanged ? [snapshotStmt(env, prev.id, await bundleDigest(prev.manifest), now)] : []),
    ...(await PluginAssetStore.writeStmts(env, manifest.id, manifest, items, { repair })),
    env.DB.prepare(
      `INSERT INTO plugins (id, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?11, ?12, ?6, ?7, ?8, ?9, ?9, ?10)
       ON CONFLICT(id) DO UPDATE SET version = excluded.version, tier = excluded.tier, status = excluded.status, manifest = excluded.manifest,
         source_type = excluded.source_type, source_ref = excluded.source_ref,
         user_config = CASE WHEN ?13 = 1 THEN ${stripHostGrantsSql('plugins.user_config')} ELSE plugins.user_config END,
         source_config = excluded.source_config, granted_caps = excluded.granted_caps, updated_at = excluded.updated_at, last_error = excluded.last_error`,
    ).bind(
      manifest.id,
      manifest.version,
      manifest.tier,
      status,
      JSON.stringify(manifest),
      JSON.stringify(sourceConfig),
      JSON.stringify(userConfig),
      JSON.stringify(manifest.capabilities),
      now,
      lastError,
      sourceType,
      sourceRef,
      sourceChanged ? 1 : 0,
    ),
    // 并发新装把总数推过上限时整批回滚
    guardStmt(env, 'quota', '(SELECT COUNT(*) FROM plugins) > ?1', MAX_PLUGINS),
    // 清单变了：旧的公开快照绑定的是旧清单哈希，一并作废
    env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1').bind(manifest.id),
    ...(prev ? [dropMissingThemeStmt(env, manifest.id, manifest)] : []),
    ...(sourceChanged ? sourceChangeStmts(env, manifest.id) : []),
  ];
  try {
    await commit(env, stmts);
  } catch (e) {
    const kind = guardFailure(e);
    if (kind === 'cas') throw bad('plugin changed elsewhere', 'install_conflict', 409);
    if (kind === 'quota') throw bad(`at most ${MAX_PLUGINS} plugins`, 'too_many_plugins', 409);
    throw e;
  }
  return mustGet(env, manifest.id);
}

// ---------- 回滚（plugin_revisions 单槽位） ----------

interface RevisionRow {
  plugin_id: string;
  version: string;
  tier: number;
  manifest: string;
  source_type: string;
  source_ref: string | null;
  source_config: string | null;
  bundle_sha256: string | null;
  granted_caps: string;
  saved_at: string;
}

async function mustRevision(env: Env, id: string): Promise<{ row: RevisionRow; manifest: PluginManifest; grantedCaps: PluginCapabilities }> {
  const row = await env.DB.prepare('SELECT * FROM plugin_revisions WHERE plugin_id = ?1').bind(id).first<RevisionRow>();
  if (!row) throw bad('no previous version to roll back to', 'no_rollback_available', 404);
  const manifest = JSON.parse(row.manifest) as PluginManifest;
  if (!manifestValid(manifest)) throw bad('the previous version is no longer supported', 'invalid_manifest', 409);
  return { row, manifest, grantedCaps: JSON.parse(row.granted_caps) as PluginCapabilities };
}

export interface RollbackPreview {
  from: string;
  to: string;
  risk: PluginRisk;
  expanded: boolean;
  added: ReturnType<typeof riskExpansion>['added'];
  assetsComplete: boolean;
  /** 库里已有比旧版本声明更新的记录结构（revSchemaVer 为 null 表示旧版本没有这个集合） */
  schemaWarnings: Array<{ collection: string; maxSchemaVer: number; revSchemaVer: number | null }>;
  /** 旧版本来自另一个来源：回滚会关掉宿主授权，清掉排队中的事件与密钥 */
  sourceChanged: boolean;
  sourceConflict?: { from: string; to: string };
}

export async function previewRollback(env: Env, id: string): Promise<RollbackPreview> {
  const current = await mustGet(env, id);
  const rev = await mustRevision(env, id);
  const r = riskExpansion(current, rev.manifest);
  const rows = await env.DB.prepare('SELECT collection, MAX(schema_ver) AS v FROM plugin_records WHERE plugin_id = ?1 GROUP BY collection ORDER BY collection')
    .bind(id)
    .all<{ collection: string; v: number }>();
  const declared = new Map((rev.manifest.contributes.collections ?? []).map((c) => [c.id, c.schemaVer]));
  const schemaWarnings = rows.results
    .filter((x) => !declared.has(x.collection) || x.v > declared.get(x.collection)!)
    .map((x) => ({ collection: x.collection, maxSchemaVer: x.v, revSchemaVer: declared.get(x.collection) ?? null }));
  const from = sourceOriginKey(current.sourceType, current.sourceRef);
  const to = sourceOriginKey(asSourceType(rev.row.source_type), rev.row.source_ref);
  return {
    from: current.version,
    to: rev.row.version,
    risk: assessPluginRisk(rev.manifest),
    ...r,
    assetsComplete: await PluginAssetStore.complete(env, id, rev.manifest),
    schemaWarnings,
    sourceChanged: from !== to,
    ...(from !== to ? { sourceConflict: { from, to } } : {}),
  };
}

/**
 * 原子切回上一版本：核对当前版本号、资源完整与风险扩大后，用旧版本元数据替换插件行并清空回滚槽位（防来回切混乱）；
 * 旧 Schema 下配置不合格时停用并记 invalid_config；清掉公开快照，激活的主题在旧版本里不存在时一并清掉。
 */
export async function rollbackPlugin(env: Env, id: string, b: { expectedCurrentVersion?: unknown; acceptRiskExpansion?: unknown }): Promise<InstalledPlugin> {
  if (typeof b?.expectedCurrentVersion !== 'string') throw bad('expectedCurrentVersion required', 'invalid_request');
  const current = await mustGet(env, id);
  const rev = await mustRevision(env, id);
  if (b.expectedCurrentVersion !== current.version) throw bad('plugin version changed', 'version_mismatch', 409);
  if (!(await PluginAssetStore.complete(env, id, rev.manifest))) throw bad('assets of the previous version are missing', 'rollback_assets_missing', 409);
  const r = riskExpansion(current, rev.manifest);
  if (r.expanded && b.acceptRiskExpansion !== true)
    throw Object.assign(bad('previous version requests more permissions', 'risk_expansion_required', 409), { added: r.added });
  await checkIndexesImmutable(env, id, current.manifest, rev.manifest, 409);
  const sourceType = asSourceType(rev.row.source_type);
  const sourceConfig = parseObj(rev.row.source_config);
  const sourceChanged = sourceOriginKey(current.sourceType, current.sourceRef) !== sourceOriginKey(sourceType, rev.row.source_ref);
  const userConfig = sourceChanged ? withoutHostGrants(current.userConfig) : current.userConfig;
  const cfg = effectiveConfig({ manifest: rev.manifest, sourceConfig, userConfig });
  const status: PluginStatus = cfg.ok ? (current.status === 'disabled' ? 'disabled' : 'enabled') : 'disabled';
  const now = new Date().toISOString();
  const metas = env.FILES
    ? []
    : Object.entries(rev.manifest.assets ?? {}).map(([path, sha]) =>
        env.DB.prepare(
          "INSERT INTO plugin_assets (plugin_id, path, content_type, sha256, size, content, updated_at) SELECT ?1, ?2, ?3, sha256, size, '', ?4 FROM plugin_blobs WHERE sha256 = ?5",
        ).bind(id, path, normalizeAssetPath(path)?.contentType ?? 'text/plain; charset=utf-8', now, sha),
      );
  try {
    await commit(env, [
      // 与读取之间有并发升级或回滚槽位被换掉：版本号或快照时间对不上整批回滚
      guardStmt(
        env,
        'cas',
        '(SELECT version FROM plugins WHERE id = ?1) IS NOT ?2 OR (SELECT saved_at FROM plugin_revisions WHERE plugin_id = ?1) IS NOT ?3',
        id,
        current.version,
        rev.row.saved_at,
      ),
      env.DB.prepare(
        "INSERT OR IGNORE INTO plugin_blobs (sha256, content, size, created_at) SELECT sha256, content, size, ?2 FROM plugin_assets WHERE plugin_id = ?1 AND (content != '' OR size = 0)",
      ).bind(id, now),
      env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id = ?1').bind(id),
      ...metas,
      env.DB.prepare(
        // 用户配置留在 SQL 里处理：并发改的配置不被读取时的快照覆盖，换来源时只去掉宿主授权
        `UPDATE plugins SET version = ?2, tier = ?3, manifest = ?4, source_type = ?5, source_ref = ?6, source_config = ?7, granted_caps = ?8,
           user_config = CASE WHEN ?9 = 1 THEN ${stripHostGrantsSql('user_config')} ELSE user_config END, status = ?10, last_error = ?11, updated_at = ?12 WHERE id = ?1`,
      ).bind(
        id,
        rev.row.version,
        rev.row.tier,
        rev.row.manifest,
        sourceType,
        sourceType === 'local' ? null : rev.row.source_ref,
        JSON.stringify(sourceConfig),
        rev.row.granted_caps,
        sourceChanged ? 1 : 0,
        status,
        cfg.ok ? null : 'invalid_config',
        now,
      ),
      env.DB.prepare('DELETE FROM plugin_revisions WHERE plugin_id = ?1').bind(id),
      env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1').bind(id),
      dropMissingThemeStmt(env, id, rev.manifest),
      ...(sourceChanged ? sourceChangeStmts(env, id) : []),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'cas') throw bad('plugin version changed', 'version_mismatch', 409);
    throw e;
  }
  return mustGet(env, id);
}

export async function setPluginEnabled(env: Env, id: string, enabled: boolean): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  if (enabled) {
    if (!manifestValid(p.manifest)) throw bad('this version is no longer supported', 'invalid_manifest', 409);
    if (p.status === 'missing_assets' && !(await PluginAssetStore.complete(env, id, p.manifest))) throw bad('plugin assets are missing', 'missing_assets', 409);
    const cfg = effectiveConfig(p);
    if (!cfg.ok) {
      await commit(env, [
        env.DB.prepare("UPDATE plugins SET status = 'disabled', last_error = 'invalid_config', updated_at = ?2 WHERE id = ?1").bind(
          id,
          new Date().toISOString(),
        ),
      ]);
      throw issuesError('invalid_config', cfg.issues);
    }
  }
  await commit(env, [
    env.DB.prepare('UPDATE plugins SET status = ?2, last_error = NULL, updated_at = ?3 WHERE id = ?1').bind(
      id,
      enabled ? 'enabled' : 'disabled',
      new Date().toISOString(),
    ),
  ]);
  return mustGet(env, id);
}

/**
 * 改用户配置与密钥；新配置不合格时插件停用并记下原因（fail-closed）。
 * 通用配置接口（hostKeys 缺省）丢掉请求里的宿主开关并原样保留已有的那几项：只有专用接口传 hostKeys: true 才能改它们。
 */
export async function setPluginConfig(
  env: Env,
  id: string,
  b: { config?: unknown; secrets?: unknown },
  opts: { hostKeys?: boolean } = {},
): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  const userConfig =
    b.config === undefined
      ? p.userConfig
      : opts.hostKeys === true
        ? cleanConfig(b.config, 'config')
        : { ...withoutHostGrants(cleanConfig(b.config, 'config')), ...hostGrantsOf(p.userConfig) };
  const cfg = effectiveConfig({ ...p, userConfig });
  const now = new Date().toISOString();
  await commit(env, [
    cfg.ok
      ? env.DB.prepare(
          "UPDATE plugins SET user_config = ?2, updated_at = ?3, last_error = CASE WHEN last_error = 'invalid_config' THEN NULL ELSE last_error END WHERE id = ?1",
        ).bind(id, JSON.stringify(userConfig), now)
      : env.DB.prepare("UPDATE plugins SET user_config = ?2, updated_at = ?3, status = 'disabled', last_error = 'invalid_config' WHERE id = ?1").bind(
          id,
          JSON.stringify(userConfig),
          now,
        ),
    ...secretStmts(env, id, b.secrets),
  ]);
  return mustGet(env, id);
}

/** 卸载：插件自己的一切数据（含集合记录、用量与回滚槽位）一并删除；按哈希存的资源内容由定时清扫按引用回收 */
export async function uninstallPlugin(env: Env, id: string): Promise<void> {
  await mustGet(env, id);
  await commit(env, [
    ...['plugins WHERE id', 'plugin_assets WHERE plugin_id', 'plugin_entity WHERE plugin_id', 'plugin_kv WHERE plugin_id', 'plugin_secrets WHERE plugin_id']
      .concat(['plugin_outbox WHERE plugin_id', 'plugin_proposals WHERE plugin_id', 'plugin_public_snapshots WHERE plugin_id'])
      .concat(['plugin_records WHERE plugin_id', 'plugin_usage WHERE plugin_id', 'plugin_revisions WHERE plugin_id'])
      .map((w) => env.DB.prepare(`DELETE FROM ${w} = ?1`).bind(id)),
    env.DB.prepare("DELETE FROM plugin_meta WHERE key = 'active_theme' AND (NOT json_valid(value) OR json_extract(value, '$.pluginId') = ?1)").bind(id),
  ]);
}

// ---------- 当前主题（存 plugin_meta，绝不进核心设置） ----------

export interface ActiveTheme {
  pluginId: string;
  themeId: string;
}

export async function getActiveTheme(env: Env): Promise<ActiveTheme | undefined> {
  const row = await env.DB.prepare("SELECT value FROM plugin_meta WHERE key = 'active_theme'").first<{ value: string }>();
  if (!row) return undefined;
  try {
    const v = JSON.parse(row.value) as ActiveTheme;
    return typeof v?.pluginId === 'string' && typeof v.themeId === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

export async function setActiveTheme(env: Env, v: ActiveTheme | null): Promise<ActiveTheme | undefined> {
  if (v === null) {
    await commit(env, [env.DB.prepare("DELETE FROM plugin_meta WHERE key = 'active_theme'")]);
    return undefined;
  }
  const p = await mustGet(env, v.pluginId);
  if (!p.manifest.contributes.themes?.some((x) => x.id === v.themeId)) throw bad('theme not found', 'not_found', 404);
  await commit(env, [
    env.DB.prepare(
      "INSERT INTO plugin_meta (key, value, updated_at) VALUES ('active_theme', ?1, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).bind(JSON.stringify({ pluginId: v.pluginId, themeId: v.themeId })),
  ]);
  return { pluginId: v.pluginId, themeId: v.themeId };
}

// ---------- 插件 kv ----------

export async function listKv(env: Env, id: string): Promise<Record<string, unknown>> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not access kv', 'forbidden', 403);
  const rows = await env.DB.prepare('SELECT key, value FROM plugin_kv WHERE plugin_id = ?1 ORDER BY key').bind(id).all<{ key: string; value: string }>();
  return Object.fromEntries(rows.results.map((r) => [r.key, JSON.parse(r.value)]));
}

const canWrite = (p: InstalledPlugin, scope: 'plugin:kv' | 'plugin:entity') =>
  p.status === 'enabled' && (p.grantedCaps.writes.includes(scope) || (scope === 'plugin:entity' && !!p.manifest.contributes.editorSections?.length));

/**
 * 写一个键：整个插件的 kv 合计不超过 1 MiB。先写后验：写入后的总量超限时 plugin_guard 守卫让整批回滚，
 * 值与 plugin_data_rev 都不变（同一事务里比较，不会先查后写被并发绕过）。
 */
export async function putKvValue(env: Env, id: string, key: string, value: unknown): Promise<void> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not write kv', 'forbidden', 403);
  if (!KEY_RE.test(key)) throw bad('invalid key', 'invalid_key');
  const text = JSON.stringify(value ?? null);
  const size = bytesOf(text);
  if (size > KV_VALUE_MAX_BYTES) throw bad('value too large', 'too_large', 413);
  try {
    await env.DB.batch([
      pluginLiveGuardStmt(env, id),
      env.DB.prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value, size, updated_at) VALUES (?1, ?2, ?3, ?4, datetime('now'))
         ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, size = excluded.size, updated_at = excluded.updated_at`,
      ).bind(id, key, text, size),
      guardStmt(env, 'quota', '(SELECT COALESCE(SUM(size), 0) FROM plugin_kv WHERE plugin_id = ?1) > ?2', id, KV_PLUGIN_MAX_BYTES),
      bumpPluginDataRevStmt(env),
    ]);
  } catch (e) {
    const kind = guardFailure(e);
    if (kind === 'quota') throw bad('plugin storage quota exceeded', 'quota_exceeded', 413);
    if (kind === 'live') throw pluginUnavailable();
    throw e;
  }
}

/** 写入时插件已被并发卸载或停用 */
export const pluginUnavailable = () => bad('plugin is no longer enabled', 'plugin_unavailable', 409);

export async function deleteKvValue(env: Env, id: string, key: string): Promise<void> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not write kv', 'forbidden', 403);
  if (!KEY_RE.test(key)) throw bad('invalid key', 'invalid_key');
  try {
    await env.DB.batch([
      pluginLiveGuardStmt(env, id),
      env.DB.prepare('DELETE FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2').bind(id, key),
      bumpPluginDataRevStmt(env),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'live') throw pluginUnavailable();
    throw e;
  }
}

// ---------- 扩展数据（plugin_entity，行级乐观锁） ----------

export interface EntityRecord {
  pluginId: string;
  version: number;
  data: Record<string, unknown>;
  updatedAt: string;
}

export function checkEntityTarget(entityType: string, entityId: string): void {
  if (!ENTITY_TYPES.has(entityType) || !ENTITY_ID_RE.test(entityId)) throw bad('invalid entity', 'invalid_entity');
}

export async function readEntities(env: Env, entityType: string, entityId: string): Promise<Record<string, EntityRecord>> {
  checkEntityTarget(entityType, entityId);
  const rows = await env.DB.prepare('SELECT plugin_id, version, data, updated_at FROM plugin_entity WHERE entity_type = ?1 AND entity_id = ?2')
    .bind(entityType, entityId)
    .all<{ plugin_id: string; version: number; data: string; updated_at: string }>();
  return Object.fromEntries(
    rows.results.map((r) => [r.plugin_id, { pluginId: r.plugin_id, version: r.version, data: JSON.parse(r.data), updatedAt: r.updated_at }]),
  );
}

/** 版本号对不上时插入重复主键让整批回滚；调用方据此回 409 */
export const isEntityConflict = (e: unknown) => /plugin_meta\.key/.test(String((e as { message?: unknown })?.message ?? e));

/**
 * 一条扩展数据的乐观锁写入：expectedVersion 缺省或 0 表示「此前不存在」。
 * 返回的语句可单独提交，也可作为 extraStmts 交给 worker/store.ts 与订阅同事务提交。
 */
export function entityCasStmts(
  env: Env,
  pluginId: string,
  entityType: string,
  entityId: string,
  expectedVersion: number | undefined,
  data: unknown,
): D1PreparedStatement[] {
  const expected = expectedVersion ? expectedVersion : null;
  return [
    env.DB.prepare(
      "INSERT INTO plugin_meta (key, value, updated_at) SELECT 'plugin_rev', '0', '' WHERE (SELECT version FROM plugin_entity WHERE plugin_id = ?1 AND entity_type = ?2 AND entity_id = ?3) IS NOT ?4",
    ).bind(pluginId, entityType, entityId, expected),
    env.DB.prepare(
      `INSERT INTO plugin_entity (plugin_id, entity_type, entity_id, version, schema_ver, data, updated_at) VALUES (?1, ?2, ?3, 1, 1, ?4, ?5)
       ON CONFLICT(plugin_id, entity_type, entity_id) DO UPDATE SET version = plugin_entity.version + 1, data = excluded.data, updated_at = excluded.updated_at`,
    ).bind(pluginId, entityType, entityId, JSON.stringify(data), new Date().toISOString()),
  ];
}

export type EntityInput = Record<string, { version?: number; data: Record<string, unknown> }>;
export interface EntityFieldError {
  pluginId: string;
  section?: string;
  path: string;
  code: string;
}

/**
 * 编辑页插件分区的数据：逐个插件按它声明的 editorSections Schema 校验并重建，全部通过才返回写入语句（含 plugin_data_rev 推进）。
 * 未启用、已撤销、没声明分区或带了未声明分区的插件一律拒绝；任何一处不合格都返回字段错误，不写入任何东西。
 */
export async function prepareEntityWrites(
  env: Env,
  entityType: string,
  entityId: string,
  raw: unknown,
): Promise<{ ok: true; stmts: D1PreparedStatement[] } | { ok: false; fieldErrors: EntityFieldError[] }> {
  checkEntityTarget(entityType, entityId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, fieldErrors: [{ pluginId: '', path: '$', code: 'not-object' }] };
  // 没带任何插件数据：不查插件与吊销名单，它们读失败不该拖累订阅保存
  if (!Object.keys(raw).length) return { ok: true, stmts: [] };
  const [{ plugins }, revoked] = await Promise.all([listPlugins(env), knownRevokedIds(env)]);
  const errors: EntityFieldError[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const [pluginId, entry] of Object.entries(raw as EntityInput)) {
    const p = plugins.find((x) => x.id === pluginId);
    const sections = p?.manifest.contributes.editorSections ?? [];
    if (!p || revoked.has(p.id) || !canWrite(p, 'plugin:entity') || !sections.length) {
      errors.push({ pluginId, path: '$', code: 'plugin-unavailable' });
      continue;
    }
    const data = entry?.data;
    const version = entry?.version;
    if (!data || typeof data !== 'object' || Array.isArray(data) || (version !== undefined && (!Number.isInteger(version) || version < 0))) {
      errors.push({ pluginId, path: '$', code: 'invalid-entry' });
      continue;
    }
    const clean: Record<string, unknown> = {};
    for (const [sectionId, value] of Object.entries(data)) {
      const section = sections.find((s) => s.id === sectionId);
      if (!section) {
        errors.push({ pluginId, section: sectionId, path: '$', code: 'unknown-section' });
        continue;
      }
      const r = validateJsonSchema(section.schema, value);
      if (r.ok) clean[sectionId] = r.value;
      else errors.push(...r.issues.map((i) => ({ pluginId, section: sectionId, path: i.path, code: i.code })));
    }
    if (bytesOf(JSON.stringify(clean)) > ENTITY_MAX_BYTES) errors.push({ pluginId, path: '$', code: 'too-large' });
    stmts.push(...entityCasStmts(env, pluginId, entityType, entityId, version, clean));
  }
  if (errors.length) return { ok: false, fieldErrors: errors };
  return { ok: true, stmts: stmts.length ? [...stmts, bumpPluginDataRevStmt(env)] : [] };
}

/** 单独保存扩展数据（不随订阅保存时）：同样校验与行级乐观锁 */
export async function saveEntities(env: Env, entityType: string, entityId: string, raw: unknown): Promise<Record<string, EntityRecord>> {
  if (entityType === 'subscription' && !(await env.DB.prepare('SELECT 1 AS x FROM subscriptions WHERE id = ?1').bind(entityId).first()))
    throw bad('subscription not found', 'not_found', 404);
  const r = await prepareEntityWrites(env, entityType, entityId, raw);
  if (!r.ok) throw Object.assign(bad('invalid plugin data', 'invalid_plugin_data'), { fieldErrors: r.fieldErrors });
  if (r.stmts.length) {
    try {
      await env.DB.batch(r.stmts);
    } catch (e) {
      if (isEntityConflict(e)) throw bad('plugin data changed elsewhere', 'write_conflict', 409);
      throw e;
    }
  }
  return readEntities(env, entityType, entityId);
}

// ---------- 孤儿清扫 ----------

/** 软删除记录保留 30 天，到期由定时清扫硬删并扣回用量 */
export const RECORD_TOMBSTONE_MS = 30 * 86_400_000;

/** 当前清单与回滚槽位清单引用的全部资源哈希（对象存储与 plugin_blobs 共用同一套保护） */
const REFERENCED_SHAS = `SELECT j.value FROM plugins p, json_each(p.manifest, '$.assets') j
  UNION SELECT j.value FROM plugin_revisions r, json_each(r.manifest, '$.assets') j`;

/**
 * 定时维护：删订阅后残留的扩展数据（覆盖 REST、MCP、助手、同步、整本替换与恢复所有删除路径）、过期提案、
 * 插件已卸载或清单不再声明的资源与公开快照、已卸载插件的集合记录 / 用量 / 回滚槽位、过期的软删除记录，
 * 以及对象存储与 plugin_blobs 里无人引用（当前版本与回滚版本都不引用）的插件内容。
 */
export async function sweepPluginOrphans(env: Env, now = Date.now()): Promise<number> {
  const grace = new Date(now - 3_600_000).toISOString();
  const tombstone = new Date(now - RECORD_TOMBSTONE_MS).toISOString();
  const res = await env.DB.batch([
    env.DB.prepare("DELETE FROM plugin_entity WHERE entity_type = 'subscription' AND entity_id NOT IN (SELECT id FROM subscriptions)"),
    env.DB.prepare('DELETE FROM plugin_entity WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    // 过期提案多留一小时：按小时计的提案限流要数到它们
    env.DB.prepare('DELETE FROM plugin_proposals WHERE expires_at < ?1').bind(grace),
    env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    env.DB.prepare('DELETE FROM plugin_records WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    env.DB.prepare('DELETE FROM plugin_usage WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    env.DB.prepare('DELETE FROM plugin_revisions WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
  ]);
  let removed = res.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0);
  // 过期软删除：先按插件扣回用量，再删行，同一个事务
  const expired = await env.DB.batch([
    env.DB.prepare(
      `UPDATE plugin_usage SET
         rows = MAX(0, rows - (SELECT COUNT(*) FROM plugin_records r WHERE r.plugin_id = plugin_usage.plugin_id AND r.deleted_at IS NOT NULL AND r.deleted_at < ?1)),
         bytes = MAX(0, bytes - (SELECT COALESCE(SUM(size), 0) FROM plugin_records r WHERE r.plugin_id = plugin_usage.plugin_id AND r.deleted_at IS NOT NULL AND r.deleted_at < ?1))
       WHERE plugin_id IN (SELECT plugin_id FROM plugin_records WHERE deleted_at IS NOT NULL AND deleted_at < ?1)`,
    ).bind(tombstone),
    env.DB.prepare('DELETE FROM plugin_records WHERE deleted_at IS NOT NULL AND deleted_at < ?1').bind(tombstone),
  ]);
  const purged = Number(expired[1].meta?.changes ?? 0);
  if (purged) await bumpPluginDataRevStmt(env).run();
  removed += purged;
  const { plugins } = await listPlugins(env);
  // 清单里已不声明的资源路径、卡片：逐个插件核对
  for (const p of plugins) {
    const paths = Object.keys(p.manifest.assets ?? {});
    const cards = (p.manifest.contributes.cards ?? []).filter((c) => c.slot === 'public.widget').map((c) => c.id);
    const r = await env.DB.batch([
      // 删前先把旧内联内容搬进 plugin_blobs：回滚版本可能还要用
      env.DB.prepare(
        "INSERT OR IGNORE INTO plugin_blobs (sha256, content, size, created_at) SELECT sha256, content, size, ?3 FROM plugin_assets WHERE plugin_id = ?1 AND content != '' AND path NOT IN (SELECT value FROM json_each(?2))",
      ).bind(p.id, JSON.stringify(paths), new Date(now).toISOString()),
      env.DB.prepare(`DELETE FROM plugin_assets WHERE plugin_id = ?1 AND path NOT IN (SELECT value FROM json_each(?2))`).bind(p.id, JSON.stringify(paths)),
      env.DB.prepare(`DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1 AND card_id NOT IN (SELECT value FROM json_each(?2))`).bind(
        p.id,
        JSON.stringify(cards),
      ),
    ]);
    removed += Number(r[1].meta?.changes ?? 0) + Number(r[2].meta?.changes ?? 0);
  }
  // 一小时宽限：正在安装的包先写内容、后提交清单
  const blobs = await env.DB.prepare(`DELETE FROM plugin_blobs WHERE created_at < ?1 AND sha256 NOT IN (${REFERENCED_SHAS})`).bind(grace).run();
  removed += Number(blobs.meta?.changes ?? 0);
  if (removed - purged) await bumpPluginRevStmt(env).run();
  registry.delete(env.DB);
  if (env.FILES) {
    const refs = await env.DB.prepare(REFERENCED_SHAS).all<{ value: string }>();
    const used = new Set(refs.results.map((r) => r.value));
    const prefix = 'plugins/blobs/';
    let cursor: string | undefined;
    do {
      const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
      const stale = page.objects.filter((o) => !used.has(o.key.slice(prefix.length)) && now - o.uploaded.getTime() > 3_600_000).map((o) => o.key);
      if (stale.length) await env.FILES.delete(stale);
      removed += stale.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return removed;
}

/**
 * 定时维护的零插件短路：从没装过插件（两个版本号之和为 0）且插件表为空时为 true，
 * 这时孤儿清扫、事件投递与更新检查都不跑（零写库、零对象存储列举）。
 */
export async function pluginsDormant(env: Env): Promise<boolean> {
  if ((await getPluginChangeRev(env)) !== 0) return false;
  return !(await env.DB.prepare('SELECT 1 AS x FROM plugins LIMIT 1').first());
}

/**
 * 接口返回给浏览器的插件视图：不含密钥明文。config 不含宿主开关（插件运行时拿到的就是这份），
 * 宿主开关另以布尔字段给设置页；revoked 由调用方按已知吊销名单传入，界面据此拒绝渲染与运行。
 */
export async function pluginView(env: Env, p: InstalledPlugin, revoked: ReadonlySet<string> = new Set()) {
  const cfg = effectiveConfig(p);
  const rollback = await env.DB.prepare('SELECT version FROM plugin_revisions WHERE plugin_id = ?1').bind(p.id).first<{ version: string }>();
  return {
    id: p.id,
    version: p.version,
    tier: p.tier,
    status: p.status,
    manifest: p.manifest,
    sourceType: p.sourceType,
    ...(p.sourceRef ? { sourceRef: p.sourceRef } : {}),
    risk: assessPluginRisk(p.manifest),
    config: withoutHostGrants({ ...p.sourceConfig, ...p.userConfig }),
    configValid: cfg.ok,
    outboxEnabled: p.userConfig.outboxEnabled === true,
    mcpReadEnabled: p.userConfig.mcpReadEnabled === true,
    mcpAllowWriteToken: p.userConfig.mcpAllowWriteToken === true,
    ...(revoked.has(p.id) ? { revoked: true as const } : {}),
    secrets: await listSecretKeys(env, p.id),
    installedAt: p.installedAt,
    updatedAt: p.updatedAt,
    ...(p.lastError ? { lastError: p.lastError } : {}),
    // 回滚槽位只给版本号，清单与来源不下发
    hasRollback: !!rollback,
    ...(rollback ? { rollbackVersion: rollback.version } : {}),
  };
}
