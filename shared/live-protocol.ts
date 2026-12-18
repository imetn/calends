// App 实时同步 v1（docs/sync-api.md「Live updates」）：服务器只发「有变化」的提醒，数据仍走 POST /api/sync/v1/sync。
// 自部署 Docker 用 SSE（worker/live.ts），官方托管用 WebSocket；两端与 App 共用这里的常量、消息形状和判定。
// 改这里的任何值或形状都是协议变更，须同时升 LIVE_PROTOCOL_VERSION。

export const LIVE_PROTOCOL_VERSION = 1;
/** WebSocket 心跳（秒） */
export const LIVE_HEARTBEAT_SEC = 30;
/** SSE 注释心跳（秒）：短于常见反代 60 秒空闲超时 */
export const SSE_HEARTBEAT_SEC = 25;

export type LiveTransport = 'ws' | 'sse';

/** hello 里的 live 字段：没有它就不支持实时提醒，App 在启动、回到前台或手动刷新时拉取 */
export interface LiveCapability {
  v: 1;
  transport: LiveTransport;
  path: string;
}

/** 服务器当前的同步头：与 sync 响应的 cookie 同口径 */
export interface LiveHead {
  gen: string;
  seq: number;
}

export type LiveByeReason = 'revoked' | 'gone' | 'sync_disabled' | 'replaced';

export type LiveServerMessage =
  { t: 'hi'; v: 1; gen: string; seq: number; hb: number } | { t: 'changed'; gen: string; seq: number } | { t: 'bye'; reason: LiveByeReason };

export const LIVE_WS_CLOSE = { NORMAL: 1000, RESTART: 1012, REVOKED: 4401, SYNC_DISABLED: 4409, GONE: 4410, TOO_MANY: 4429 } as const;

/** 收到 hi / changed 时是否要发一次 sync：本地没有 cookie、代际变了、或服务器序号更新 */
export function shouldSyncOnPoke(localCookie: { gen: string; seq: number } | null | undefined, incoming: LiveHead): boolean {
  if (!localCookie) return true;
  if (incoming.gen !== localCookie.gen) return true;
  return incoming.seq > localCookie.seq;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isGen = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const BYE: readonly LiveByeReason[] = ['revoked', 'gone', 'sync_disabled', 'replaced'];

/** 校验 hello.live；不认识的版本或形状一律 null（App 退回按需同步） */
export function parseLiveCapability(raw: unknown): LiveCapability | null {
  if (!isObj(raw) || raw.v !== 1) return null;
  if (raw.transport !== 'ws' && raw.transport !== 'sse') return null;
  if (typeof raw.path !== 'string' || !raw.path.startsWith('/')) return null;
  return { v: 1, transport: raw.transport, path: raw.path };
}

/** 校验一条服务器消息（SSE 的 data 或 WebSocket 文本帧解析后的值）；不认识的一律 null，调用方忽略 */
export function parseLiveServerMessage(raw: unknown): LiveServerMessage | null {
  if (!isObj(raw)) return null;
  if (raw.t === 'hi') {
    if (raw.v !== 1 || !isGen(raw.gen) || !isSeq(raw.seq) || typeof raw.hb !== 'number' || !(raw.hb > 0)) return null;
    return { t: 'hi', v: 1, gen: raw.gen, seq: raw.seq, hb: raw.hb };
  }
  if (raw.t === 'changed') {
    if (!isGen(raw.gen) || !isSeq(raw.seq)) return null;
    return { t: 'changed', gen: raw.gen, seq: raw.seq };
  }
  if (raw.t === 'bye') {
    if (!BYE.includes(raw.reason as LiveByeReason)) return null;
    return { t: 'bye', reason: raw.reason as LiveByeReason };
  }
  return null;
}
