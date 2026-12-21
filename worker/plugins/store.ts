// 插件存储：注册表、随包资源、安装与升级、配置与只写密钥、插件自己的 kv、挂在核心记录上的扩展数据与孤儿清扫。
// 全部数据在 0015_plugins.sql 的独立表里，不碰核心表、不推进账本 kv.rev；插件改动推进 plugin_meta.plugin_rev。
// 核心存储层（worker/store.ts）不导入这里：需要与账本同事务提交的语句，由调用方作为 extraStmts 传给它。
import {
  assessPluginRisk,
  normalizeAssetPath,
  validateJsonSchema,
  validatePluginManifest,
  type Issue,
  type PluginCapabilities,
  type PluginManifest,
  type PluginRisk,
  type RiskReason,
} from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';

export type PluginStatus = 'enabled' | 'disabled' | 'missing_assets' | 'error';
/** 来源：official 只由服务端在官方目录安装时写入；registry 是验签目录；其余都是 local */
export type PluginSourceType = 'official' | 'registry' | 'local';
export const PLUGIN_SOURCE_TYPES: readonly PluginSourceType[] = ['official', 'registry', 'local'];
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
export const D1_ASSET_MAX_BYTES = 64 * 1024;
export const D1_PLUGIN_MAX_BYTES = 256 * 1024;
export const R2_PLUGIN_MAX_BYTES = 1024 * 1024;
export const KV_PLUGIN_MAX_BYTES = 1024 * 1024;
export const KV_VALUE_MAX_BYTES = 64 * 1024;
export const ENTITY_MAX_BYTES = 32 * 1024;
const SECRET_MAX = 16;
const SECRET_VALUE_MAX = 4096;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SECRET_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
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

/** 推进 plugin_rev 的语句：放进插件写入的同一个 batch，浏览器与自动备份据此知道插件数据变了 */
export const bumpPluginRevStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare("UPDATE plugin_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = datetime('now') WHERE key = 'plugin_rev'");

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

function fromRow(r: PluginRow): InstalledPlugin {
  return {
    id: r.id,
    version: r.version,
    tier: (r.tier === 2 || r.tier === 3 ? r.tier : 1) as 1 | 2 | 3,
    status: (['enabled', 'disabled', 'missing_assets', 'error'].includes(r.status) ? r.status : 'error') as PluginStatus,
    manifest: JSON.parse(r.manifest) as PluginManifest,
    sourceType: asSourceType(r.source_type),
    ...(r.source_ref ? { sourceRef: r.source_ref } : {}),
    sourceConfig: parseObj(r.source_config),
    userConfig: parseObj(r.user_config),
    grantedCaps: JSON.parse(r.granted_caps) as PluginCapabilities,
    installedAt: r.installed_at,
    updatedAt: r.updated_at,
    ...(r.last_error ? { lastError: r.last_error } : {}),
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
 * 插件资源仓库：有对象存储（Cloudflare R2 / Docker 数据目录）时内容按哈希存在 plugins/blobs/<sha256>，每个插件合计不超过 1 MiB；
 * 没有时存进 D1 的 plugin_assets（单个文件 64 KiB、每个插件 256 KiB，纯文本）。写入与读取都核对 SHA-256，对不上就拒绝。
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
    let total = 0;
    for (const [p, content] of Object.entries(given)) {
      const norm = normalizeAssetPath(p);
      if (!norm) throw bad(`invalid asset path: ${p}`, 'invalid_asset_path');
      if (typeof content !== 'string') throw bad(`asset must be UTF-8 text: ${p}`, 'invalid_asset');
      if (!Object.hasOwn(declared, p)) throw bad(`asset not declared in manifest: ${p}`, 'undeclared_asset');
      const size = bytesOf(content);
      if (!r2 && size > D1_ASSET_MAX_BYTES) throw bad(`asset too large: ${p}`, 'asset_too_large', 413);
      total += size;
      const sha256 = await sha256Hex(content);
      if (sha256 !== declared[p]) throw bad(`asset hash mismatch: ${p}`, 'asset_hash_mismatch');
      out.push({ path: p, contentType: norm.contentType, sha256, size, content });
    }
    if (total > (r2 ? R2_PLUGIN_MAX_BYTES : D1_PLUGIN_MAX_BYTES)) throw bad('plugin assets too large', 'plugin_too_large', 413);
    for (const p of Object.keys(declared)) if (!Object.hasOwn(given, p)) throw bad(`asset missing from bundle: ${p}`, 'missing_asset');
    return out;
  },

  /** 写入资源：对象存储先写内容（按哈希去重），D1 兜底返回同一事务里要执行的语句 */
  async writeStmts(env: Env, pluginId: string, items: CheckedAsset[]): Promise<D1PreparedStatement[]> {
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id = ?1').bind(pluginId)];
    if (env.FILES) {
      for (const a of items) {
        if (!(await env.FILES.head(blobKey(a.sha256))))
          await env.FILES.put(blobKey(a.sha256), enc.encode(a.content), { httpMetadata: { contentType: a.contentType } });
      }
      return stmts;
    }
    for (const a of items)
      stmts.push(
        env.DB.prepare('INSERT INTO plugin_assets (plugin_id, path, content_type, sha256, size, content, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)').bind(
          pluginId,
          a.path,
          a.contentType,
          a.sha256,
          a.size,
          a.content,
          now,
        ),
      );
    return stmts;
  },

  /** 读取一个资源：只认清单里声明过的路径，内容哈希不符时 fail-closed */
  async read(env: Env, plugin: InstalledPlugin, rawPath: string): Promise<{ content: Uint8Array; contentType: string; sha256: string } | undefined> {
    const norm = normalizeAssetPath(rawPath);
    const want = norm && plugin.manifest.assets?.[norm.path];
    if (!norm || !want) return undefined;
    let content: Uint8Array | undefined;
    if (env.FILES) {
      const obj = await env.FILES.get(blobKey(want));
      if (obj) content = new Uint8Array(await obj.arrayBuffer());
    }
    if (!content) {
      const row = await env.DB.prepare('SELECT content, sha256 FROM plugin_assets WHERE plugin_id = ?1 AND path = ?2')
        .bind(plugin.id, norm.path)
        .first<{ content: string; sha256: string }>();
      if (row) content = enc.encode(row.content);
    }
    if (!content) return undefined;
    if ((await sha256Hex(content)) !== want) throw bad('asset integrity check failed', 'asset_integrity', 502);
    return { content, contentType: norm.contentType, sha256: want };
  },

  /** 清单声明的资源是否都在：恢复备份后据此把缺资源的插件标成 missing_assets */
  async complete(env: Env, pluginId: string, manifest: PluginManifest): Promise<boolean> {
    const declared = Object.entries(manifest.assets ?? {});
    if (!declared.length) return true;
    const rows = new Map(
      (await env.DB.prepare('SELECT path, sha256 FROM plugin_assets WHERE plugin_id = ?1').bind(pluginId).all<{ path: string; sha256: string }>()).results.map(
        (r) => [r.path, r.sha256],
      ),
    );
    for (const [p, sha] of declared) {
      if (rows.get(p) === sha) continue;
      if (env.FILES && (await env.FILES.head(blobKey(sha)))) continue;
      return false;
    }
    return true;
  },
};

// ---------- 配置与密钥 ----------

/**
 * 宿主自己的开关（如 Tier 3 事件投递 outboxEnabled）：只存在用户配置里，安装包不能预设，也不参与插件 Schema 校验。
 */
export const HOST_CONFIG_KEYS: readonly string[] = ['outboxEnabled'];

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
    else if (typeof v !== 'string' || v.length > SECRET_VALUE_MAX || /[\r\n\0]/.test(v)) throw bad(`invalid secret value: ${k}`, 'invalid_secrets');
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

export interface PluginPreview {
  manifest: PluginManifest;
  risk: PluginRisk;
  upgrade?: { from: string; expanded: boolean; added: { data: string[]; writes: string[]; contexts: string[]; egress: string[]; reasons: RiskReason[] } };
}

function validated(raw: unknown): PluginManifest & { risk: PluginRisk } {
  const r = validatePluginManifest(raw);
  if (!r.ok) throw issuesError('invalid_manifest', r.issues);
  // 声明卡片的可执行插件必须带入口脚本，否则装上也算不出任何卡片
  if (r.value.tier >= 2 && r.value.contributes.cards?.length && !r.value.main) throw issuesError('invalid_manifest', [{ path: 'main', code: 'main-required' }]);
  return r.value;
}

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
  };
  const expanded = Object.values(added).some((x) => x.length > 0) || (next.tier > prev.manifest.tier && next.tier >= 2);
  return { expanded, added };
}

export async function previewBundle(env: Env, b: PluginBundle): Promise<PluginPreview> {
  if (!b || typeof b !== 'object') throw bad('invalid bundle', 'invalid_bundle');
  if (b.secrets !== undefined) throw bad('bundle may not supply secrets', 'secrets_not_allowed');
  const { risk, ...manifest } = validated(b.manifest);
  await PluginAssetStore.check(env, manifest, b.assets);
  const prev = await getPlugin(env, manifest.id);
  return { manifest, risk, ...(prev ? { upgrade: { from: prev.version, ...riskExpansion(prev, manifest) } } : {}) };
}

/** 安装来源：由服务端路由决定，绝不取自请求体 */
export interface InstallSource {
  sourceType: PluginSourceType;
  sourceRef?: string;
}

/**
 * 安装或升级插件包；安装包不得自带密钥，Webhook 渠道字段不接受包内预设；升级保留用户配置、密钥、kv 与扩展数据。
 * 来源随每次安装覆盖：官方插件被本地包覆盖升级后就不再算官方
 */
export async function installBundle(env: Env, b: PluginBundle, source: InstallSource = { sourceType: 'local' }): Promise<InstalledPlugin> {
  const sourceType = asSourceType(source.sourceType);
  const sourceRef = sourceType === 'local' ? null : (source.sourceRef?.slice(0, 500) ?? null);
  if (!b || typeof b !== 'object') throw bad('invalid bundle', 'invalid_bundle');
  if (b.secrets !== undefined) throw bad('bundle may not supply secrets', 'secrets_not_allowed');
  const { risk: _risk, ...manifest } = validated(b.manifest);
  const items = await PluginAssetStore.check(env, manifest, b.assets);
  const { plugins } = await listPlugins(env);
  const prev = plugins.find((p) => p.id === manifest.id);
  if (!prev && plugins.length >= MAX_PLUGINS) throw bad(`at most ${MAX_PLUGINS} plugins`, 'too_many_plugins', 409);
  if (prev) {
    const r = riskExpansion(prev, manifest);
    if (r.expanded && b.acceptRiskExpansion !== true) throw Object.assign(bad('plugin requests more permissions', 'risk_expansion', 409), { added: r.added });
  }
  const sourceConfig = cleanConfig(b.config, 'config');
  // 禁止安装包预设任何 Webhook 字段（尤其是目标地址），防止低风险伪装并静默外传提醒
  const webhookFieldKeys = new Set((manifest.contributes.webhooks ?? []).flatMap((w) => w.fields.map((f) => f.key)));
  for (const k of Object.keys(sourceConfig)) {
    if (webhookFieldKeys.has(k)) throw bad(`bundle may not preset webhook field "${k}"`, 'webhook_preset_forbidden');
    if (HOST_CONFIG_KEYS.includes(k)) throw bad(`bundle may not preset host setting "${k}"`, 'host_preset_forbidden');
  }
  const userConfig = prev?.userConfig ?? {};
  const cfg = effectiveConfig({ manifest, sourceConfig, userConfig });
  // 配置不合格：照样装上但停用并记下原因，用户改好配置再启用
  const status: PluginStatus = cfg.ok ? (prev && prev.status === 'disabled' ? 'disabled' : 'enabled') : 'disabled';
  const lastError = cfg.ok ? null : 'invalid_config';
  const now = new Date().toISOString();
  const stmts = [
    ...(await PluginAssetStore.writeStmts(env, manifest.id, items)),
    env.DB.prepare(
      `INSERT INTO plugins (id, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?11, ?12, ?6, ?7, ?8, ?9, ?9, ?10)
       ON CONFLICT(id) DO UPDATE SET version = excluded.version, tier = excluded.tier, status = excluded.status, manifest = excluded.manifest,
         source_type = excluded.source_type, source_ref = excluded.source_ref,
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
    ),
    // 清单变了：旧的公开快照绑定的是旧清单哈希，一并作废
    env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1').bind(manifest.id),
  ];
  await commit(env, stmts);
  return mustGet(env, manifest.id);
}

export async function setPluginEnabled(env: Env, id: string, enabled: boolean): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  if (enabled) {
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

/** 改用户配置与密钥；新配置不合格时插件停用并记下原因（fail-closed） */
export async function setPluginConfig(env: Env, id: string, b: { config?: unknown; secrets?: unknown }): Promise<InstalledPlugin> {
  const p = await mustGet(env, id);
  const userConfig = b.config === undefined ? p.userConfig : cleanConfig(b.config, 'config');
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

/** 卸载：插件自己的一切数据一并删除；对象存储里的内容由定时清扫按引用回收 */
export async function uninstallPlugin(env: Env, id: string): Promise<void> {
  await mustGet(env, id);
  const theme = await getActiveTheme(env);
  await commit(env, [
    ...['plugins WHERE id', 'plugin_assets WHERE plugin_id', 'plugin_entity WHERE plugin_id', 'plugin_kv WHERE plugin_id', 'plugin_secrets WHERE plugin_id']
      .concat(['plugin_outbox WHERE plugin_id', 'plugin_proposals WHERE plugin_id', 'plugin_public_snapshots WHERE plugin_id'])
      .map((w) => env.DB.prepare(`DELETE FROM ${w} = ?1`).bind(id)),
    ...(theme?.pluginId === id ? [env.DB.prepare("DELETE FROM plugin_meta WHERE key = 'active_theme'")] : []),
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

/** 写一个键：整个插件的 kv 合计不超过 1 MiB，超限时整条语句不生效（同一条 SQL 里比较，不会先查后写被并发绕过） */
export async function putKvValue(env: Env, id: string, key: string, value: unknown): Promise<void> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not write kv', 'forbidden', 403);
  if (!KEY_RE.test(key)) throw bad('invalid key', 'invalid_key');
  const text = JSON.stringify(value ?? null);
  const size = bytesOf(text);
  if (size > KV_VALUE_MAX_BYTES) throw bad('value too large', 'too_large', 413);
  const res = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO plugin_kv (plugin_id, key, value, size, updated_at)
       SELECT ?1, ?2, ?3, ?4, datetime('now') WHERE (SELECT COALESCE(SUM(size), 0) FROM plugin_kv WHERE plugin_id = ?1 AND key != ?2) + ?4 <= ?5
       ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, size = excluded.size, updated_at = excluded.updated_at`,
    ).bind(id, key, text, size, KV_PLUGIN_MAX_BYTES),
    bumpPluginRevStmt(env),
  ]);
  registry.delete(env.DB);
  if (!res[0].meta?.changes) throw bad('plugin storage quota exceeded', 'quota_exceeded', 413);
}

export async function deleteKvValue(env: Env, id: string, key: string): Promise<void> {
  const p = await mustGet(env, id);
  if (!canWrite(p, 'plugin:kv')) throw bad('plugin may not write kv', 'forbidden', 403);
  await commit(env, [env.DB.prepare('DELETE FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2').bind(id, key)]);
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
 * 编辑页插件分区的数据：逐个插件按它声明的 editorSections Schema 校验并重建，全部通过才返回写入语句（含 plugin_rev 推进）。
 * 未启用、没声明分区或带了未声明分区的插件一律拒绝；任何一处不合格都返回字段错误，不写入任何东西。
 */
export async function prepareEntityWrites(
  env: Env,
  entityType: string,
  entityId: string,
  raw: unknown,
): Promise<{ ok: true; stmts: D1PreparedStatement[] } | { ok: false; fieldErrors: EntityFieldError[] }> {
  checkEntityTarget(entityType, entityId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, fieldErrors: [{ pluginId: '', path: '$', code: 'not-object' }] };
  const { plugins } = await listPlugins(env);
  const errors: EntityFieldError[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const [pluginId, entry] of Object.entries(raw as EntityInput)) {
    const p = plugins.find((x) => x.id === pluginId);
    const sections = p?.manifest.contributes.editorSections ?? [];
    if (!p || !canWrite(p, 'plugin:entity') || !sections.length) {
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
  return { ok: true, stmts: stmts.length ? [...stmts, bumpPluginRevStmt(env)] : [] };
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
    registry.delete(env.DB);
  }
  return readEntities(env, entityType, entityId);
}

// ---------- 孤儿清扫 ----------

/**
 * 定时维护：删订阅后残留的扩展数据（覆盖 REST、MCP、助手、同步、整本替换与恢复所有删除路径）、过期提案、
 * 插件已卸载或清单不再声明的资源与公开快照，以及对象存储里无人引用的插件内容。
 */
export async function sweepPluginOrphans(env: Env, now = Date.now()): Promise<number> {
  const res = await env.DB.batch([
    env.DB.prepare("DELETE FROM plugin_entity WHERE entity_type = 'subscription' AND entity_id NOT IN (SELECT id FROM subscriptions)"),
    env.DB.prepare('DELETE FROM plugin_entity WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    // 过期提案多留一小时：按小时计的提案限流要数到它们
    env.DB.prepare('DELETE FROM plugin_proposals WHERE expires_at < ?1').bind(new Date(now - 3_600_000).toISOString()),
    env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
    env.DB.prepare('DELETE FROM plugin_public_snapshots WHERE plugin_id NOT IN (SELECT id FROM plugins)'),
  ]);
  let removed = res.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0);
  const { plugins } = await listPlugins(env);
  // 清单里已不声明的资源路径、卡片：逐个插件核对
  for (const p of plugins) {
    const paths = Object.keys(p.manifest.assets ?? {});
    const cards = (p.manifest.contributes.cards ?? []).filter((c) => c.slot === 'public.widget').map((c) => c.id);
    const r = await env.DB.batch([
      env.DB.prepare(`DELETE FROM plugin_assets WHERE plugin_id = ?1 AND path NOT IN (SELECT value FROM json_each(?2))`).bind(p.id, JSON.stringify(paths)),
      env.DB.prepare(`DELETE FROM plugin_public_snapshots WHERE plugin_id = ?1 AND card_id NOT IN (SELECT value FROM json_each(?2))`).bind(
        p.id,
        JSON.stringify(cards),
      ),
    ]);
    removed += r.reduce((n, x) => n + Number(x.meta?.changes ?? 0), 0);
  }
  if (removed) await bumpPluginRevStmt(env).run();
  registry.delete(env.DB);
  if (env.FILES) {
    const used = new Set(plugins.flatMap((p) => Object.values(p.manifest.assets ?? {})));
    const prefix = 'plugins/blobs/';
    let cursor: string | undefined;
    do {
      const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
      // 一小时宽限：正在安装的包先写内容、后提交清单
      const stale = page.objects.filter((o) => !used.has(o.key.slice(prefix.length)) && now - o.uploaded.getTime() > 3_600_000).map((o) => o.key);
      if (stale.length) await env.FILES.delete(stale);
      removed += stale.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return removed;
}

/** 接口返回给浏览器的插件视图：不含密钥明文 */
export async function pluginView(env: Env, p: InstalledPlugin) {
  const cfg = effectiveConfig(p);
  return {
    id: p.id,
    version: p.version,
    tier: p.tier,
    status: p.status,
    manifest: p.manifest,
    sourceType: p.sourceType,
    ...(p.sourceRef ? { sourceRef: p.sourceRef } : {}),
    risk: assessPluginRisk(p.manifest),
    config: { ...p.sourceConfig, ...p.userConfig },
    configValid: cfg.ok,
    secrets: await listSecretKeys(env, p.id),
    installedAt: p.installedAt,
    updatedAt: p.updatedAt,
    ...(p.lastError ? { lastError: p.lastError } : {}),
  };
}
