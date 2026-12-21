// 精选插件目录（Registry）：目录文件是 {"payload": {...}, "signature": "<base64>"}，签名是对 payload 规范 JSON（键按字典序）
// 的 Ed25519 签名。宿主只信任用户亲手填写（或部署环境配置）的公钥，签名缺失、格式不对、验签失败都 fail-closed。
// 目录与插件包的下载都经插件严格档出站；每个条目的清单按宿主规则重新校验，风险由宿主重新评估，目录里写的任何风险标记都不采信。
import { SHA256_RE, assessPluginRisk, validatePluginManifest, type PluginManifest, type PluginRisk } from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { egressPlugin } from '../egress.ts';
import { HttpError } from '../http.ts';
import { isPublicHttpsUrl } from '../url-guard.ts';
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
}

function hasUnsafeNameChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff)
      return true;
  }
  return false;
}

/** 校验目录内容：条目清单按宿主规则重建，地址与哈希格式不对、ID 重复的整份拒收 */
export function parseRegistryPayload(payload: unknown, url: string): Registry {
  if (!isObj(payload) || !Array.isArray(payload.plugins) || payload.plugins.length > REGISTRY_MAX_ENTRIES) throw bad('malformed registry', 'registry_invalid');
  const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
  const name = rawName && rawName.length <= 60 && !hasUnsafeNameChar(rawName) ? rawName : '';
  const seen = new Set<string>();
  const entries = payload.plugins.map((x): RegistryEntry => {
    if (!isObj(x) || typeof x.bundleUrl !== 'string' || !isPublicHttpsUrl(x.bundleUrl) || typeof x.bundleSha256 !== 'string' || !SHA256_RE.test(x.bundleSha256))
      throw bad('malformed registry entry', 'registry_invalid');
    const m = validatePluginManifest(x.manifest);
    if (!m.ok || seen.has(m.value.id)) throw bad('malformed registry entry', 'registry_invalid');
    seen.add(m.value.id);
    const { risk: _r, ...manifest } = m.value;
    return {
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
    };
  });
  return { name, url, entries };
}

/** 本次请求用的目录与公钥：请求里给了就用请求里的（两项都要有），否则用部署配置的官方默认 */
export function registrySource(env: Env, body: Record<string, unknown>): { url: string; keys: string[] } {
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
  return { bundle: { manifest: bundle.manifest, ...(isObj(bundle.assets) ? { assets: bundle.assets } : {}) }, entry };
}

function stripRisk(raw: unknown): PluginManifest | null {
  const m = validatePluginManifest(raw);
  if (!m.ok) return null;
  const { risk: _r, ...manifest } = m.value;
  return manifest;
}
