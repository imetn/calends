// 出站网关，分两档：
// 一方档 egressFirstParty：用户亲手配置的目的地（通知渠道、S3、WebDAV）。保持现有行为：允许 http、局域网地址、
//   非标端口与大响应（Docker 自托管常把 ntfy、Bark、WebDAV 放在内网），只额外拦请求头里的换行注入并补默认超时。
// 插件档 egressPlugin：第三方插件的一切出站（安装源、Registry、资源下载、声明式 Webhook、远程调用）。
//   只许公网 https 且主机在精确白名单内，逐跳手动跟随重定向并复查，限响应体字节数、限时，并按主机熔断。
// 地址检查只看字面量（IP、localhost、内网后缀）；域名解析到内网由运行时网络层兜底：Docker 版可在系统层固定 DNS，
// Cloudflare Workers 依赖平台本身不能访问私网。
import { isPublicHttpsUrl } from './url-guard.ts';

/** 插件与插件源的地址比核心更严：家用网络常见后缀也不许。核心的图标代理照旧放行，自托管用户可能把图标放在 .lan 上 */
const HOME_NETWORK = /\.(lan|home|arpa)$/i;
export const isPluginUrl = (raw: string) => isPublicHttpsUrl(raw) && !HOME_NETWORK.test(new URL(raw).hostname.replace(/\.+$/, ''));

export type EgressErrorCode =
  | 'blocked-url'
  | 'host-not-allowed'
  | 'bad-header'
  | 'bad-method'
  | 'redirect-blocked'
  | 'too-many-redirects'
  | 'too-large'
  | 'timeout'
  | 'circuit-open'
  | 'network';

export class EgressError extends Error {
  readonly code: EgressErrorCode;
  constructor(code: EgressErrorCode, message: string = code) {
    super(message);
    this.name = 'EgressError';
    this.code = code;
  }
}

// ---------- 请求头 ----------

const hasLineBreak = (s: string) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0a || c === 0x0d || c === 0x00) return true;
  }
  return false;
};

/** 请求头的名或值带 CR / LF / NUL 时抛错：这类字符能把一个头拆成多个，甚至伪造请求体 */
export function assertSafeHeaders(headers: HeadersInit | undefined): void {
  if (!headers) return;
  const pairs: Array<[string, string]> =
    headers instanceof Headers ? [...headers.entries()] : Array.isArray(headers) ? headers.map(([k, v]) => [String(k), String(v)]) : Object.entries(headers);
  for (const [k, v] of pairs) if (hasLineBreak(k) || hasLineBreak(String(v))) throw new EgressError('bad-header', `invalid header ${JSON.stringify(k)}`);
}

const timeoutSignal = (ms: number): AbortSignal | undefined =>
  typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;

// ---------- 一方档 ----------

export const FIRST_PARTY_TIMEOUT_MS = 15_000;

/**
 * 用户自己配置的目的地。调用方的 init 原样交给 fetch（请求头保持调用方给的形态，跳转、流式响应体、超时都不改），
 * 只在没带 signal 时补一个默认超时。
 */
export async function egressFirstParty(url: string | URL, init: RequestInit = {}, timeoutMs = FIRST_PARTY_TIMEOUT_MS): Promise<Response> {
  assertSafeHeaders(init.headers);
  if (init.signal === undefined) {
    const signal = timeoutSignal(timeoutMs);
    if (signal) init = { ...init, signal };
  }
  return fetch(url, init);
}

// ---------- 熔断 ----------

export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * 按键（通常是主机名）计数的简易熔断：窗口期内连续失败达到阈值后打开，冷却期内直接拒绝；
 * 冷却结束放行一次试探（半开），成功则关闭，失败则重新打开并重新计时。
 */
export class EgressCircuitBreaker {
  private readonly entries = new Map<string, { failures: number; windowStart: number; openedAt?: number; probing?: boolean }>();
  readonly threshold: number;
  readonly cooldownMs: number;
  readonly windowMs: number;
  private readonly now: () => number;

  constructor(o: { threshold?: number; cooldownMs?: number; windowMs?: number; now?: () => number } = {}) {
    this.threshold = Math.max(1, o.threshold ?? 5);
    this.cooldownMs = Math.max(0, o.cooldownMs ?? 60_000);
    this.windowMs = Math.max(1_000, o.windowMs ?? 300_000);
    this.now = o.now ?? Date.now;
  }

  state(key: string): CircuitState {
    const e = this.entries.get(key);
    if (e?.openedAt === undefined) return 'closed';
    return this.now() - e.openedAt >= this.cooldownMs ? 'half-open' : 'open';
  }

  /** 是否放行这一次请求；半开时只放行一个试探请求 */
  acquire(key: string): boolean {
    const st = this.state(key);
    if (st === 'closed') return true;
    if (st === 'open') return false;
    const e = this.entries.get(key)!;
    if (e.probing) return false;
    e.probing = true;
    return true;
  }

  success(key: string): void {
    this.entries.delete(key);
  }

  /** 请求没能得出远端好坏（地址或跳转被策略拦下、响应过大）：不计成败，只释放半开试探名额 */
  release(key: string): void {
    const e = this.entries.get(key);
    if (e) e.probing = false;
  }

  failure(key: string): void {
    const t = this.now();
    const prev = this.entries.get(key);
    const expired = prev && prev.openedAt === undefined && t - prev.windowStart > this.windowMs;
    const e = !prev || expired ? { failures: 0, windowStart: t } : prev;
    e.failures++;
    e.probing = false;
    if (e.openedAt !== undefined || e.failures >= this.threshold) e.openedAt = t;
    this.entries.set(key, e);
  }
}

// ---------- 插件档 ----------

export const PLUGIN_EGRESS_DEFAULTS = { maxRedirects: 3, maxBytes: 1024 * 1024, timeoutMs: 10_000 } as const;

export interface PluginEgressOptions {
  /** 允许访问的主机：精确匹配，可写 host 或 https://host */
  allowedHosts: readonly string[];
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer> | ArrayBuffer | null;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** 允许跳到白名单内的另一个主机；缺省只允许同主机跳转 */
  allowCrossHostRedirect?: boolean;
  breaker?: EgressCircuitBreaker;
  /** 测试注入；缺省用全局 fetch */
  fetch?: typeof fetch;
}

export interface EgressResult {
  status: number;
  ok: boolean;
  headers: Headers;
  /** 最后一跳的地址 */
  url: string;
  redirected: boolean;
  bytes: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
}

const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** 跨主机重定向时只保留安全请求头白名单，剥离 Authorization / Cookie / X-Api-Key 等一切自定义凭据头 */
const CROSS_HOST_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'user-agent',
  'cache-control',
  'if-none-match',
  'if-modified-since',
]);
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

const keepHeaders = (h: Record<string, string>, allowed: ReadonlySet<string>) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (allowed.has(k.toLowerCase())) out[k] = v;
  return out;
};

const hostOf = (entry: string) => {
  const raw = entry.trim().toLowerCase();
  if (!raw.includes('://')) return raw.replace(/\.+$/, '');
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.port && (u.pathname === '/' || u.pathname === '') ? u.hostname.replace(/\.+$/, '') : '';
  } catch {
    return '';
  }
};

/** 这一跳是否允许：公网 https、默认端口、不带账号密码、主机在白名单里 */
function checkHop(raw: string, allowed: ReadonlySet<string>): URL {
  if (!isPluginUrl(raw)) throw new EgressError('blocked-url', 'only public https destinations are allowed');
  const u = new URL(raw);
  if (u.port || u.username || u.password) throw new EgressError('blocked-url', 'custom ports and credentials in URLs are not allowed');
  const host = u.hostname.replace(/\.+$/, '').toLowerCase();
  if (!allowed.has(host)) throw new EgressError('host-not-allowed', `host ${host} is not in the allow list`);
  return u;
}

const dropHeaders = (h: Record<string, string>, names: readonly string[]) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (!names.includes(k.toLowerCase())) out[k] = v;
  return out;
};

/** 边读边计数；超过上限立即取消响应体并抛错，不等它读完 */
async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new EgressError('too-large', `response exceeds ${max} bytes`);
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new EgressError('too-large', `response exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * 第三方插件的出站请求。重定向逐跳手动处理并复查地址：
 * 301 / 302 把 POST 改成 GET，303 把 HEAD 以外的方法改成 GET，改写时丢弃请求体、内容类请求头与凭据头；
 * 307 / 308 保留方法与请求体。跨主机跳转缺省拒绝，允许时也会去掉凭据头。
 * 网络错误、超时与 5xx 计入熔断，地址或请求头不合规的请求不发出、也不计入。
 */
export async function egressPlugin(url: string, o: PluginEgressOptions): Promise<EgressResult> {
  const allowed = new Set(o.allowedHosts.map(hostOf).filter(Boolean));
  const maxRedirects = o.maxRedirects ?? PLUGIN_EGRESS_DEFAULTS.maxRedirects;
  const maxBytes = o.maxBytes ?? PLUGIN_EGRESS_DEFAULTS.maxBytes;
  const timeoutMs = o.timeoutMs ?? PLUGIN_EGRESS_DEFAULTS.timeoutMs;
  const doFetch = o.fetch ?? fetch;
  let headers: Record<string, string> = { ...o.headers };
  assertSafeHeaders(headers);
  let method = (o.method ?? 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) throw new EgressError('bad-method', `method ${method} is not allowed`);
  let body = o.body ?? null;
  let current = checkHop(url, allowed);
  const origin = current.hostname;
  const key = origin;
  if (o.breaker && !o.breaker.acquire(key)) throw new EgressError('circuit-open', `circuit open for ${key}`);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      let res: Response;
      try {
        res = await doFetch(current.href, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? null : body,
          redirect: 'manual',
          signal: ctrl.signal,
        });
      } catch (e) {
        throw ctrl.signal.aborted
          ? new EgressError('timeout', `request timed out after ${timeoutMs} ms`)
          : new EgressError('network', e instanceof Error ? e.message : String(e));
      }
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) {
        let bytes: Uint8Array;
        try {
          bytes = await readLimited(res, maxBytes);
        } catch (e) {
          if (e instanceof EgressError) throw e;
          throw ctrl.signal.aborted ? new EgressError('timeout', `request timed out after ${timeoutMs} ms`) : new EgressError('network', String(e));
        }
        if (res.status >= 500) o.breaker?.failure(key);
        else o.breaker?.success(key);
        const text = () => new TextDecoder().decode(bytes);
        return {
          status: res.status,
          ok: res.ok,
          headers: res.headers,
          url: current.href,
          redirected: hop > 0,
          bytes,
          text,
          json: <T>() => JSON.parse(text()) as T,
        };
      }
      void res.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) throw new EgressError('too-many-redirects', `more than ${maxRedirects} redirects`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new EgressError('redirect-blocked', 'invalid redirect location');
      }
      try {
        next = checkHop(next.href, allowed);
      } catch (e) {
        throw new EgressError('redirect-blocked', e instanceof Error ? e.message : String(e));
      }
      const crossHost = next.hostname !== current.hostname;
      if (crossHost && !o.allowCrossHostRedirect) throw new EgressError('redirect-blocked', `cross-host redirect to ${next.hostname}`);
      const rewrite = ((res.status === 301 || res.status === 302) && method === 'POST') || (res.status === 303 && method !== 'GET' && method !== 'HEAD');
      if (crossHost) {
        headers = keepHeaders(headers, CROSS_HOST_SAFE_HEADERS);
        if (rewrite) {
          method = 'GET';
          body = null;
        }
      } else if (rewrite) {
        method = 'GET';
        body = null;
        headers = dropHeaders(headers, [...BODY_HEADERS, ...SENSITIVE_HEADERS]);
      }
      current = next;
    }
  } catch (e) {
    if (e instanceof EgressError && (e.code === 'network' || e.code === 'timeout')) o.breaker?.failure(key);
    else o.breaker?.release(key);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
