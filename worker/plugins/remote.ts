// Tier 3 远程协议：宿主按插件清单里的端点发起 HTTPS 请求，全部经插件严格档出站（worker/egress.ts egressPlugin），
// 每个请求带 HMAC-SHA256 签名，密钥是用户在插件配置里亲手填的 signingSecret（只写密钥，安装包不能预设，未填就不调用）。
// 远端返回的一切都按宿主规则重新校验：汇率与内置参考偏差超过 15% 拒收、绝不覆盖已有的历史汇率；
// 备份存储只经手 sealBackup 之后的密文；导入解析只产出 ImportSource 预览，由原生导入页确认后才写入。
import { todayIn } from '../../shared/billing.ts';
import { isEncryptedBackup } from '../../shared/backup-crypto.ts';
import type { ImportRow, ImportSource } from '../../shared/import-ledger.ts';
import { isDay, type RemoteHook } from '../../shared/plugin-contract.ts';
import type { Cycle } from '../../shared/types.ts';
import type { Env } from '../env.ts';
import { EgressCircuitBreaker, egressPlugin } from '../egress.ts';
import { HttpError } from '../http.ts';
import type { BackupStore } from '../integrations/backup.ts';
import { toMarkdown, toText } from '../integrations/channels.ts';
import type { Digest } from '../notify.ts';
import { getFx, getSettings } from '../store.ts';
import { assertNotRevoked } from './github.ts';
import { canonicalJson, listPlugins, readSecrets, type InstalledPlugin } from './store.ts';
import type { PluginChannel } from './webhook.ts';

/** 签名密钥在 plugin_secrets 里的键名 */
export const SIGNING_SECRET_KEY = 'signingSecret';
/** 远端返回的汇率与内置参考的最大相对偏差 */
export const FX_MAX_DEVIATION = 0.15;
export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_ROWS = 2000;
const REMOTE_TIMEOUT_MS = 10_000;
const REMOTE_MAX_BYTES = 1024 * 1024;

/** 按主机熔断：同一主机连续失败后冷却，所有 Tier 3 钩子共用 */
export const remoteBreaker = new EgressCircuitBreaker({ threshold: 5, cooldownMs: 10 * 60_000 });

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);

export interface SignedHeaders {
  'x-calends-plugin-id': string;
  'x-calends-timestamp': string;
  'x-calends-nonce': string;
  'x-calends-signature': string;
}

/** 签名串：`${timestamp}.${nonce}.${body}`，HMAC-SHA256 后以 sha256=<hex> 放进 X-Calends-Signature */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function signRemoteRequest(
  pluginId: string,
  secret: string,
  body: string,
  now = Date.now(),
  nonce = hex(crypto.getRandomValues(new Uint8Array(16))),
): Promise<SignedHeaders> {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'x-calends-plugin-id': pluginId,
    'x-calends-timestamp': timestamp,
    'x-calends-nonce': nonce,
    'x-calends-signature': `sha256=${await hmacHex(secret, `${timestamp}.${nonce}.${body}`)}`,
  };
}

/** 插件服务器一侧的校验（SDK 里有同样的实现）：时间窗 5 分钟、常量时间比较；防重放需服务器自己记下 nonce */
export async function verifyRemoteSignature(secret: string, headers: Headers, body: string, now = Date.now(), toleranceSec = 300): Promise<boolean> {
  if (!secret) return false;
  const ts = headers.get('x-calends-timestamp') ?? '';
  const nonce = headers.get('x-calends-nonce') ?? '';
  const sig = headers.get('x-calends-signature') ?? '';
  if (!/^\d{1,12}$/.test(ts) || !/^[a-f0-9]{16,64}$/.test(nonce) || !sig.startsWith('sha256=')) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(ts)) > toleranceSec) return false;
  const want = `sha256=${await hmacHex(secret, `${ts}.${nonce}.${body}`)}`;
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** 声明了某个远程钩子、已启用的 Tier 3 插件 */
export const hasRemoteHook = (p: InstalledPlugin, hook: RemoteHook) => p.status === 'enabled' && p.tier === 3 && !!p.manifest.contributes.remote?.[hook];

async function remotePlugin(env: Env, pluginId: string, hook: RemoteHook): Promise<InstalledPlugin> {
  const p = (await listPlugins(env)).plugins.find((x) => x.id === pluginId);
  if (!p) throw bad('plugin not found', 'not_found', 404);
  if (!hasRemoteHook(p, hook)) throw bad(`plugin does not provide ${hook}`, 'hook_unavailable', 409);
  await assertNotRevoked(env, pluginId);
  return p;
}

export interface RemoteCallOptions {
  maxBytes?: number;
  timeoutMs?: number;
  now?: number;
}

/**
 * 调用一次远程钩子：请求体为 {"type":hook,"data":...} 的规范 JSON，签名后经 egressPlugin 发往清单端点。
 * 未配置签名密钥时拒绝调用（不发出任何请求）；非 2xx 或非 JSON 都算失败。
 */
export async function callRemote(env: Env, p: InstalledPlugin, hook: RemoteHook, data: unknown, o: RemoteCallOptions = {}): Promise<unknown> {
  const endpoint = p.manifest.contributes.remote?.[hook]?.endpoint;
  if (!endpoint || !hasRemoteHook(p, hook)) throw bad(`plugin does not provide ${hook}`, 'hook_unavailable', 409);
  const secret = (await readSecrets(env, p.id))[SIGNING_SECRET_KEY];
  if (!secret) throw bad('signing secret is not configured', 'signing_secret_missing', 409);
  const body = canonicalJson({ type: hook, data });
  const headers = { 'content-type': 'application/json', accept: 'application/json', ...(await signRemoteRequest(p.id, secret, body, o.now)) };
  const res = await egressPlugin(endpoint, {
    allowedHosts: p.grantedCaps.egress,
    method: 'POST',
    headers,
    body,
    breaker: remoteBreaker,
    maxBytes: o.maxBytes ?? REMOTE_MAX_BYTES,
    timeoutMs: o.timeoutMs ?? REMOTE_TIMEOUT_MS,
  });
  if (!res.ok) throw bad(`remote returned HTTP ${res.status}`, 'remote_failed', 502);
  try {
    return res.json();
  } catch {
    throw bad('remote returned invalid JSON', 'remote_invalid', 502);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// ---------- fx.provider ----------

export interface PluginFxResult {
  date: string;
  /** 写进了 fx_daily；当天已有汇率时为 false（绝不覆盖） */
  stored: boolean;
  accepted: string[];
  rejected: Array<{ currency: string; reason: 'invalid' | 'no-reference' | 'deviation' }>;
}

/** 远端汇率逐个对照内置参考：非正数、NaN、参考里没有的币种与偏差超过 15% 的一律拒收 */
export function screenFxRates(
  raw: unknown,
  reference: Record<string, number>,
  maxDeviation = FX_MAX_DEVIATION,
): Pick<PluginFxResult, 'accepted' | 'rejected'> & { rates: Record<string, number> } {
  const rates: Record<string, number> = {};
  const rejected: PluginFxResult['rejected'] = [];
  if (!isObj(raw)) return { rates, accepted: [], rejected };
  for (const [ccy, v] of Object.entries(raw)) {
    if (!/^[A-Z]{3}$/.test(ccy) || typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      rejected.push({ currency: ccy.slice(0, 8), reason: 'invalid' });
      continue;
    }
    const ref = Object.hasOwn(reference, ccy) ? reference[ccy] : undefined;
    if (typeof ref !== 'number' || !(ref > 0)) {
      rejected.push({ currency: ccy, reason: 'no-reference' });
      continue;
    }
    if (Math.abs(v / ref - 1) > maxDeviation) {
      rejected.push({ currency: ccy, reason: 'deviation' });
      continue;
    }
    rates[ccy] = v;
  }
  return { rates, accepted: Object.keys(rates).sort(), rejected };
}

export const pluginFxSource = (pluginId: string) => `plugin:${pluginId}`;

/**
 * 从 Tier 3 汇率插件取某一天（默认今天）的汇率（1 USD = x 外币），筛过之后只在这一天还没有历史汇率时写入，来源记为 plugin:<id>。
 */
export async function fetchPluginFxRates(env: Env, pluginId: string, date?: string): Promise<PluginFxResult> {
  const p = await remotePlugin(env, pluginId, 'fxProvider');
  const day = date ?? todayIn((await getSettings(env)).timezone);
  if (!isDay(day)) throw bad('invalid date', 'invalid_request');
  const reply = await callRemote(env, p, 'fxProvider', { base: 'USD', date: day });
  if (!isObj(reply) || (reply.base !== undefined && reply.base !== 'USD')) throw bad('remote returned an invalid rate table', 'remote_invalid', 502);
  const { rates, accepted, rejected } = screenFxRates(reply.rates, (await getFx(env)).rates);
  if (!accepted.length) return { date: day, stored: false, accepted, rejected };
  rates.USD = 1;
  const res = await env.DB.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO NOTHING')
    .bind(day, JSON.stringify(rates), pluginFxSource(pluginId))
    .run();
  return { date: day, stored: !!res.meta?.changes, accepted, rejected };
}

/** 撤回某个插件写入的全部历史汇率；之后由内置汇率源按需补抓 */
export async function rollbackPluginFx(env: Env, pluginId: string): Promise<number> {
  const res = await env.DB.prepare('DELETE FROM fx_daily WHERE source = ?1').bind(pluginFxSource(pluginId)).run();
  return Number(res.meta?.changes ?? 0);
}

// ---------- notify.channel ----------

/** 提醒在模板与远程渠道里可用的字段（与 shared/plugin-contract.ts 的 DIGEST_PLACEHOLDERS 一致）：都是排好的文字，不含账本原始数据 */
export function digestFields(d: Digest, siteUrl: string): Record<string, string> {
  return {
    subject: d.subject,
    title: d.title ?? d.subject,
    intro: d.intro,
    kind: d.kind,
    date: d.date ?? '',
    text: toText(d, siteUrl),
    markdown: toMarkdown(d, siteUrl),
    url: `${siteUrl}/`,
  };
}

/** 远程提醒渠道：只发与声明式 Webhook 相同的提醒字段（已排好的文字），不带任何账本原始数据 */
export async function remotePluginChannels(env: Env, plugins: InstalledPlugin[], only?: string): Promise<PluginChannel[]> {
  const out: PluginChannel[] = [];
  for (const p of plugins) {
    if (!hasRemoteHook(p, 'notifyChannel')) continue;
    const id = `plugin:${p.id}:remote`;
    if (only && only !== id) continue;
    const secrets = await readSecrets(env, p.id).catch((e) => void console.error('[plugins:remote]', p.id, e));
    if (!secrets?.[SIGNING_SECRET_KEY]) continue;
    out.push({
      id,
      name: `${p.manifest.name}: ${p.manifest.contributes.remote!.notifyChannel!.name}`,
      async send(d: Digest) {
        await callRemote(env, p, 'notifyChannel', { digest: digestFields(d, env.SITE_URL ?? '') }, { maxBytes: 64 * 1024 });
      },
    });
  }
  return out;
}

// ---------- backup.store ----------

const BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const B64_RE = /^[A-Za-z0-9+/]+=*$/;
const ENCRYPTED_ENVELOPE_KEYS = new Set(['format', 'version', 'kdf', 'cipher', 'compression', 'iv', 'data']);

/** 完整校验 sealBackup 产出的密文信封，拒绝伪造格式字段或混入明文键的对象 */
function isValidEncryptedEnvelope(raw: unknown): boolean {
  if (!isEncryptedBackup(raw) || !isObj(raw)) return false;
  for (const k of Object.keys(raw)) if (!ENCRYPTED_ENVELOPE_KEYS.has(k)) return false;
  if (raw.version !== 1 || raw.cipher !== 'AES-256-GCM' || raw.compression !== 'gzip') return false;
  const kdf = raw.kdf as Record<string, unknown> | undefined;
  if (!isObj(kdf) || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') return false;
  if (!Number.isInteger(kdf.iterations) || (kdf.iterations as number) < 100_000 || (kdf.iterations as number) > 2_000_000) return false;
  if (typeof kdf.salt !== 'string' || kdf.salt.length < 16 || kdf.salt.length > 64 || !B64_RE.test(kdf.salt)) return false;
  if (typeof raw.iv !== 'string' || raw.iv.length !== 16 || !B64_RE.test(raw.iv)) return false;
  if (typeof raw.data !== 'string' || raw.data.length < 24 || !B64_RE.test(raw.data)) return false;
  return true;
}

/**
 * 第三方插件提供的备份位置：只接受 sealBackup 产出的完整密文信封（格式不符直接拒绝，不发出请求），
 * 列表只认合法文件名。autobackup.ts 对这种目标强制不带插件密钥。
 */
export function remoteBackupStore(env: Env, pluginId: string): BackupStore {
  const plugin = () => remotePlugin(env, pluginId, 'backupStore');
  return {
    async put(name, sealed) {
      if (!BACKUP_NAME_RE.test(name)) throw bad('invalid backup name', 'invalid_request');
      let parsed: unknown;
      try {
        parsed = JSON.parse(sealed);
      } catch {
        parsed = undefined;
      }
      if (!isValidEncryptedEnvelope(parsed)) throw bad('only encrypted backups may leave the server', 'plaintext_backup_refused');
      await callRemote(env, await plugin(), 'backupStore', { op: 'put', name, sealed }, { maxBytes: 16 * 1024, timeoutMs: 30_000 });
      return `plugin:${pluginId}/${name}`;
    },
    async list() {
      const reply = await callRemote(env, await plugin(), 'backupStore', { op: 'list' }, { maxBytes: 256 * 1024 });
      const names = isObj(reply) && Array.isArray(reply.names) ? reply.names : [];
      return names.filter((n): n is string => typeof n === 'string' && BACKUP_NAME_RE.test(n)).slice(0, 5000);
    },
    async remove(name) {
      if (!BACKUP_NAME_RE.test(name)) throw bad('invalid backup name', 'invalid_request');
      await callRemote(env, await plugin(), 'backupStore', { op: 'delete', name }, { maxBytes: 16 * 1024 });
    },
  };
}

// ---------- importer.parser ----------

const STATUSES: ReadonlySet<string> = new Set(['active', 'trial', 'paused', 'cancelled', 'terminated']);
const UNITS: ReadonlySet<string> = new Set(['day', 'week', 'month', 'year', 'lifetime']);
const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max && !/[\0\r]/.test(v) ? v : undefined);
const webUrl = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || v.length > 2048) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? v : undefined;
  } catch {
    return undefined;
  }
};

/** 远端解析结果按 ImportSource 白名单逐字段重建：未知字段丢弃，不合格的行整行拒收 */
export function toImportSource(raw: unknown): { source: ImportSource; rejected: number } {
  const rows: ImportRow[] = [];
  let rejected = 0;
  const list = isObj(raw) && Array.isArray(raw.rows) ? raw.rows.slice(0, IMPORT_MAX_ROWS) : [];
  if (isObj(raw) && Array.isArray(raw.rows) && raw.rows.length > IMPORT_MAX_ROWS) rejected += raw.rows.length - IMPORT_MAX_ROWS;
  const keys = new Set<string>();
  for (const [i, r] of list.entries()) {
    if (!isObj(r)) {
      rejected++;
      continue;
    }
    const name = text(r.name, 200)?.trim();
    const price = r.price;
    const key = text(r.key, 100) ?? `row-${i + 1}`;
    if (!name || typeof price !== 'number' || !Number.isFinite(price) || price < 0 || keys.has(key)) {
      rejected++;
      continue;
    }
    keys.add(key);
    const row: ImportRow = {
      key,
      name,
      price,
      inactive: r.inactive === true,
      manual: r.manual === true,
      category: text(r.category, 60)?.trim() ?? '',
    };
    if (typeof r.currency === 'string' && /^[A-Z]{3}$/.test(r.currency)) row.currency = r.currency;
    if (
      isObj(r.cycle) &&
      UNITS.has(r.cycle.unit as string) &&
      Number.isInteger(r.cycle.every) &&
      (r.cycle.every as number) >= 1 &&
      (r.cycle.every as number) <= 120
    )
      row.cycle = { unit: r.cycle.unit as Cycle['unit'], every: r.cycle.every as number };
    for (const k of ['start', 'nextDue', 'end'] as const) if (isDay(r[k])) row[k] = r[k] as string;
    if (typeof r.status === 'string' && STATUSES.has(r.status)) row.status = r.status as ImportRow['status'];
    const notes = text(r.notes, 2000);
    if (notes) row.notes = notes;
    const method = text(r.method, 60);
    if (method) row.method = method;
    const account = text(r.account, 200);
    if (account) row.account = account;
    const region = typeof r.region === 'string' && /^[A-Z]{2}$/.test(r.region) ? r.region : undefined;
    if (region) row.region = region;
    if (Array.isArray(r.tags)) row.tags = r.tags.filter((x): x is string => typeof x === 'string' && x.length <= 40).slice(0, 20);
    const url = webUrl(r.url);
    if (url) row.url = url;
    if (Number.isInteger(r.remindDays) && (r.remindDays as number) >= 0 && (r.remindDays as number) <= 365) row.remindDays = r.remindDays as number;
    const user = text(r.user, 100);
    if (user) row.user = user;
    rows.push(row);
  }
  const users = (isObj(raw) && Array.isArray(raw.users) ? raw.users : [])
    .filter((u): u is { id: string; name: string } => isObj(u) && !!text(u.id, 100) && !!text(u.name, 100))
    .slice(0, 50)
    .map((u) => ({ id: u.id, name: u.name }));
  // 插件不能声称自己的来源带完整计费历史：导入日之前的推算扣款一律按外部账本处理
  return { source: { rows, users }, rejected };
}

/** 把上传的文本交给 Tier 3 解析插件，返回原生导入页可直接预览的 ImportSource；不写库 */
export async function parsePluginImport(env: Env, pluginId: string, input: unknown): Promise<{ source: ImportSource; rejected: number }> {
  if (typeof input !== 'string' || !input) throw bad('nothing to import', 'invalid_request');
  if (enc.encode(input).byteLength > IMPORT_MAX_BYTES) throw bad('import file too large', 'too_large', 413);
  const p = await remotePlugin(env, pluginId, 'importerParser');
  return toImportSource(await callRemote(env, p, 'importerParser', { text: input }, { maxBytes: 4 * 1024 * 1024, timeoutMs: 20_000 }));
}
