/**
 * Cloudflare Workers 应用内一键更新与定时自动更新引擎。
 *
 * 设计要点：
 * - 令牌权限与隔离：Cloudflare `Workers Scripts: Edit` 为账户级权限（可限定到单个 Cloudflare 账户）。
 *   优先读取 Worker Secret `CF_UPDATE_API_TOKEN`（通过 `wrangler secret put CF_UPDATE_API_TOKEN` 注入，绝不落盘 D1）；
 *   若在设置页填写，则存于私有 kv 键（不进完整备份、不暴露给 /api/public、MCP 或内置 AI 助手，接口从不回传明文 Token）。
 * - 零解压与分步推进：基于 Ed25519 签名的 `cf-release-manifest.json`，先由 Cloudflare `assets-upload-session`
 *   服务端 diff 出真正发生变化的极少数静态资源，再用 HTTP Range 从 `calends-cf-assets-<ver>.bin` 切片拉取并逐块
 *   Web Crypto SHA-256 校验；单步上限 6 文件 / 512 KiB，并通过 D1 条件更新租约保证并发互斥，兼容 Free Plan
 *   的 10 ms CPU / 50 子请求限制。
 * - 完整继承绑定与安全回滚：创建新 Version 时自动读取现行 Version 的全部非密钥绑定（D1 / R2 / Email / Vars / Assets）
 *   并通过 `keep_bindings: ["secret_text", "secret_key"]` 保留所有加密 Secret，同时记录 `deployedVersionId` 与
 *   `previousVersionId`：回滚前核对线上运行版本，回滚后写入 `skippedVersion` 避免自动更新重新装回已回滚版本。
 */
import {
  CF_MANIFEST_FILENAME,
  CF_MANIFEST_SIG_FILENAME,
  checkCfUpgradeEligibility,
  isValidCfAccountId,
  isValidCfScriptName,
  parseCfReleaseManifest,
  type CfAssetEntry,
  type CfAssetsConfig,
  type CfUpdaterConfigView,
} from '../shared/cf-update.ts';
import { RELEASE_PUBLIC_KEY_PEM } from '../shared/release-key.ts';
import {
  isStrictReleaseVersion,
  isUpdateActive,
  releaseAssetUrl,
  type UpdatePhase,
  type UpdateStateRecord,
  type UpdateStatusResponse,
  type UpdateTrigger,
} from '../shared/update.ts';
import { isNewer, RELEASE_REPO } from '../shared/version.ts';
import type { Env } from './env.ts';
import { putKv } from './store.ts';

const CONFIG_KEY = 'cf_updater_config';
const STATE_KEY = 'cf_updater_state';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SESSION_MAX_AGE_MS = 50 * 60 * 1000; // Cloudflare assets upload JWT 有效期约 1 小时
const SESSION_RENEW_BUFFER_MS = 5 * 60 * 1000;
const STEP_LEASE_MS = 150 * 1000; // 单步互斥租约（高于最坏 4×25s 请求超时），防止并发标签页或 Cron 重叠推进同一会话
const MANIFEST_GRACE_MS = 60 * 60 * 1000; // 新发版后等待发布工作流上传清单的宽限期
const MAX_FILES_PER_STEP = 6;
const MAX_BYTES_PER_STEP = 512 * 1024;
const MAX_CRON_STEPS_PER_TICK = 3;
const MAX_AUTO_SESSION_RENEWALS = 5;

interface CfUpdaterConfig {
  accountId: string;
  scriptName: string;
  token: string;
  autoUpdate: boolean;
  revision?: number;
  deployedVersionId?: string;
  previousVersionId?: string;
  previousVersion?: string;
  /** 一键回滚后记录被放弃的版本号，避免自动更新再次装回该版本 */
  skippedVersion?: string;
  /** 新发版但清单尚未上传完（404）时记录首次发现时间，用于限制 60 分钟宽限期 */
  pendingVersion?: string;
  pendingVersionFirstSeenAt?: string;
  lastAutoCheckAt?: string;
  updatedAt: string;
}

interface CfUpdateSession {
  targetVersion: string;
  requestId: string;
  trigger: UpdateTrigger;
  fromVersion: string;
  startedAt: string;
  previousVersionId: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  workerFile: string;
  workerSha256: string;
  workerSize: number;
  packFile: string;
  assetsConfig: CfAssetsConfig;
  jwt: string;
  pendingHashes: string[];
  filesByHash: Record<string, CfAssetEntry>;
  completionJwt?: string;
  renewals?: number;
}

interface StoredCfUpdateState {
  state: UpdateStateRecord;
  session?: CfUpdateSession;
  leaseId?: string;
  lockedUntil?: number;
}

export interface CfUpdateOptions {
  /** 仅测试注入：替换 GitHub Releases 基础地址 */
  releaseUrl?: string;
  /** 仅测试注入：替换 Cloudflare API 基础地址 */
  cfApiBase?: string;
  /** 仅测试注入：替换公钥 PEM */
  publicKeyPem?: string;
  /** 仅测试注入：自定义 fetch 实现 */
  fetchFn?: typeof fetch;
  /** 仅测试注入：覆盖当前毫秒时间戳 */
  nowMs?: number;
}

const isoAt = (ms = Date.now()) => new Date(ms).toISOString();
const nowIso = () => isoAt();

async function deleteKvKey(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM kv WHERE key = ?1').bind(key).run();
}

async function getConfigRaw(env: Env): Promise<{ raw: string; cfg: CfUpdaterConfig } | undefined> {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind(CONFIG_KEY).first<{ value: string }>();
  if (!row) return undefined;
  try {
    return { raw: row.value, cfg: JSON.parse(row.value) as CfUpdaterConfig };
  } catch {
    return undefined;
  }
}

async function getConfig(env: Env): Promise<CfUpdaterConfig | undefined> {
  return (await getConfigRaw(env))?.cfg;
}

async function saveConfigRaw(env: Env, cfg: CfUpdaterConfig): Promise<void> {
  await putKv(env, CONFIG_KEY, cfg);
}

/**
 * 原子条件更新现有配置：绝不复活已被删除的凭据，也不会用旧快照覆盖部署期间并发修改的令牌或开关。
 */
async function updateConfigIfPresent(
  env: Env,
  expected: { accountId: string; scriptName: string },
  patch: (cur: CfUpdaterConfig) => CfUpdaterConfig | null,
): Promise<boolean> {
  const hasEnvToken = Boolean(String(env.CF_UPDATE_API_TOKEN ?? '').trim());
  for (let attempt = 0; attempt < 4; attempt++) {
    const found = await getConfigRaw(env);
    if (!found) return false;
    if (found.cfg.accountId !== expected.accountId || found.cfg.scriptName !== expected.scriptName) return false;
    const patched = patch(found.cfg);
    if (!patched) return false;
    // 若已配置 Worker Secret CF_UPDATE_API_TOKEN，顺手清理 D1 里可能残留的旧明文令牌
    const next = hasEnvToken && patched.token ? { ...patched, token: '' } : patched;
    const serialized = JSON.stringify(next);
    const res = await env.DB.prepare('UPDATE kv SET value = ?1 WHERE key = ?2 AND value = ?3').bind(serialized, CONFIG_KEY, found.raw).run();
    const changes = Number((res as { meta?: { changes?: unknown } })?.meta?.changes ?? 0);
    if (changes > 0) return true;
  }
  return false;
}

/** 检测到已改用 Worker Secret 时，主动清理早先在设置页存入 D1 的残留明文令牌 */
async function scrubStoredTokenIfEnvPresent(env: Env, cfg: CfUpdaterConfig | undefined): Promise<void> {
  if (!cfg?.token || !String(env.CF_UPDATE_API_TOKEN ?? '').trim()) return;
  await updateConfigIfPresent(env, { accountId: cfg.accountId, scriptName: cfg.scriptName }, (cur) => ({ ...cur, token: '' }));
}

async function getStoredStateRaw(env: Env): Promise<{ raw: string; data: StoredCfUpdateState } | undefined> {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind(STATE_KEY).first<{ value: string }>();
  if (!row) return undefined;
  try {
    return { raw: row.value, data: JSON.parse(row.value) as StoredCfUpdateState };
  } catch {
    return undefined;
  }
}

async function getStoredState(env: Env): Promise<StoredCfUpdateState | undefined> {
  return (await getStoredStateRaw(env))?.data;
}

async function saveStoredState(env: Env, next: StoredCfUpdateState): Promise<void> {
  await putKv(env, STATE_KEY, next);
}

/** 原子条件更新状态键：仅当原值仍与读取到的快照一致时写入，阻止并发步进覆盖更新结果 */
async function saveStoredStateCas(env: Env, expectedRaw: string, next: StoredCfUpdateState): Promise<{ ok: boolean; raw: string }> {
  const serialized = JSON.stringify(next);
  const res = await env.DB.prepare('UPDATE kv SET value = ?1 WHERE key = ?2 AND value = ?3').bind(serialized, STATE_KEY, expectedRaw).run();
  const changes = Number((res as { meta?: { changes?: unknown } })?.meta?.changes ?? 0);
  return { ok: changes > 0, raw: serialized };
}

/** 优先使用通过 Worker Secret 注入的 CF_UPDATE_API_TOKEN，避免令牌写入 D1 */
function resolveCfToken(env: Env, cfg: CfUpdaterConfig | undefined): string {
  const envToken = String(env.CF_UPDATE_API_TOKEN ?? '').trim();
  return envToken || String(cfg?.token ?? '').trim();
}

function toHex(buf: ArrayBuffer): string {
  const arr = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return toHex(await crypto.subtle.digest('SHA-256', copy));
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function pemToBytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  return base64ToBytes(body);
}

/** 使用 Web Crypto 原生 Ed25519 校验发布清单签名（fail-closed） */
export async function verifyEd25519WebCrypto(
  bytes: Uint8Array,
  sigText: string,
  publicKeyPem = RELEASE_PUBLIC_KEY_PEM,
): Promise<{ ok: true } | { ok: false; code: 'signature_unconfigured' | 'signature_invalid' | 'signature_mismatch'; message: string }> {
  const pem = String(publicKeyPem || '').trim();
  if (!pem) return { ok: false, code: 'signature_unconfigured', message: 'Release signing public key is not configured.' };
  const cleanSig = String(sigText || '').trim();
  if (!cleanSig || !/^[A-Za-z0-9+/=]+$/.test(cleanSig)) {
    return { ok: false, code: 'signature_invalid', message: 'Malformed release signature.' };
  }
  let sig: Uint8Array<ArrayBuffer>;
  try {
    sig = base64ToBytes(cleanSig);
  } catch {
    return { ok: false, code: 'signature_invalid', message: 'Malformed release signature.' };
  }
  if (sig.byteLength !== 64) return { ok: false, code: 'signature_invalid', message: 'Invalid Ed25519 signature length.' };
  try {
    const spki = pemToBytes(pem);
    const key = await crypto.subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']);
    const payload = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    payload.set(bytes);
    const valid = await crypto.subtle.verify('Ed25519', key, sig, payload);
    return valid ? { ok: true } : { ok: false, code: 'signature_mismatch', message: 'Release manifest signature verification failed.' };
  } catch {
    return { ok: false, code: 'signature_invalid', message: 'Invalid release signing public key.' };
  }
}

interface CfApiResult<T> {
  success: boolean;
  result: T;
  errors?: Array<{ code?: number; message?: string }>;
}

async function cfRequest<T>(fetchFn: typeof fetch, apiBase: string, path: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const res = await fetchFn(`${apiBase.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  let parsed: CfApiResult<T> | null = null;
  try {
    parsed = JSON.parse(text) as CfApiResult<T>;
  } catch {
    parsed = null;
  }
  if (!res.ok || !parsed?.success) {
    const errMsg =
      parsed?.errors
        ?.map((e) => e.message)
        .filter(Boolean)
        .join('; ') ||
      text.slice(0, 200) ||
      `HTTP ${res.status}`;
    throw Object.assign(new Error(`Cloudflare API ${res.status}: ${errMsg}`), {
      status: res.status,
      code: res.status === 401 || res.status === 403 ? 'cf_auth_failed' : 'cf_api_error',
    });
  }
  return parsed.result;
}

interface CfDeploymentsResult {
  deployments?: Array<{
    id: string;
    versions?: Array<{ version_id: string; percentage: number }>;
  }>;
}

interface CfVersionDetail {
  id: string;
  resources?: {
    bindings?: Array<Record<string, unknown>>;
    script_runtime?: {
      compatibility_date?: string;
      compatibility_flags?: string[];
    };
  };
  annotations?: Record<string, string>;
}

async function fetchActiveVersionId(fetchFn: typeof fetch, apiBase: string, cfg: Pick<CfUpdaterConfig, 'accountId' | 'scriptName' | 'token'>): Promise<string> {
  const res = await cfRequest<CfDeploymentsResult>(fetchFn, apiBase, `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/deployments`, cfg.token);
  const latest = res.deployments?.[0];
  const primary = latest?.versions?.slice().sort((a, b) => b.percentage - a.percentage)[0];
  if (!primary?.version_id) throw new Error('No active Worker deployment found for this script.');
  return primary.version_id;
}

/** 构造版本视图，绝不向前端暴露明文 Token */
function buildConfigView(env: Env, cfg: CfUpdaterConfig | undefined): CfUpdaterConfigView {
  const hasToken = Boolean(resolveCfToken(env, cfg));
  return {
    configured: Boolean(cfg?.accountId && cfg?.scriptName && hasToken),
    accountId: cfg?.accountId ?? '',
    scriptName: cfg?.scriptName ?? 'calends',
    hasToken,
    autoUpdate: Boolean(cfg?.autoUpdate),
    previousVersionId: cfg?.previousVersionId,
    previousVersion: cfg?.previousVersion,
    lastAutoCheckAt: cfg?.lastAutoCheckAt,
  };
}

export async function viewCfUpdateStatus(env: Env, currentVersion: string, nowMs = Date.now()): Promise<UpdateStatusResponse> {
  const [cfg, storedFound] = await Promise.all([getConfig(env), getStoredStateRaw(env)]);
  await scrubStoredTokenIfEnvPresent(env, cfg);
  const stored = storedFound?.data;
  const cf = buildConfigView(env, cfg);
  const activeSession = stored?.session;
  const expired = activeSession && nowMs - Date.parse(activeSession.startedAt) > SESSION_MAX_AGE_MS;
  let state = stored?.state ?? null;
  if (expired && state && isUpdateActive(state.phase) && storedFound) {
    const at = isoAt(nowMs);
    state = {
      ...state,
      phase: 'failed',
      finishedAt: at,
      updatedAt: at,
      errorCode: 'session_expired',
      errorMessage: 'Update session expired; please retry.',
    };
    await saveStoredStateCas(env, storedFound.raw, { state });
  }
  return {
    supported: cf.configured,
    runtime: 'cloudflare',
    version: currentVersion,
    autoUpdate: cf.autoUpdate,
    state,
    reason: cf.configured ? undefined : 'cf_not_configured',
    cf,
    stepPending: Boolean(cf.configured && activeSession && !expired && state && isUpdateActive(state.phase)),
  };
}

export async function saveCfUpdaterConfig(
  env: Env,
  input: { accountId?: unknown; scriptName?: unknown; token?: unknown; autoUpdate?: unknown },
  opts: CfUpdateOptions = {},
): Promise<{ ok: true; cf: CfUpdaterConfigView } | { ok: false; error: string; status: number }> {
  const existing = await getConfig(env);
  const accountId = String(input.accountId ?? existing?.accountId ?? '')
    .trim()
    .toLowerCase();
  const scriptName = String(input.scriptName ?? existing?.scriptName ?? '').trim();
  const sameTarget = Boolean(existing && existing.accountId === accountId && existing.scriptName === scriptName);
  const envToken = String(env.CF_UPDATE_API_TOKEN ?? '').trim();
  const rawToken = String(input.token ?? '').trim();
  const token = envToken || rawToken || (sameTarget ? (existing?.token ?? '') : '');

  if (!isValidCfAccountId(accountId)) return { ok: false, error: 'Invalid Cloudflare Account ID (expected 32 hex characters).', status: 400 };
  if (!isValidCfScriptName(scriptName)) return { ok: false, error: 'Invalid Worker script name.', status: 400 };
  if (!token) return { ok: false, error: 'Cloudflare API Token is required.', status: 400 };

  const fetchFn = opts.fetchFn ?? fetch;
  const apiBase = opts.cfApiBase ?? CF_API_BASE;
  try {
    await fetchActiveVersionId(fetchFn, apiBase, { accountId, scriptName, token });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Failed to verify Cloudflare API token.', status: 400 };
  }

  const next: CfUpdaterConfig = {
    accountId,
    scriptName,
    // 若已配置 Worker Secret CF_UPDATE_API_TOKEN，则绝不在 D1 中存放明文令牌
    token: envToken ? '' : token,
    autoUpdate: typeof input.autoUpdate === 'boolean' ? input.autoUpdate : (existing?.autoUpdate ?? false),
    revision: (existing?.revision ?? 0) + 1,
    deployedVersionId: sameTarget ? existing?.deployedVersionId : undefined,
    previousVersionId: sameTarget ? existing?.previousVersionId : undefined,
    previousVersion: sameTarget ? existing?.previousVersion : undefined,
    skippedVersion: sameTarget ? existing?.skippedVersion : undefined,
    lastAutoCheckAt: existing?.lastAutoCheckAt,
    updatedAt: isoAt(opts.nowMs),
  };
  await saveConfigRaw(env, next);
  return { ok: true, cf: buildConfigView(env, next) };
}

export async function deleteCfUpdaterConfig(env: Env): Promise<void> {
  await Promise.all([deleteKvKey(env, CONFIG_KEY), deleteKvKey(env, STATE_KEY)]);
}

export async function setCfAutoUpdate(env: Env, enabled: boolean): Promise<boolean> {
  const existing = await getConfig(env);
  if (!existing || !resolveCfToken(env, existing)) throw new Error('Cloudflare updater is not configured.');
  const ok = await updateConfigIfPresent(env, { accountId: existing.accountId, scriptName: existing.scriptName }, (cur) => ({
    ...cur,
    autoUpdate: enabled,
    revision: (cur.revision ?? 0) + 1,
    updatedAt: nowIso(),
  }));
  if (!ok) throw new Error('Cloudflare updater is not configured.');
  return enabled;
}

/** 构造 POST /versions 的 bindings 列表：透传全部非密钥绑定，密钥统一由 keep_bindings 保留 */
export function buildInheritedBindings(existingBindings: Array<Record<string, unknown>> | undefined): {
  bindings: Array<Record<string, unknown>>;
  keep_bindings: string[];
} {
  const bindings: Array<Record<string, unknown>> = [];
  let hasAssets = false;
  for (const b of existingBindings ?? []) {
    const type = String(b?.type ?? '');
    if (!type || type === 'secret_text' || type === 'secret_key') continue;
    if (type === 'assets') {
      hasAssets = true;
      bindings.push({ type: 'assets', name: String(b.name || 'ASSETS') });
      continue;
    }
    bindings.push(b);
  }
  if (!hasAssets) bindings.push({ type: 'assets', name: 'ASSETS' });
  return { bindings, keep_bindings: ['secret_text', 'secret_key'] };
}

/** 阶段 1：验签清单、获取现行 Version ID、向 Cloudflare 申请资产差量上传会话 */
export async function startCfUpdate(
  env: Env,
  {
    targetVersion,
    currentVersion,
    trigger = 'manual',
    forceRenew = false,
    renewals = 0,
  }: { targetVersion: string; currentVersion: string; trigger?: UpdateTrigger; forceRenew?: boolean; renewals?: number },
  opts: CfUpdateOptions = {},
): Promise<
  | { ok: true; requestId: string; state: UpdateStateRecord; done: boolean; stepPending: boolean }
  | { ok: false; error: string; status: number; state?: UpdateStateRecord; manifestNotReady?: boolean }
> {
  const nowMs = opts.nowMs ?? Date.now();
  const cfg = await getConfig(env);
  const token = resolveCfToken(env, cfg);
  if (!cfg?.accountId || !cfg.scriptName || !token) {
    return { ok: false, error: 'Cloudflare updater is not configured.', status: 400 };
  }
  if (!isStrictReleaseVersion(targetVersion)) {
    return { ok: false, error: 'invalid targetVersion', status: 400 };
  }
  if (!isNewer(targetVersion, currentVersion)) {
    return { ok: false, error: 'targetVersion must be newer than current version', status: 400 };
  }

  const stored = await getStoredState(env);
  if (stored?.lockedUntil && stored.lockedUntil > nowMs) {
    return { ok: false, error: 'update step already in progress', status: 409, state: stored.state };
  }
  if (!forceRenew && stored?.session && isUpdateActive(stored.state.phase) && nowMs - Date.parse(stored.session.startedAt) <= SESSION_MAX_AGE_MS) {
    return { ok: false, error: 'update already in progress', status: 409, state: stored.state };
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const apiBase = opts.cfApiBase ?? CF_API_BASE;
  const releaseBase = opts.releaseUrl ?? `https://github.com/${RELEASE_REPO}/releases`;
  const publicKeyPem = opts.publicKeyPem ?? RELEASE_PUBLIC_KEY_PEM;
  const requestId = `cf-${crypto.randomUUID().slice(0, 12)}`;
  const startedAt = isoAt(nowMs);
  const baseState = { schema: 1 as const, requestId, trigger, fromVersion: currentVersion, targetVersion, startedAt };

  const fail = async (errorCode: string, errorMessage: string, status = 502) => {
    const at = isoAt(opts.nowMs);
    const failedState: UpdateStateRecord = { ...baseState, phase: 'failed', updatedAt: at, finishedAt: at, errorCode, errorMessage };
    const transient = status >= 500 || errorCode === 'manifest_unavailable';
    // 自动续期仅对临时错误（网络/5xx）保留尚余有效期的原会话，永久错误（验签失败/4xx/令牌吊销）立刻落盘 failed
    if (!forceRenew || !transient) {
      await saveStoredState(env, { state: failedState });
    }
    return { ok: false as const, error: errorMessage, status, state: failedState };
  };

  // 1. 拉取并验签 cf-release-manifest.json
  let manifestBytes: Uint8Array;
  let sigText: string;
  try {
    const mRes = await fetchFn(releaseAssetUrl(targetVersion, CF_MANIFEST_FILENAME, releaseBase), { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
    if (mRes.status === 404 && trigger === 'auto') {
      return { ok: false, error: 'Cloudflare release manifest not ready yet (404).', status: 503, manifestNotReady: true };
    }
    if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
    manifestBytes = new Uint8Array(await mRes.arrayBuffer());
    const sRes = await fetchFn(releaseAssetUrl(targetVersion, CF_MANIFEST_SIG_FILENAME, releaseBase), {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (sRes.status === 404 && trigger === 'auto') {
      return { ok: false, error: 'Cloudflare release manifest signature not ready yet (404).', status: 503, manifestNotReady: true };
    }
    if (!sRes.ok) throw new Error(`manifest signature HTTP ${sRes.status}`);
    sigText = await sRes.text();
  } catch (e) {
    return fail('manifest_unavailable', `Cloudflare release manifest not ready: ${e instanceof Error ? e.message : String(e)}`, 502);
  }

  const sigCheck = await verifyEd25519WebCrypto(manifestBytes, sigText, publicKeyPem);
  if (!sigCheck.ok) return fail(sigCheck.code, sigCheck.message, 400);

  let manifest;
  try {
    manifest = parseCfReleaseManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
  } catch {
    manifest = null;
  }
  if (!manifest || manifest.version !== targetVersion) {
    return fail('manifest_invalid', 'Cloudflare release manifest failed schema or version check.', 400);
  }

  const elig = checkCfUpgradeEligibility(manifest, currentVersion);
  if (!elig.ok) {
    const msg =
      elig.code === 'manual_upgrade_required' ? manifest.manualReason || 'This release requires a manual upgrade.' : `Refusing upgrade (${elig.code}).`;
    return fail(elig.code, msg, 400);
  }

  // 2. 获取现行部署版本 ID（供继承绑定和一键回滚），并开启 Cloudflare 差量资产上传会话
  let previousVersionId: string;
  let sessionRes: { jwt: string; buckets?: string[][] };
  try {
    previousVersionId = await fetchActiveVersionId(fetchFn, apiBase, { accountId: cfg.accountId, scriptName: cfg.scriptName, token });
    const cfManifestPayload: Record<string, { hash: string; size: number }> = {};
    const allByHash: Record<string, CfAssetEntry> = {};
    for (const [path, entry] of Object.entries(manifest.assets.files)) {
      cfManifestPayload[path] = { hash: entry.hash, size: entry.size };
      allByHash[entry.hash] = entry;
    }
    sessionRes = await cfRequest<{ jwt: string; buckets?: string[][] }>(
      fetchFn,
      apiBase,
      `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/assets-upload-session`,
      token,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ manifest: cfManifestPayload }),
      },
    );
    if (!sessionRes?.jwt) throw new Error('Cloudflare assets upload session did not return a JWT.');

    const pendingHashes = (sessionRes.buckets ?? []).flat();
    const filesByHash: Record<string, CfAssetEntry> = {};
    for (const h of pendingHashes) {
      if (!allByHash[h]) throw new Error(`Cloudflare requested unknown asset hash ${h}`);
      filesByHash[h] = allByHash[h];
    }

    const session: CfUpdateSession = {
      targetVersion,
      requestId,
      trigger,
      fromVersion: currentVersion,
      startedAt,
      previousVersionId,
      compatibilityDate: manifest.compatibilityDate,
      compatibilityFlags: manifest.compatibilityFlags,
      workerFile: manifest.worker.file,
      workerSha256: manifest.worker.sha256,
      workerSize: manifest.worker.size,
      packFile: manifest.assets.packFile,
      assetsConfig: manifest.assets.config,
      jwt: sessionRes.jwt,
      pendingHashes,
      filesByHash,
      completionJwt: pendingHashes.length === 0 ? sessionRes.jwt : undefined,
      renewals,
    };
    const nextPhase: UpdatePhase = pendingHashes.length > 0 ? 'downloading' : 'installing';
    const nextState: UpdateStateRecord = { ...baseState, phase: nextPhase, updatedAt: isoAt(opts.nowMs) };
    await saveStoredState(env, { state: nextState, session });
    return { ok: true, requestId, state: nextState, done: false, stepPending: true };
  } catch (e) {
    const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'cf_session_failed';
    const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 502;
    return fail(code, e instanceof Error ? e.message : String(e), status);
  }
}

/** 阶段 2..N：每次推进一个有界步骤（上传一小批差异静态资源，或发布 Worker 新版本并切流） */
export async function stepCfUpdate(
  env: Env,
  opts: CfUpdateOptions = {},
): Promise<
  | { ok: true; state: UpdateStateRecord; done: boolean; stepPending: boolean; newVersionId?: string }
  | { ok: false; error: string; status: number; state?: UpdateStateRecord }
> {
  const nowMs = opts.nowMs ?? Date.now();
  const cfg = await getConfig(env);
  const token = resolveCfToken(env, cfg);
  const found = await getStoredStateRaw(env);
  const stored = found?.data;
  if (!cfg?.accountId || !cfg.scriptName || !token) return { ok: false, error: 'Cloudflare updater is not configured.', status: 400 };
  if (!found || !stored?.session) {
    return {
      ok: true,
      state: stored?.state ?? { schema: 1, phase: 'idle', updatedAt: isoAt(nowMs) },
      done: true,
      stepPending: false,
    };
  }
  if (stored.lockedUntil && stored.lockedUntil > nowMs) {
    return { ok: false, error: 'An update step is already in progress.', status: 409, state: stored.state };
  }

  // 原子抢占单步租约：防止两个标签页或定时任务并发重复上传/重复建版本，并保证后续 CAS 写回绝不被旧快照覆盖
  const leaseId = crypto.randomUUID();
  const claimed = await saveStoredStateCas(env, found.raw, {
    ...stored,
    leaseId,
    lockedUntil: nowMs + STEP_LEASE_MS,
  });
  if (!claimed.ok) {
    const latest = await getStoredState(env);
    return { ok: false, error: 'An update step is already in progress.', status: 409, state: latest?.state ?? stored.state };
  }
  const claimedRaw = claimed.raw;

  const session = stored.session;
  const baseState = {
    schema: 1 as const,
    requestId: session.requestId,
    trigger: session.trigger,
    fromVersion: session.fromVersion,
    targetVersion: session.targetVersion,
    startedAt: session.startedAt,
  };

  const fail = async (errorCode: string, errorMessage: string, status = 502) => {
    const at = isoAt(opts.nowMs);
    const failedState: UpdateStateRecord = { ...baseState, phase: 'failed', updatedAt: at, finishedAt: at, errorCode, errorMessage };
    const latestCfg = await getConfig(env);
    if (latestCfg?.accountId === cfg.accountId && latestCfg.scriptName === cfg.scriptName) {
      await saveStoredStateCas(env, claimedRaw, { state: failedState });
    }
    return { ok: false as const, error: errorMessage, status, state: failedState };
  };

  if (nowMs - Date.parse(session.startedAt) > SESSION_MAX_AGE_MS) {
    return fail('session_expired', 'Update session expired; please restart the update.', 410);
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const apiBase = opts.cfApiBase ?? CF_API_BASE;
  const releaseBase = opts.releaseUrl ?? `https://github.com/${RELEASE_REPO}/releases`;

  // 子步骤 A：分批用 HTTP Range 拉取差异静态资源、逐块验 SHA-256 并上传给 Cloudflare
  if (!session.completionJwt && session.pendingHashes.length > 0) {
    try {
      const batch: string[] = [];
      let batchBytes = 0;
      for (const h of session.pendingHashes) {
        const entry = session.filesByHash[h];
        if (!entry) throw new Error(`Missing metadata for hash ${h}`);
        if (batch.length > 0 && (batch.length >= MAX_FILES_PER_STEP || batchBytes + entry.size > MAX_BYTES_PER_STEP)) break;
        batch.push(h);
        batchBytes += entry.size;
      }

      const packUrl = releaseAssetUrl(session.targetVersion, session.packFile, releaseBase);
      const form = new FormData();
      for (const h of batch) {
        const entry = session.filesByHash[h];
        let bytes: Uint8Array;
        if (entry.size === 0) {
          bytes = new Uint8Array(0);
        } else {
          const end = entry.offset + entry.size - 1;
          const r = await fetchFn(packUrl, {
            headers: { Range: `bytes=${entry.offset}-${end}` },
            redirect: 'follow',
            signal: AbortSignal.timeout(20_000),
          });
          if (r.status !== 206 && r.status !== 200) throw new Error(`Asset slice HTTP ${r.status}`);
          const raw = new Uint8Array(await r.arrayBuffer());
          bytes = r.status === 200 ? raw.subarray(entry.offset, entry.offset + entry.size) : raw;
        }
        if (bytes.byteLength !== entry.size) {
          throw new Error(`Asset slice length mismatch for ${h}: expected ${entry.size}, got ${bytes.byteLength}`);
        }
        const actualSha = await sha256Hex(bytes);
        if (actualSha !== entry.sha256) {
          throw new Error(`Asset SHA-256 mismatch for ${h}`);
        }
        const b64 = bytesToBase64(bytes);
        form.append(h, new File([b64], h, { type: entry.contentType || 'application/null' }), h);
      }

      const uploadRes = await cfRequest<{ jwt?: string }>(fetchFn, apiBase, `/accounts/${cfg.accountId}/workers/assets/upload?base64=true`, session.jwt, {
        method: 'POST',
        body: form,
      });

      const remaining = session.pendingHashes.slice(batch.length);
      if (remaining.length === 0 && !uploadRes?.jwt) {
        throw new Error('Cloudflare assets upload did not return a completion JWT.');
      }
      const nextSession: CfUpdateSession = {
        ...session,
        pendingHashes: remaining,
        completionJwt: uploadRes?.jwt,
      };
      const nextPhase: UpdatePhase = nextSession.completionJwt ? 'installing' : 'downloading';
      const nextState: UpdateStateRecord = { ...baseState, phase: nextPhase, updatedAt: isoAt(opts.nowMs) };
      const latestCfg = await getConfig(env);
      if (latestCfg?.accountId === cfg.accountId && latestCfg.scriptName === cfg.scriptName) {
        await saveStoredStateCas(env, claimedRaw, { state: nextState, session: nextSession });
      }
      return { ok: true, state: nextState, done: false, stepPending: true };
    } catch (e) {
      const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'asset_upload_failed';
      return fail(code, e instanceof Error ? e.message : String(e));
    }
  }

  // 子步骤 B：校验并上传新 Worker bundle（继承原绑定与加密密钥），随后 100% 切流
  try {
    const activeVer = await cfRequest<CfVersionDetail>(
      fetchFn,
      apiBase,
      `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/versions/${session.previousVersionId}`,
      token,
    );

    const workerUrl = releaseAssetUrl(session.targetVersion, session.workerFile, releaseBase);
    const wRes = await fetchFn(workerUrl, { redirect: 'follow', signal: AbortSignal.timeout(25_000) });
    if (!wRes.ok) throw new Error(`Worker bundle HTTP ${wRes.status}`);
    const workerBytes = new Uint8Array(await wRes.arrayBuffer());
    if (workerBytes.byteLength !== session.workerSize) {
      throw new Error(`Worker bundle size mismatch: expected ${session.workerSize}, got ${workerBytes.byteLength}`);
    }
    const actualWorkerSha = await sha256Hex(workerBytes);
    if (actualWorkerSha !== session.workerSha256) {
      throw new Error('Worker bundle SHA-256 mismatch');
    }

    const { bindings, keep_bindings } = buildInheritedBindings(activeVer.resources?.bindings);
    const prevDate = activeVer.resources?.script_runtime?.compatibility_date || '';
    const compatibility_date = prevDate > session.compatibilityDate ? prevDate : session.compatibilityDate;
    const compatibility_flags = [...new Set([...(activeVer.resources?.script_runtime?.compatibility_flags ?? []), ...session.compatibilityFlags])];

    const metadata: Record<string, unknown> = {
      main_module: 'index.js',
      compatibility_date,
      compatibility_flags,
      bindings,
      keep_bindings,
      annotations: { 'workers/message': `Calends in-app update v${session.targetVersion}` },
      assets: session.completionJwt ? { jwt: session.completionJwt, config: session.assetsConfig } : { config: session.assetsConfig },
    };
    if (!session.completionJwt) metadata.keep_assets = true;

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('index.js', new File([workerBytes], 'index.js', { type: 'application/javascript+module' }));

    const created = await cfRequest<{ id: string }>(fetchFn, apiBase, `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/versions`, token, {
      method: 'POST',
      body: form,
    });
    if (!created?.id) throw new Error('Cloudflare did not return a new version ID.');

    await cfRequest<unknown>(fetchFn, apiBase, `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/deployments`, token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        strategy: 'percentage',
        versions: [{ version_id: created.id, percentage: 100 }],
        annotations: { 'workers/message': `Calends in-app update v${session.targetVersion}` },
      }),
    });

    const doneAt = isoAt(opts.nowMs);
    const doneState: UpdateStateRecord = { ...baseState, phase: 'succeeded', updatedAt: doneAt, finishedAt: doneAt, writableSince: doneAt };
    const updated = await updateConfigIfPresent(env, { accountId: cfg.accountId, scriptName: cfg.scriptName }, (cur) => ({
      ...cur,
      deployedVersionId: created.id,
      previousVersionId: session.previousVersionId,
      previousVersion: session.fromVersion,
      skippedVersion: undefined,
      updatedAt: doneAt,
    }));
    // 只有配置仍指向同一 Worker 且状态租约归属当前步骤时才写回完成状态；若部署期间已清除配置，不复活凭据或残留状态
    if (updated) {
      await saveStoredStateCas(env, claimedRaw, { state: doneState });
    }
    return { ok: true, state: doneState, done: true, stepPending: false, newVersionId: created.id };
  } catch (e) {
    const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'cf_deploy_failed';
    return fail(code, e instanceof Error ? e.message : String(e));
  }
}

/** 一键回滚：核对当前线上版本确实为上次应用内更新所发布后，再切回 previousVersionId 并标记跳过该版本 */
export async function rollbackCfUpdate(
  env: Env,
  currentVersion: string,
  opts: CfUpdateOptions = {},
): Promise<{ ok: true; state: UpdateStateRecord; rolledBackToVersionId: string } | { ok: false; error: string; status: number }> {
  const cfg = await getConfig(env);
  const token = resolveCfToken(env, cfg);
  if (!cfg?.accountId || !cfg.scriptName || !token || !cfg.previousVersionId) {
    return { ok: false, error: 'No previous Cloudflare Worker version available for rollback.', status: 400 };
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const apiBase = opts.cfApiBase ?? CF_API_BASE;
  try {
    const liveVersionId = await fetchActiveVersionId(fetchFn, apiBase, { accountId: cfg.accountId, scriptName: cfg.scriptName, token });
    if (liveVersionId === cfg.previousVersionId) {
      return { ok: false, error: 'Worker is already running the previous version.', status: 400 };
    }
    if (cfg.deployedVersionId && liveVersionId !== cfg.deployedVersionId) {
      return {
        ok: false,
        error: 'Live Worker deployment changed outside Calends; rollback refused to avoid reverting newer manual changes.',
        status: 409,
      };
    }

    await cfRequest<unknown>(fetchFn, apiBase, `/accounts/${cfg.accountId}/workers/scripts/${cfg.scriptName}/deployments`, token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        strategy: 'percentage',
        versions: [{ version_id: cfg.previousVersionId, percentage: 100 }],
        annotations: { 'workers/message': `Calends rollback to v${cfg.previousVersion || 'previous'}` },
      }),
    });
    const doneAt = isoAt(opts.nowMs);
    // 沿用 UpdateStateRecord 约定（与 Settings.tsx settings.update.rolledBack 一致）：targetVersion 为被放弃的版本，fromVersion 为恢复到的版本
    const state: UpdateStateRecord = {
      schema: 1,
      phase: 'rolled_back',
      trigger: 'manual',
      fromVersion: cfg.previousVersion || 'previous',
      targetVersion: currentVersion,
      updatedAt: doneAt,
      finishedAt: doneAt,
    };
    const updated = await updateConfigIfPresent(env, { accountId: cfg.accountId, scriptName: cfg.scriptName }, (cur) => ({
      ...cur,
      deployedVersionId: undefined,
      previousVersionId: undefined,
      previousVersion: undefined,
      skippedVersion: isStrictReleaseVersion(currentVersion) ? currentVersion : cur.skippedVersion,
      updatedAt: doneAt,
    }));
    if (updated) await saveStoredState(env, { state });
    return { ok: true, state, rolledBackToVersionId: cfg.previousVersionId };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), status: 502 };
  }
}

/** 通过 github.com/.../releases/latest 跳转解析最新版本（不消耗 api.github.com 未认证共享出口 IP 60 次/小时限额） */
async function fetchLatestReleaseVersion(fetchFn: typeof fetch, releaseBase: string): Promise<string | null> {
  const res = await fetchFn(`${releaseBase.replace(/\/+$/, '')}/latest`, {
    headers: { 'user-agent': 'calends-updater' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const m = /\/tag\/v?(\d+\.\d+\.\d+)$/.exec(res.url);
  if (m) return m[1];
  try {
    const j = (await res.json()) as { tag_name?: unknown; version?: unknown; draft?: unknown; prerelease?: unknown };
    if (j.draft === true || j.prerelease === true) return null;
    const v = String(j.tag_name || j.version || '').replace(/^v/, '');
    return isStrictReleaseVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/** 每 15 分钟 Cron 钩子：单次最多推进 3 个有界步骤以在上传会话过期前完成更新，空闲时满 6 小时检查新版 */
export async function scheduledCfUpdate(env: Env, currentVersion: string, nowMs: number, opts: CfUpdateOptions = {}): Promise<void> {
  if ((env.RUNTIME ?? 'cloudflare') !== 'cloudflare') return;
  if (env.BASE_PATH && env.BASE_PATH.trim() && env.BASE_PATH.trim() !== '/') return;
  const cfg = await getConfig(env);
  if (!cfg?.accountId || !cfg.scriptName || !resolveCfToken(env, cfg) || !cfg.autoUpdate) return;
  await scrubStoredTokenIfEnvPresent(env, cfg);

  const stepOpts: CfUpdateOptions = { ...opts, nowMs };
  const advanceBounded = async (budget: number) => {
    for (let i = 0; i < budget; i++) {
      const res = await stepCfUpdate(env, stepOpts);
      if (!res.ok) {
        if (res.status !== 409) console.error('[cf-update] scheduled step failed:', res.error);
        return;
      }
      if (res.done || !res.stepPending) return;
    }
  };

  const stored = await getStoredState(env);
  if (stored?.session && isUpdateActive(stored.state.phase)) {
    const ageMs = nowMs - Date.parse(stored.session.startedAt);
    const renewals = stored.session.renewals ?? 0;
    if (stored.session.trigger === 'auto' && ageMs >= SESSION_MAX_AGE_MS - SESSION_RENEW_BUFFER_MS && renewals < MAX_AUTO_SESSION_RENEWALS) {
      // 上传会话临近过期时重新申请会话：Cloudflare 会对已上传的差异资产自动去重，仅继续剩余文件
      const renewed = await startCfUpdate(
        env,
        { targetVersion: stored.session.targetVersion, currentVersion, trigger: 'auto', forceRenew: true, renewals: renewals + 1 },
        stepOpts,
      );
      if (!renewed.ok) {
        console.error('[cf-update] scheduled session renewal failed:', renewed.error);
        // 若原会话已超过有效期仍续期失败，调用 stepCfUpdate 执行 session_expired 收尾，绝不无限重试
        if (ageMs > SESSION_MAX_AGE_MS) await advanceBounded(1);
        return;
      }
      if (!renewed.done) await advanceBounded(MAX_CRON_STEPS_PER_TICK - 1);
      return;
    }
    await advanceBounded(MAX_CRON_STEPS_PER_TICK);
    return;
  }

  const lastCheck = cfg.lastAutoCheckAt ? Date.parse(cfg.lastAutoCheckAt) : 0;
  if (Number.isFinite(lastCheck) && nowMs - lastCheck < AUTO_CHECK_INTERVAL_MS) return;

  const markChecked = () =>
    updateConfigIfPresent(env, { accountId: cfg.accountId, scriptName: cfg.scriptName }, (cur) => ({
      ...cur,
      lastAutoCheckAt: isoAt(nowMs),
      pendingVersion: undefined,
      pendingVersionFirstSeenAt: undefined,
    }));

  if (!isStrictReleaseVersion(currentVersion)) {
    await markChecked();
    return;
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const releaseBase = opts.releaseUrl ?? `https://github.com/${RELEASE_REPO}/releases`;
  const latest = await fetchLatestReleaseVersion(fetchFn, releaseBase).catch(() => null);
  if (!latest || !isNewer(latest, currentVersion) || cfg.skippedVersion === latest) {
    await markChecked();
    return;
  }

  const started = await startCfUpdate(env, { targetVersion: latest, currentVersion, trigger: 'auto' }, stepOpts);
  if (!started.ok) {
    // 刚发版且清单尚在构建上传中（404）：按首次见到该版本起算最多 60 分钟宽限，不写失败状态、不消耗 6 小时冷却；超过 60 分钟恢复正常冷却避免无限重试
    if (started.manifestNotReady) {
      const firstSeenMs = cfg.pendingVersion === latest && cfg.pendingVersionFirstSeenAt ? Date.parse(cfg.pendingVersionFirstSeenAt) : nowMs;
      if (Number.isFinite(firstSeenMs) && nowMs - firstSeenMs < MANIFEST_GRACE_MS) {
        if (cfg.pendingVersion !== latest || !cfg.pendingVersionFirstSeenAt) {
          await updateConfigIfPresent(env, { accountId: cfg.accountId, scriptName: cfg.scriptName }, (cur) => ({
            ...cur,
            pendingVersion: latest,
            pendingVersionFirstSeenAt: isoAt(nowMs),
          }));
        }
        return;
      }
    }
    await markChecked();
    if (started.status !== 409) console.error('[cf-update] scheduled auto-update start failed:', started.error);
    return;
  }
  await markChecked();
  if (!started.done) {
    await advanceBounded(MAX_CRON_STEPS_PER_TICK - 1);
  }
}
