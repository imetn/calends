// 插件存储：注册表、随包资源、安装与升级、回滚、配置与只写密钥、插件自己的 kv、挂在核心记录上的扩展数据与孤儿清扫。
// 数据在按需建的插件表里（见 schema.ts，从没装过插件的库没有这些表）；不碰账本数据、不推进账本 kv.rev。
// 插件元数据改动推进 plugin_rev，kv、扩展数据与集合记录推进独立的 plugin_data_rev（都存核心 kv 的 plugins:* 键）。
// 核心存储层（worker/store.ts）不导入这里：需要与账本同事务提交的语句，由调用方作为 extraStmts 传给它。
import { t } from '../../shared/i18n.ts';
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
  needsNewerHost,
  normalizeAssetPath,
  validateJsonSchema,
  validatePluginManifest,
  type Issue,
  type PluginCapabilities,
  type PluginCollectionDecl,
  type PluginManifest,
  type PluginRisk,
  type RiskReason,
  sanitizeValue,
} from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { knownRevokedIds } from './github.ts';
import { toolLedgerActions } from '../../shared/plugin-tools.ts';
import { DATA_REV_KEY, REV_KEY, THEME_KEY, getPluginRev, pluginSchemaStmts, retryIfSchemaAppeared } from './schema.ts';

export { getPluginRev };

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
  /** 版本戳：这一行的安装、清单、启停、配置或授权每改一次就换新；浏览器改配置时带回来核对，不进备份 */
  etag: string;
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

/** 推进 plugin_rev 的语句：放进插件元数据写入的同一个 batch，浏览器与自动备份据此知道插件变了；插件表还没建时这一行不存在，什么都不改 */
export const bumpPluginRevStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare(`UPDATE kv SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = datetime('now') WHERE key = '${REV_KEY}'`);

/**
 * 推进 plugin_data_rev：kv、扩展数据与集合记录的高频写入只推进它，不让浏览器重读插件列表；
 * 行在第一次写入时创建。
 */
export const bumpPluginDataRevStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES ('${DATA_REV_KEY}', '1', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(kv.value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at`,
  );

export async function getPluginDataRev(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT CAST(value AS INTEGER) AS rev FROM kv WHERE key = '${DATA_REV_KEY}'`).first<{ rev: number }>();
  return row?.rev ?? 0;
}

/** 自动备份的插件改动指纹：两个版本号都只增不减，和变了即有改动 */
export async function getPluginChangeRev(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(CAST(value AS INTEGER)), 0) AS rev FROM kv WHERE key IN ('${REV_KEY}', '${DATA_REV_KEY}')`).first<{
    rev: number;
  }>();
  return row?.rev ?? 0;
}

/**
 * 零触发器回滚守卫：条件成立时向 plugin_data 插入一行违反对应具名约束（plugin_guard_*）的数据，让整批 DB.batch 回滚；
 * 条件不成立时什么也不插入。错误消息里的约束名区分 409 / 413 / 429 / 插件已不可写。
 */
export type GuardKind = 'cas' | 'quota' | 'rate' | 'live';
export const guardStmt = (env: Env, kind: GuardKind, failWhen: string, ...binds: unknown[]): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO plugin_data (plugin_id, kind, collection, record_id, data, size, created_at, updated_at) SELECT '', '!${kind}', '', '', '', 0, '', '' WHERE ${failWhen}`,
  ).bind(...binds);

/**
 * 插件仍是读到的那一份（版本戳没变）：凡是先读插件再写库的操作都放进同一个 batch。
 * 与卸载、重装、升级、停用、改授权、恢复备份并发时整批回滚；用量计数、集合记录等数据写入不换版本戳，互不冲突。
 */
export const pluginGuardStmt = (env: Env, p: Pick<InstalledPlugin, 'id' | 'etag'>): D1PreparedStatement =>
  guardStmt(env, 'live', '(SELECT etag FROM plugins WHERE id = ?1) IS NOT ?2', p.id, p.etag);

/** 数据写入用：除版本戳外还要求插件已启用 */
export const pluginLiveGuardStmt = (env: Env, p: Pick<InstalledPlugin, 'id' | 'etag'>): D1PreparedStatement =>
  guardStmt(env, 'live', "(SELECT etag FROM plugins WHERE id = ?1 AND status = 'enabled') IS NOT ?2", p.id, p.etag);

const newEtag = () => crypto.randomUUID();
/** 插件在读取之后被改过：整批没写 */
const pluginChanged = () => bad(t('server.writeConflict'), 'write_conflict', 409);

/** 守卫失败的类型；其他错误返回 undefined */
export function guardFailure(e: unknown): GuardKind | undefined {
  const m = /plugin_guard_(cas|quota|rate|live)\b/.exec(String((e as { message?: unknown })?.message ?? e));
  return m ? (m[1] as GuardKind) : undefined;
}

/** 进程内注册表缓存：按 env.DB 分键（托管时一个进程挂多个库），plugin_rev 变了才重读 */
const registry = new WeakMap<D1Database, { rev: number; plugins: InstalledPlugin[] }>();

interface PluginRow {
  id: string;
  etag: string;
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
    etag: r.etag,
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

export const pluginRowsStmt = (env: Env) =>
  env.DB.prepare(
    `SELECT id, etag, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error
     FROM plugins ORDER BY installed_at, id`,
  );

/** 全部已装插件（含停用的）；与 plugin_rev 同一个快照读取，缓存命中时只读一行；插件表还没建时为空 */
export async function listPlugins(env: Env): Promise<{ rev: number; plugins: InstalledPlugin[] }> {
  const rev = await getPluginRev(env);
  if (rev === 0) return { rev, plugins: [] };
  const hit = registry.get(env.DB);
  if (hit && hit.rev === rev) return hit;
  const [revRow, rows] = await env.DB.batch([env.DB.prepare(`SELECT CAST(value AS INTEGER) AS rev FROM kv WHERE key = '${REV_KEY}'`), pluginRowsStmt(env)]);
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
 * （单文件 512 KiB、每个插件 2 MiB）；没有时存 D1 的 plugin_blobs（单文件 256 KiB、每个插件 512 KiB）。
 * 路径与哈希只在清单里。同一份内容只存一次，上一版本（plugins.previous）引用的内容在清扫时同样受保护，回滚无需重新下载。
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
   * repair 时无条件覆盖同哈希的内容（损坏的内容才真正被修好）；对象存储里已有但上传超过 30 分钟的对象重新写一次，
   * 刷新上传时间，避免清扫（按一小时宽限删无人引用的对象）恰好在清单提交前删掉它。
   */
  async writeStmts(env: Env, items: CheckedAsset[], opts: { repair?: boolean } = {}): Promise<D1PreparedStatement[]> {
    const now = new Date().toISOString();
    if (env.FILES) {
      // 逐个传时十几个文件要等好几秒；任何一个失败都在写清单之前抛出。内容相同的只传一次：并行写同一个键会互相踩临时文件
      const unique = [...new Map(items.map((a) => [a.sha256, a])).values()];
      await Promise.all(
        unique.map(async (a) => {
          const head = opts.repair ? null : await env.FILES!.head(blobKey(a.sha256));
          if (!head || Date.now() - head.uploaded.getTime() > BLOB_REFRESH_MS)
            await env.FILES!.put(blobKey(a.sha256), enc.encode(a.content), { httpMetadata: { contentType: a.contentType } });
        }),
      );
      return [];
    }
    const verb = opts.repair ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';
    return items.map((a) =>
      env.DB.prepare(`${verb} INTO plugin_blobs (sha256, content, size, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(a.sha256, a.content, a.size, now),
    );
  },

  /** 读取一个资源：只认清单里声明过的路径，按哈希找内容；各处存储依次核对，都对不上时 fail-closed */
  async read(
    env: Env,
    plugin: Pick<InstalledPlugin, 'manifest'>,
    rawPath: string,
  ): Promise<{ content: Uint8Array; contentType: string; sha256: string } | undefined> {
    const norm = normalizeAssetPath(rawPath);
    const want = norm && plugin.manifest.assets?.[norm.path];
    if (!norm || !want) return undefined;
    const r = await loadVerified(env, want);
    if (r === 'missing') return undefined;
    if (r === 'corrupt') throw bad('asset integrity check failed', 'asset_integrity', 502);
    return { content: r, contentType: norm.contentType, sha256: want };
  },

  /**
   * 清单声明的资源是否都在且完好（对象存储或 plugin_blobs）：逐个读出内容，核对字节数与 SHA-256，
   * 不只看行或对象是否存在。恢复备份、回滚与重新启用前据此判断。插件表还没建时（恢复到新库）只看对象存储。
   */
  async complete(env: Env, manifest: PluginManifest, tables = true): Promise<boolean> {
    for (const sha of Object.values(manifest.assets ?? {})) if (!((await loadVerified(env, sha, tables)) instanceof Uint8Array)) return false;
    return true;
  },
};

/** 对象存储里已有的同哈希对象超过这个时长就重写一次，刷新上传时间 */
const BLOB_REFRESH_MS = 30 * 60_000;

/**
 * 按哈希读一个资源并核对：依次试对象存储与 plugin_blobs，返回第一份字节数与哈希都对得上的内容；
 * 没有任何副本时为 missing，有副本但都损坏时为 corrupt。
 */
async function loadVerified(env: Env, sha: string, tables = true): Promise<Uint8Array | 'missing' | 'corrupt'> {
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
  const blob = tables
    ? await env.DB.prepare('SELECT content, size FROM plugin_blobs WHERE sha256 = ?1').bind(sha).first<{ content: string; size: number }>()
    : null;
  if (blob) {
    const bytes = enc.encode(blob.content);
    if (await ok(bytes, blob.size)) return bytes;
  }
  return seen ? 'corrupt' : 'missing';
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
/** 换来源时作废的旧来源状态：事件（含死信，否则重试会把旧数据发给新来源）与密钥都是给旧来源的 */
const sourceChangeStmts = (env: Env, id: string): D1PreparedStatement[] => [
  env.DB.prepare('DELETE FROM plugin_outbox WHERE plugin_id = ?1').bind(id),
  env.DB.prepare('DELETE FROM plugin_secrets WHERE plugin_id = ?1').bind(id),
];
/** 清单声明的 Webhook 渠道字段：安装包与备份的来源配置都不得预设 */
export const webhookFieldKeys = (m: PluginManifest): Set<string> => new Set((m.contributes.webhooks ?? []).flatMap((w) => w.fields.map((f) => f.key)));
/**
 * 激活的主题属于这个插件、但新清单里已没有它时清掉；条件全在 SQL 里，与同批写入原子生效。
 */
const dropMissingThemeStmt = (env: Env, id: string, next: PluginManifest): D1PreparedStatement =>
  env.DB.prepare(
    `DELETE FROM kv WHERE key = '${THEME_KEY}' AND json_valid(value) AND json_extract(value, '$.pluginId') = ?1 AND json_extract(value, '$.themeId') NOT IN (SELECT value FROM json_each(?2))`,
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
  const value = JSON.parse(s, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
  // 与恢复备份同一套键名、深度与数值规则：存得进去的配置一定恢复得回来
  const issues: Issue[] = [];
  sanitizeValue(value, path, 1, issues);
  if (issues.length) throw issuesError('invalid_config', issues);
  return value;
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
  // 分多次写入也不能超过总数：备份恢复按同一个上限收
  if (out.length) out.push(guardStmt(env, 'quota', '(SELECT COUNT(*) FROM plugin_secrets WHERE plugin_id = ?1) > ?2', pluginId, SECRET_MAX));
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

/** 自托管的宿主常常比插件旧：要新版 Calends 的插件说清楚怎么办，不甩一串错误码 */
function manifestError(raw: unknown, issues: Issue[]) {
  if (needsNewerHost((raw as { api?: unknown } | null)?.api)) return Object.assign(bad(t('server.pluginNeedsNewer'), 'host_outdated', 409), { issues });
  const e = issuesError('invalid_manifest', issues);
  if (issues.every((i) => i.code.startsWith('unknown-')))
    e.message = t('server.pluginUnsupported', {
      detail: issues
        .map((i) => i.path)
        .join(', ')
        .slice(0, 300),
    });
  return e;
}

function validated(raw: unknown): PluginManifest & { risk: PluginRisk } {
  const r = validatePluginManifest(raw);
  if (!r.ok) throw manifestError(raw, r.issues);
  // 声明卡片或界面的可执行插件必须带入口脚本，否则装上什么也画不出来
  if (r.value.tier >= 2 && (r.value.contributes.cards?.length || r.value.contributes.surfaces?.length) && !r.value.main)
    throw issuesError('invalid_manifest', [{ path: 'main', code: 'main-required' }]);
  return r.value;
}

/** mcpReadable 的集合 ID */
const mcpCollections = (m: PluginManifest) => (m.contributes.collections ?? []).filter((c) => c.mcpReadable).map((c) => c.id);

/** AI 操作的指纹：操作 ID，以及「ID:改账动作」 */
const mcpTools = (m: PluginManifest) => (m.contributes.tools ?? []).flatMap((x) => [x.id, ...toolLedgerActions(x.steps).map((a) => `${x.id}:${a}`)]);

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
    // 新增的 AI 操作，或已有操作新用到的改账动作
    mcpTools: diff(mcpTools(prev.manifest), mcpTools(next)),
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
  const row = await env.DB.prepare(
    "SELECT collection FROM plugin_data WHERE plugin_id = ?1 AND kind = 'record' AND collection IN (SELECT value FROM json_each(?2)) LIMIT 1",
  )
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

/** 把当前版本写进同一行的单槽位回滚快照（与升级同一个 batch，先于升级执行） */
const snapshotStmt = (env: Env, id: string, now: string) =>
  env.DB.prepare(
    `UPDATE plugins SET previous = json_object('version', version, 'tier', tier, 'manifest', json(manifest), 'sourceType', source_type, 'sourceRef', source_ref,
       'sourceConfig', json(COALESCE(source_config, '{}')), 'grantedCaps', json(granted_caps), 'savedAt', ?2) WHERE id = ?1`,
  ).bind(id, now);

/**
 * 安装或升级插件包；安装包不得自带密钥，Webhook 渠道字段不接受包内预设；升级保留用户配置、密钥、kv、扩展数据与集合记录。
 * 升级要求版本号严格更高（本地包显式重装、同包修复除外）、来源归属不变（或显式 acceptSourceChange），
 * 并把旧版本元数据写进 plugins.previous，供一键回滚。第一次安装时插件表与这次写入在同一个事务里建好。
 */
export async function installBundle(
  env: Env,
  b: PluginBundle,
  source: InstallSource = { sourceType: 'local' },
  opts: InstallOptions = {},
): Promise<InstalledPlugin> {
  return retryIfSchemaAppeared(env, (rev) => installOnce(env, b, source, opts, rev === 0));
}

async function installOnce(env: Env, b: PluginBundle, source: InstallSource, opts: InstallOptions, first: boolean): Promise<InstalledPlugin> {
  const sourceType = asSourceType(source.sourceType);
  const sourceRef = sourceType === 'local' ? null : (source.sourceRef?.slice(0, 500) ?? null);
  if (!b || typeof b !== 'object') throw bad('invalid bundle', 'invalid_bundle');
  if (b.secrets !== undefined) throw bad('bundle may not supply secrets', 'secrets_not_allowed');
  const { risk: _risk, ...manifest } = validated(b.manifest);
  const items = await PluginAssetStore.check(env, manifest, b.assets);
  const { plugins } = first ? { plugins: [] } : await listPlugins(env);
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
    ...(first ? pluginSchemaStmts(env) : []),
    // 与读取之间有并发安装 / 升级：新装时行已出现、升级时插件有任何改动（含刚被停用），整批回滚
    prev ? pluginGuardStmt(env, prev) : guardStmt(env, 'cas', '(SELECT id FROM plugins WHERE id = ?1) IS NOT NULL', manifest.id),
    ...(prev && upgrade?.versionChanged ? [snapshotStmt(env, prev.id, now)] : []),
    ...(await PluginAssetStore.writeStmts(env, items, { repair })),
    env.DB.prepare(
      `INSERT INTO plugins (id, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error, etag)
       VALUES (?1, ?2, ?3, ?4, ?5, ?11, ?12, ?6, ?7, ?8, ?9, ?9, ?10, ?14)
       ON CONFLICT(id) DO UPDATE SET etag = excluded.etag, version = excluded.version, tier = excluded.tier, status = excluded.status, manifest = excluded.manifest,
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
      newEtag(),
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
    if (kind === 'cas' || kind === 'live') throw bad(t('server.writeConflict'), 'install_conflict', 409);
    if (kind === 'quota') throw bad(`at most ${MAX_PLUGINS} plugins`, 'too_many_plugins', 409);
    throw e;
  }
  return mustGet(env, manifest.id);
}

// ---------- 回滚（plugins.previous 单槽位） ----------

interface Revision {
  version: string;
  tier: number;
  manifest: PluginManifest;
  sourceType: string;
  sourceRef: string | null;
  sourceConfig: Record<string, unknown>;
  grantedCaps: PluginCapabilities;
  savedAt: string;
}

async function mustRevision(env: Env, id: string): Promise<Revision> {
  const row = await env.DB.prepare('SELECT previous FROM plugins WHERE id = ?1').bind(id).first<{ previous: string | null }>();
  if (!row?.previous) throw bad('no previous version to roll back to', 'no_rollback_available', 404);
  const rev = JSON.parse(row.previous) as Revision;
  if (!manifestValid(rev.manifest)) throw bad('the previous version is no longer supported', 'invalid_manifest', 409);
  return rev;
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
  const rows = await env.DB.prepare(
    "SELECT collection, MAX(schema_ver) AS v FROM plugin_data WHERE plugin_id = ?1 AND kind = 'record' GROUP BY collection ORDER BY collection",
  )
    .bind(id)
    .all<{ collection: string; v: number }>();
  const declared = new Map((rev.manifest.contributes.collections ?? []).map((c) => [c.id, c.schemaVer]));
  const schemaWarnings = rows.results
    .filter((x) => !declared.has(x.collection) || x.v > declared.get(x.collection)!)
    .map((x) => ({ collection: x.collection, maxSchemaVer: x.v, revSchemaVer: declared.get(x.collection) ?? null }));
  const from = sourceOriginKey(current.sourceType, current.sourceRef);
  const to = sourceOriginKey(asSourceType(rev.sourceType), rev.sourceRef);
  return {
    from: current.version,
    to: rev.version,
    risk: assessPluginRisk(rev.manifest),
    ...r,
    assetsComplete: await PluginAssetStore.complete(env, rev.manifest),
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
  if (!(await PluginAssetStore.complete(env, rev.manifest))) throw bad('assets of the previous version are missing', 'rollback_assets_missing', 409);
  const r = riskExpansion(current, rev.manifest);
  if (r.expanded && b.acceptRiskExpansion !== true)
    throw Object.assign(bad('previous version requests more permissions', 'risk_expansion_required', 409), { added: r.added });
  await checkIndexesImmutable(env, id, current.manifest, rev.manifest, 409);
  const sourceType = asSourceType(rev.sourceType);
  const sourceConfig = rev.sourceConfig;
  const sourceChanged = sourceOriginKey(current.sourceType, current.sourceRef) !== sourceOriginKey(sourceType, rev.sourceRef);
  const userConfig = sourceChanged ? withoutHostGrants(current.userConfig) : current.userConfig;
  const cfg = effectiveConfig({ manifest: rev.manifest, sourceConfig, userConfig });
  const status: PluginStatus = cfg.ok ? (current.status === 'disabled' ? 'disabled' : 'enabled') : 'disabled';
  const now = new Date().toISOString();
  try {
    await commit(env, [
      // 回滚槽位与插件行一起改，版本戳没变即槽位也没变
      pluginGuardStmt(env, current),
      env.DB.prepare(
        // 用户配置留在 SQL 里处理：并发改的配置不被读取时的快照覆盖，换来源时只去掉宿主授权
        `UPDATE plugins SET version = ?2, tier = ?3, manifest = ?4, source_type = ?5, source_ref = ?6, source_config = ?7, granted_caps = ?8,
           user_config = CASE WHEN ?9 = 1 THEN ${stripHostGrantsSql('user_config')} ELSE user_config END, status = ?10, last_error = ?11, updated_at = ?12,
           etag = ?13, previous = NULL WHERE id = ?1`,
      ).bind(
        id,
        rev.version,
        rev.tier,
        JSON.stringify(rev.manifest),
        sourceType,
        sourceType === 'local' ? null : rev.sourceRef,
        JSON.stringify(sourceConfig),
        JSON.stringify(rev.grantedCaps),
        sourceChanged ? 1 : 0,
        status,
        cfg.ok ? null : 'invalid_config',
        now,
        newEtag(),
      ),
      env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1').bind(id),
      dropMissingThemeStmt(env, id, rev.manifest),
      ...(sourceChanged ? sourceChangeStmts(env, id) : []),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'live') throw bad('plugin version changed', 'version_mismatch', 409);
    throw e;
  }
  return mustGet(env, id);
}

/** 启停。启用要求插件仍是读到（或页面上看到，expected）的那一份；停用总是生效 */
export async function setPluginEnabled(env: Env, id: string, enabled: boolean, expected?: string): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  const now = new Date().toISOString();
  const write = async (status: PluginStatus, lastError: string | null) => {
    try {
      await commit(env, [
        ...(enabled ? [pluginGuardStmt(env, p)] : []),
        env.DB.prepare('UPDATE plugins SET status = ?2, last_error = ?3, updated_at = ?4, etag = ?5 WHERE id = ?1').bind(id, status, lastError, now, newEtag()),
      ]);
    } catch (e) {
      throw guardFailure(e) === 'live' ? pluginChanged() : e;
    }
  };
  if (enabled) {
    if (expected !== undefined && expected !== p.etag) throw pluginChanged();
    if (!manifestValid(p.manifest)) throw bad('this version is no longer supported', 'invalid_manifest', 409);
    if (p.status === 'missing_assets' && !(await PluginAssetStore.complete(env, p.manifest))) throw bad('plugin assets are missing', 'missing_assets', 409);
    const cfg = effectiveConfig(p);
    if (!cfg.ok) {
      // 已经是这个状态就不重写：换了版本戳，用户接着保存正确配置会被当成旧页面
      if (p.status !== 'disabled' || p.lastError !== 'invalid_config') await write('disabled', 'invalid_config');
      throw issuesError('invalid_config', cfg.issues);
    }
  }
  await write(enabled ? 'enabled' : 'disabled', null);
  return mustGet(env, id);
}

/** 宿主授权的改动：true 打开，false 关掉，缺省不动 */
export type HostGrants = Partial<Record<(typeof HOST_CONFIG_KEYS)[number], boolean>>;

/**
 * 改用户配置与密钥；新配置不合格时插件停用并记下原因（fail-closed）。
 * config 整体替换插件自己的配置，其中的宿主开关一律丢弃；宿主开关只经 grants 逐项改，其余保持库里的现值。
 * expected 是用户在页面上看到的那一份的版本戳：对不上，或读取之后插件又有改动，都整批不写，由用户重试：
 * 密钥与授权不能交给另一份安装或另一个来源，刚关掉的授权也不能被旧请求写回来。also：同一事务里的附带语句。
 */
export async function setPluginConfig(
  env: Env,
  id: string,
  b: { config?: unknown; secrets?: unknown; grants?: HostGrants },
  o: { expected?: string; also?: D1PreparedStatement[] } = {},
): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  if (o.expected !== undefined && o.expected !== p.etag) throw pluginChanged();
  const userConfig: Record<string, unknown> =
    b.config === undefined ? { ...p.userConfig } : { ...withoutHostGrants(cleanConfig(b.config, 'config')), ...hostGrantsOf(p.userConfig) };
  for (const [k, on] of Object.entries(b.grants ?? {})) {
    if (on === true) userConfig[k] = true;
    else if (on === false) delete userConfig[k];
  }
  const cfg = effectiveConfig({ ...p, userConfig });
  const now = new Date().toISOString();
  const stmts = [
    pluginGuardStmt(env, p),
    cfg.ok
      ? env.DB.prepare(
          "UPDATE plugins SET user_config = ?2, updated_at = ?3, etag = ?4, last_error = CASE WHEN last_error = 'invalid_config' THEN NULL ELSE last_error END WHERE id = ?1",
        ).bind(id, JSON.stringify(userConfig), now, newEtag())
      : env.DB.prepare(
          "UPDATE plugins SET user_config = ?2, updated_at = ?3, etag = ?4, status = 'disabled', last_error = 'invalid_config' WHERE id = ?1",
        ).bind(id, JSON.stringify(userConfig), now, newEtag()),
    ...secretStmts(env, id, b.secrets),
    ...(o.also ?? []),
  ];
  try {
    await commit(env, stmts);
  } catch (e) {
    const kind = guardFailure(e);
    if (kind === 'live') throw pluginChanged();
    if (kind === 'quota') throw bad('too many secrets', 'invalid_secrets');
    throw e;
  }
  return mustGet(env, id);
}

/** 按 plugin_id 归属某个插件的表：卸载、恢复备份与孤儿清扫都按这一份清单 */
export const OWNED_TABLES = ['plugin_data', 'plugin_secrets', 'plugin_outbox', 'plugin_proposals', 'plugin_public_snapshots'] as const;

/** 卸载：插件自己的一切数据（含集合记录、用量与回滚槽位）一并删除；按哈希存的资源内容由定时清扫按引用回收 */
export async function uninstallPlugin(env: Env, id: string): Promise<void> {
  const p = await mustGet(env, id);
  await commit(env, [
    pluginGuardStmt(env, p),
    env.DB.prepare('DELETE FROM plugins WHERE id = ?1').bind(id),
    ...OWNED_TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE plugin_id = ?1`).bind(id)),
    env.DB.prepare(`DELETE FROM kv WHERE key = '${THEME_KEY}' AND (NOT json_valid(value) OR json_extract(value, '$.pluginId') = ?1)`).bind(id),
  ]).catch((e) => {
    throw guardFailure(e) === 'live' ? pluginChanged() : e;
  });
}

// ---------- 当前主题（存 kv 的 plugins:active_theme，绝不进核心设置） ----------

export interface ActiveTheme {
  pluginId: string;
  themeId: string;
}

export async function getActiveTheme(env: Env): Promise<ActiveTheme | undefined> {
  const row = await env.DB.prepare(`SELECT value FROM kv WHERE key = '${THEME_KEY}'`).first<{ value: string }>();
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
    await commit(env, [env.DB.prepare(`DELETE FROM kv WHERE key = '${THEME_KEY}'`)]);
    return undefined;
  }
  const p = await mustGet(env, v.pluginId);
  if (!p.manifest.contributes.themes?.some((x) => x.id === v.themeId)) throw bad('theme not found', 'not_found', 404);
  await commit(env, [
    pluginGuardStmt(env, p),
    env.DB.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES ('${THEME_KEY}', ?1, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(JSON.stringify({ pluginId: v.pluginId, themeId: v.themeId })),
  ]).catch((e) => {
    throw guardFailure(e) === 'live' ? pluginChanged() : e;
  });
  return { pluginId: v.pluginId, themeId: v.themeId };
}

// ---------- 插件 kv ----------

export async function listKv(env: Env, id: string): Promise<Record<string, unknown>> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not access kv', 'forbidden', 403);
  const rows = await env.DB.prepare("SELECT record_id AS key, data AS value FROM plugin_data WHERE plugin_id = ?1 AND kind = 'kv' ORDER BY record_id")
    .bind(id)
    .all<{ key: string; value: string }>();
  return Object.fromEntries(rows.results.map((r) => [r.key, JSON.parse(r.value)]));
}

const canWrite = (p: InstalledPlugin, scope: 'plugin:kv' | 'plugin:entity') =>
  p.status === 'enabled' && (p.grantedCaps.writes.includes(scope) || (scope === 'plugin:entity' && !!p.manifest.contributes.editorSections?.length));

/**
 * 写一个键：整个插件的 kv 合计不超过 1 MiB。先写后验：写入后的总量超限时守卫让整批回滚，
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
      pluginLiveGuardStmt(env, p),
      env.DB.prepare(
        `INSERT INTO plugin_data (plugin_id, kind, collection, record_id, data, size, created_at, updated_at) VALUES (?1, 'kv', '', ?2, ?3, ?4, datetime('now'), datetime('now'))
         ON CONFLICT(plugin_id, kind, collection, record_id) DO UPDATE SET data = excluded.data, size = excluded.size, updated_at = excluded.updated_at`,
      ).bind(id, key, text, size),
      guardStmt(env, 'quota', "(SELECT COALESCE(SUM(size), 0) FROM plugin_data WHERE plugin_id = ?1 AND kind = 'kv') > ?2", id, KV_PLUGIN_MAX_BYTES),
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
      pluginLiveGuardStmt(env, p),
      env.DB.prepare("DELETE FROM plugin_data WHERE plugin_id = ?1 AND kind = 'kv' AND collection = '' AND record_id = ?2").bind(id, key),
      bumpPluginDataRevStmt(env),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'live') throw pluginUnavailable();
    throw e;
  }
}

// ---------- 扩展数据（kind = 'entity'，行级乐观锁） ----------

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
  if ((await getPluginRev(env)) === 0) return {};
  const rows = await env.DB.prepare("SELECT plugin_id, version, data, updated_at FROM plugin_data WHERE kind = 'entity' AND collection = ?1 AND record_id = ?2")
    .bind(entityType, entityId)
    .all<{ plugin_id: string; version: number; data: string; updated_at: string }>();
  return Object.fromEntries(
    rows.results.map((r) => [r.plugin_id, { pluginId: r.plugin_id, version: r.version, data: JSON.parse(r.data), updatedAt: r.updated_at }]),
  );
}

/** 扩展数据的版本号对不上，或插件在提交前被卸载、停用、换掉：整批已回滚；调用方据此回 409 */
export const isEntityConflict = (e: unknown) => ['cas', 'live'].includes(guardFailure(e) ?? '');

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
  const text = JSON.stringify(data);
  return [
    guardStmt(
      env,
      'cas',
      "(SELECT version FROM plugin_data WHERE plugin_id = ?1 AND kind = 'entity' AND collection = ?2 AND record_id = ?3) IS NOT ?4",
      pluginId,
      entityType,
      entityId,
      expected,
    ),
    env.DB.prepare(
      `INSERT INTO plugin_data (plugin_id, kind, collection, record_id, data, size, created_at, updated_at) VALUES (?1, 'entity', ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(plugin_id, kind, collection, record_id) DO UPDATE SET version = plugin_data.version + 1, data = excluded.data, size = excluded.size, updated_at = excluded.updated_at`,
    ).bind(pluginId, entityType, entityId, text, bytesOf(text), new Date().toISOString()),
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
 * 只需带改过的分区：没带的（包括升级后不再声明、编辑页已经画不出来的旧分区）按库里的原样保留，不重新校验，免得旧数据挡住整次保存。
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
  const stored = await readEntities(env, entityType, entityId);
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
    // 版本对不上时整批会被行级守卫回滚，所以这里合并进去的一定是调用方看到的那一版
    const clean: Record<string, unknown> = { ...stored[pluginId]?.data };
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
    stmts.push(pluginLiveGuardStmt(env, p), ...entityCasStmts(env, pluginId, entityType, entityId, version, clean));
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
      if (isEntityConflict(e)) throw bad(t('server.writeConflict'), 'write_conflict', 409);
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
  UNION SELECT j.value FROM plugins p, json_each(p.previous, '$.manifest.assets') j`;

/**
 * 定时维护：删订阅后残留的扩展数据（覆盖 REST、MCP、助手、同步、整本替换与恢复所有删除路径）、过期提案、
 * 清单不再声明的公开快照、已卸载插件残留的数据、过期的软删除记录，
 * 以及对象存储与 plugin_blobs 里无人引用（当前版本与回滚版本都不引用）的插件内容。
 */
export async function sweepPluginOrphans(env: Env, now = Date.now()): Promise<number> {
  if ((await getPluginRev(env)) === 0) return 0;
  const grace = new Date(now - 3_600_000).toISOString();
  const tombstone = new Date(now - RECORD_TOMBSTONE_MS).toISOString();
  const res = await env.DB.batch([
    env.DB.prepare("DELETE FROM plugin_data WHERE kind = 'entity' AND collection = 'subscription' AND record_id NOT IN (SELECT id FROM subscriptions)"),
    // 过期提案多留一小时：按小时计的提案限流要数到它们
    env.DB.prepare('DELETE FROM plugin_proposals WHERE expires_at < ?1').bind(grace),
    ...OWNED_TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE plugin_id NOT IN (SELECT id FROM plugins)`)),
  ]);
  let removed = res.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0);
  // 过期软删除：先按插件扣回用量，再删行，同一个事务
  const expired = await env.DB.batch([
    env.DB.prepare(
      `UPDATE plugins SET
         record_rows = MAX(0, record_rows - (SELECT COUNT(*) FROM plugin_data r WHERE r.plugin_id = plugins.id AND r.deleted_at < ?1)),
         record_bytes = MAX(0, record_bytes - (SELECT COALESCE(SUM(size), 0) FROM plugin_data r WHERE r.plugin_id = plugins.id AND r.deleted_at < ?1))
       WHERE id IN (SELECT plugin_id FROM plugin_data WHERE deleted_at < ?1)`,
    ).bind(tombstone),
    env.DB.prepare('DELETE FROM plugin_data WHERE deleted_at < ?1').bind(tombstone),
  ]);
  const purged = Number(expired[1].meta?.changes ?? 0);
  if (purged) await bumpPluginDataRevStmt(env).run();
  removed += purged;
  const { plugins } = await listPlugins(env);
  // 清单里已不声明的公开卡片：逐个插件核对
  for (const p of plugins) {
    const cards = (p.manifest.contributes.cards ?? []).filter((c) => c.slot === 'public.widget').map((c) => c.id);
    const r = await env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1 AND card_id NOT IN (SELECT value FROM json_each(?2))')
      .bind(p.id, JSON.stringify(cards))
      .run();
    removed += Number(r.meta?.changes ?? 0);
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

/** 定时维护的零插件短路：插件表还没建时为 true，这时孤儿清扫、事件投递与更新检查都不跑（零写库、零对象存储列举） */
export const pluginsDormant = async (env: Env): Promise<boolean> => (await getPluginRev(env)) === 0;

/**
 * 接口返回给浏览器的插件视图：不含密钥明文。config 不含宿主开关（插件运行时拿到的就是这份），
 * 宿主开关另以布尔字段给设置页；revoked 由调用方按已知吊销名单传入，界面据此拒绝渲染与运行。
 */
export async function pluginView(env: Env, p: InstalledPlugin, revoked: ReadonlySet<string> = new Set()) {
  const cfg = effectiveConfig(p);
  const rollback = await env.DB.prepare("SELECT json_extract(previous, '$.version') AS version FROM plugins WHERE id = ?1")
    .bind(p.id)
    .first<{ version: string | null }>();
  return {
    id: p.id,
    etag: p.etag,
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
    mcpToolsEnabled: p.userConfig.mcpToolsEnabled === true,
    ...(revoked.has(p.id) ? { revoked: true as const } : {}),
    secrets: await listSecretKeys(env, p.id),
    installedAt: p.installedAt,
    updatedAt: p.updatedAt,
    ...(p.lastError ? { lastError: p.lastError } : {}),
    // 回滚槽位只给版本号，清单与来源不下发
    hasRollback: !!rollback?.version,
    ...(rollback?.version ? { rollbackVersion: rollback.version } : {}),
  };
}
