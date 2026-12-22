// 精选插件目录（Registry）：目录文件是 {"payload": {...}, "signature": "<base64>"}，签名是对 payload 规范 JSON（键按字典序）
// 的 Ed25519 签名。宿主只信任用户亲手填写（或部署环境配置）的公钥，签名缺失、格式不对、验签失败都 fail-closed。
// 目录与插件包的下载都经插件严格档出站；每个条目的清单按宿主规则重新校验，风险由宿主重新评估，目录里写的任何风险标记都不采信。
import { PLUGIN_ID_RE, SHA256_RE, assessPluginRisk, validatePluginManifest, type PluginManifest, type PluginRisk } from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { egressPlugin } from '../egress.ts';
import { HttpError } from '../http.ts';
import { isPublicHttpsUrl } from '../url-guard.ts';
import { metaKey } from './schema.ts';
import { canonicalJson, sha256Hex } from './store.ts';

export const REGISTRY_MAX_BYTES = 1024 * 1024;
export const REGISTRY_MAX_ENTRIES = 200;
/** 整包下载上限 3 MiB：资源合计最多 2 MiB（R2_PLUGIN_MAX_BYTES），留出清单与 JSON 转义的余量 */
const BUNDLE_MAX_BYTES = 3 * 1024 * 1024;

const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function fromB64(s: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return undefined;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

/** 公钥：64 位十六进制的 32 字节原始公钥，或 base64 的 32 字节原始公钥 / 44 字节 SPKI */
async function importKey(raw: string): Promise<CryptoKey | undefined> {
  const s = raw.trim();
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (/^[0-9a-fA-F]{64}$/.test(s)) bytes = new Uint8Array(s.match(/../g)!.map((h) => parseInt(h, 16)));
  else bytes = fromB64(s);
  if (!bytes || (bytes.length !== 32 && bytes.length !== 44)) return undefined;
  try {
    return await crypto.subtle.importKey(bytes.length === 32 ? 'raw' : 'spki', bytes, { name: 'Ed25519' }, false, ['verify']);
  } catch {
    return undefined;
  }
}

/** 验签：签名为 64 字节 Ed25519（base64），消息是 payload 的规范 JSON；任何异常都返回 false */
export async function verifyRegistryPayload(payload: unknown, signatureBase64: unknown, publicKey: string): Promise<boolean> {
  if (!isObj(payload) || typeof signatureBase64 !== 'string') return false;
  const sig = fromB64(signatureBase64);
  const key = await importKey(publicKey);
  if (!sig || sig.length !== 64 || !key) return false;
  try {
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, new TextEncoder().encode(canonicalJson(payload)));
  } catch {
    return false;
  }
}

export interface RegistryEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  tier: 1 | 2 | 3;
  bundleUrl: string;
  bundleSha256: string;
  manifest: PluginManifest;
  /** 宿主按清单重新评估的风险 */
  risk: PluginRisk;
}

export interface Registry {
  name: string;
  url: string;
  entries: RegistryEntry[];
  /** 当前宿主不认识（清单用了更新的契约字段）、格式不对或 ID 重复而跳过的条目数 */
  skippedCount: number;
  /** 单调递增的目录序号：缓存里的更高时拒收更低的（防回滚到旧目录） */
  serial?: number;
  /** 目录过期时间（ISO）：过了仍可用，但标 expired，界面据此提示 */
  expiresAt?: string;
  expired?: boolean;
  /** 吊销名单：这些插件 ID 不再提供安装，已装的标出来 */
  revokedIds: string[];
}

export const REGISTRY_MAX_REVOKED = 500;

function hasUnsafeNameChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x061c ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0xfeff
    )
      return true;
  }
  return false;
}

/** 吊销名单：只认合法插件 ID，去重，最多 500 个 */
export function parseRevokedIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && PLUGIN_ID_RE.test(x)))].slice(0, REGISTRY_MAX_REVOKED);
}

/**
 * 校验目录内容：条目清单按宿主规则重建。单个条目不合格（用了宿主还不认识的新契约字段、地址或哈希不对、ID 重复）只跳过这一条并计数，
 * 不拖垮整份目录；整体结构不对才整份拒收。吊销名单里的插件不提供安装。
 */
export function parseRegistryPayload(payload: unknown, url: string, now = Date.now()): Registry {
  if (!isObj(payload) || !Array.isArray(payload.plugins) || payload.plugins.length > REGISTRY_MAX_ENTRIES) throw bad('malformed registry', 'registry_invalid');
  const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
  const name = rawName && rawName.length <= 60 && !hasUnsafeNameChar(rawName) ? rawName : '';
  if (payload.serial !== undefined && !(Number.isSafeInteger(payload.serial) && (payload.serial as number) > 0))
    throw bad('malformed registry', 'registry_invalid');
  const serial = payload.serial as number | undefined;
  let expiresAt: string | undefined;
  if (payload.expiresAt !== undefined) {
    if (typeof payload.expiresAt !== 'string' || payload.expiresAt.length > 40 || !Number.isFinite(Date.parse(payload.expiresAt)))
      throw bad('malformed registry', 'registry_invalid');
    expiresAt = new Date(Date.parse(payload.expiresAt)).toISOString();
  }
  const revokedIds = parseRevokedIds(payload.revokedIds);
  const revoked = new Set(revokedIds);
  const seen = new Set<string>();
  const entries: RegistryEntry[] = [];
  let skippedCount = 0;
  for (const x of payload.plugins) {
    if (
      !isObj(x) ||
      typeof x.bundleUrl !== 'string' ||
      !isPublicHttpsUrl(x.bundleUrl) ||
      typeof x.bundleSha256 !== 'string' ||
      !SHA256_RE.test(x.bundleSha256)
    ) {
      skippedCount++;
      continue;
    }
    const m = validatePluginManifest(x.manifest);
    if (!m.ok || seen.has(m.value.id)) {
      skippedCount++;
      continue;
    }
    seen.add(m.value.id);
    if (revoked.has(m.value.id)) continue;
    const { risk: _r, ...manifest } = m.value;
    entries.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.author ? { author: manifest.author } : {}),
      tier: manifest.tier,
      bundleUrl: x.bundleUrl,
      bundleSha256: x.bundleSha256,
      manifest,
      risk: assessPluginRisk(manifest),
    });
  }
  return {
    name,
    url,
    entries,
    skippedCount,
    ...(serial !== undefined ? { serial } : {}),
    ...(expiresAt ? { expiresAt, expired: Date.parse(expiresAt) < now } : {}),
    revokedIds,
  };
}

/** 本次请求用的目录与公钥：请求里给了就用请求里的（两项都要有），否则用部署配置的官方默认 */
export function registrySource(env: Env, body: Record<string, unknown>): { url: string; keys: string[] } {
  // 官方签名目录：地址与公钥只取服务端配置，浏览器只说「官方」，不能借这个开关夹带别的地址或公钥
  if (body.official === true) {
    const url = env.PLUGIN_OFFICIAL_REGISTRY_URL;
    const key = env.PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY;
    if (!url || !key) throw bad('official registry is not configured', 'registry_untrusted');
    if (!isPublicHttpsUrl(url)) throw bad('registry address must be a public https URL', 'invalid_request');
    return { url, keys: [key] };
  }
  const url = typeof body.registryUrl === 'string' ? body.registryUrl : env.PLUGIN_REGISTRY_URL;
  const keys = Array.isArray(body.publicKeys)
    ? body.publicKeys.filter((k): k is string => typeof k === 'string').slice(0, 4)
    : typeof body.publicKey === 'string'
      ? [body.publicKey]
      : typeof body.registryUrl === 'string'
        ? []
        : env.PLUGIN_REGISTRY_PUBLIC_KEY
          ? [env.PLUGIN_REGISTRY_PUBLIC_KEY]
          : [];
  if (!url || !isPublicHttpsUrl(url)) throw bad('registry address must be a public https URL', 'invalid_request');
  if (!keys.length) throw bad('a trusted public key is required', 'registry_untrusted');
  return { url, keys };
}

/** 拉取并验签精选目录 */
export async function fetchCuratedRegistry(env: Env, registryUrl: string, trustedPublicKeys: readonly string[]): Promise<Registry> {
  void env;
  if (!isPublicHttpsUrl(registryUrl)) throw bad('registry address must be a public https URL', 'invalid_request');
  if (!trustedPublicKeys.length) throw bad('a trusted public key is required', 'registry_untrusted');
  const host = new URL(registryUrl).hostname.toLowerCase();
  const res = await egressPlugin(registryUrl, { allowedHosts: [host], maxBytes: REGISTRY_MAX_BYTES, headers: { accept: 'application/json' } });
  if (!res.ok) throw bad(`registry returned HTTP ${res.status}`, 'registry_failed', 502);
  let doc: unknown;
  try {
    doc = res.json();
  } catch {
    throw bad('malformed registry', 'registry_invalid');
  }
  if (!isObj(doc)) throw bad('malformed registry', 'registry_invalid');
  let ok = false;
  for (const k of trustedPublicKeys) if (await verifyRegistryPayload(doc.payload, doc.signature, k)) ok = true;
  if (!ok) throw bad('registry signature is invalid', 'registry_signature', 422);
  return parseRegistryPayload(doc.payload, registryUrl);
}

/** 下载目录里某个插件的安装包并核对哈希；返回的安装包仍要走 /preview 与 /install 的全部校验 */
export async function fetchRegistryBundle(
  env: Env,
  registryUrl: string,
  keys: readonly string[],
  pluginId: unknown,
): Promise<{ bundle: unknown; entry: RegistryEntry }> {
  const reg = await fetchCuratedRegistry(env, registryUrl, keys);
  const entry = reg.entries.find((e) => e.id === pluginId);
  if (!entry) throw bad('plugin not found in registry', 'not_found', 404);
  return { bundle: await downloadEntryBundle(entry), entry };
}

/** 按签过名的目录条目下载安装包：核对整包 SHA-256，且包里的清单必须与条目一致 */
async function downloadEntryBundle(entry: RegistryEntry): Promise<unknown> {
  const host = new URL(entry.bundleUrl).hostname.toLowerCase();
  const res = await egressPlugin(entry.bundleUrl, { allowedHosts: [host], maxBytes: BUNDLE_MAX_BYTES });
  if (!res.ok) throw bad(`bundle download returned HTTP ${res.status}`, 'registry_failed', 502);
  if ((await sha256Hex(res.bytes)) !== entry.bundleSha256) throw bad('bundle checksum mismatch', 'registry_checksum', 422);
  let bundle: unknown;
  try {
    bundle = res.json();
  } catch {
    throw bad('malformed bundle', 'registry_invalid');
  }
  // 安装包里的清单必须与签过名的目录条目一致，防止下载源偷换
  if (!isObj(bundle) || canonicalJson(validatePluginManifest(bundle.manifest).ok ? stripRisk(bundle.manifest) : null) !== canonicalJson(entry.manifest))
    throw bad('bundle manifest does not match the registry', 'registry_checksum', 422);
  return { manifest: bundle.manifest, ...(isObj(bundle.assets) ? { assets: bundle.assets } : {}) };
}

function stripRisk(raw: unknown): PluginManifest | null {
  const m = validatePluginManifest(raw);
  if (!m.ok) return null;
  const { risk: _r, ...manifest } = m.value;
  return manifest;
}

// ---------- 市场缓存（核心 kv 的 plugins:* 键，绝不推进 plugin_rev / plugin_data_rev；插件表还没建时也能用） ----------

/** 读一份 JSON 缓存；没有或坏了返回 undefined */
export async function readMetaJson<T>(env: Env, key: string): Promise<T | undefined> {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind(metaKey(key)).first<{ value: string }>();
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return undefined;
  }
}

/** 写缓存：只改这一行，不推进任何版本号（市场与更新缓存变化不让浏览器重读插件、不触发自动备份） */
export async function writeMetaJson(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(metaKey(key), JSON.stringify(value))
    .run();
}

export const OFFICIAL_REGISTRY_KEY = 'official_registry';
export const OFFICIAL_REGISTRY_TTL_MS = 30 * 60_000;
/** 拉取失败后的退避：2 分钟内不再请求，沿用缓存（与社区索引的刷新锁同一时长） */
export const OFFICIAL_REGISTRY_BACKOFF_MS = 2 * 60_000;
const OFFICIAL_BACKOFF_KEY = 'official_registry_backoff';
/** 每个官方目录地址见过的最高序号：条件更新只增不减，序号回退的目录一律拒收 */
export const officialSerialKey = (url: string) => `official_registry_serial:${url}`;

export interface CachedRegistry {
  cachedAt: string;
  registry: Registry;
}

export interface OfficialRegistryState {
  /** 部署是否配置了官方签名目录（地址与公钥都要有）；没配时只有随宿主打包的 5 个官方插件 */
  configured: boolean;
  registry?: Registry;
  /** 拉取失败、沿用上次成功的副本（或只剩内置目录） */
  stale: boolean;
  cachedAt?: string;
}

const officialSource = (env: Env) => {
  const url = env.PLUGIN_OFFICIAL_REGISTRY_URL;
  const key = env.PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY;
  return url && key && isPublicHttpsUrl(url) ? { url, key } : undefined;
};

/** 过期按读取时刻重新计算：缓存里存的 expired 不采信 */
const withExpiry = (reg: Registry, now: number): Registry => {
  const { expired: _e, ...rest } = reg;
  return reg.expiresAt && now > Date.parse(reg.expiresAt) ? { ...rest, expired: true } : rest;
};

/**
 * 序号只增不减：条件更新这个地址见过的最高序号，没更新上（库里的更高）就是回滚，拒收。
 * 一旦见过带序号的目录，之后不带序号的一律按 0 处理、同样拒收。
 */
async function advanceSerial(env: Env, url: string, serial: number | undefined): Promise<void> {
  const res = await env.DB.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
     WHERE CAST(kv.value AS INTEGER) <= CAST(excluded.value AS INTEGER)`,
  )
    .bind(metaKey(officialSerialKey(url)), String(serial ?? 0))
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) throw bad('registry serial went backwards', 'registry_rollback', 422);
}

/**
 * 官方签名精选目录：唯一的加载入口（市场列表、预览、安装、每日更新检查都经它）。30 分钟缓存在 kv；
 * 每次读取都按当下重新计算 expired；拉取失败、验签失败、序号回退或拿到的目录已过期时沿用上次成功的副本并标 stale，
 * 并退避 2 分钟不再请求。没配置时不发任何请求。
 */
export async function getOfficialRegistry(env: Env, o: { force?: boolean; now?: number } = {}): Promise<OfficialRegistryState> {
  const src = officialSource(env);
  if (!src) return { configured: false, stale: false };
  const now = o.now ?? Date.now();
  const cache = await readMetaJson<CachedRegistry>(env, OFFICIAL_REGISTRY_KEY);
  const usable = cache?.registry?.url === src.url ? cache : undefined;
  const fromCache = (stale: boolean): OfficialRegistryState =>
    usable ? { configured: true, registry: withExpiry(usable.registry, now), stale, cachedAt: usable.cachedAt } : { configured: true, stale: true };
  if (usable && !o.force && now - Date.parse(usable.cachedAt) < OFFICIAL_REGISTRY_TTL_MS) return fromCache(false);
  const backoff = await readMetaJson<{ until: number }>(env, OFFICIAL_BACKOFF_KEY);
  if (backoff && Number.isFinite(backoff.until) && now < backoff.until) return fromCache(true);
  try {
    const reg = await fetchCuratedRegistry(env, src.url, [src.key]);
    if (reg.expiresAt && now > Date.parse(reg.expiresAt)) throw bad('registry has expired', 'registry_expired', 422);
    await advanceSerial(env, src.url, reg.serial);
    const cachedAt = new Date(now).toISOString();
    await writeMetaJson(env, OFFICIAL_REGISTRY_KEY, { cachedAt, registry: withExpiry(reg, now) } satisfies CachedRegistry);
    return { configured: true, registry: withExpiry(reg, now), stale: false, cachedAt };
  } catch (e) {
    console.warn('[plugins:registry]', e instanceof Error ? e.message : e);
    await writeMetaJson(env, OFFICIAL_BACKOFF_KEY, { until: now + OFFICIAL_REGISTRY_BACKOFF_MS }).catch(() => {});
    return fromCache(true);
  }
}

/**
 * 从官方签名目录取一个插件的安装包（预览与安装共用）：目录经 getOfficialRegistry 验签、序号单调；
 * 没有可用目录或目录已过期时拒绝，绝不退回别的地址或公钥。
 */
export async function fetchOfficialRegistryBundle(env: Env, pluginId: unknown): Promise<{ bundle: unknown; entry: RegistryEntry; url: string }> {
  const state = await getOfficialRegistry(env);
  if (!state.configured) throw bad('official registry is not configured', 'registry_untrusted');
  if (!state.registry) throw bad('official registry is unavailable', 'registry_failed', 502);
  if (state.registry.expired) throw bad('official registry has expired', 'registry_expired', 409);
  const entry = state.registry.entries.find((e) => e.id === pluginId);
  if (!entry) throw bad('plugin not found in registry', 'not_found', 404);
  return { bundle: await downloadEntryBundle(entry), entry, url: state.registry.url };
}
