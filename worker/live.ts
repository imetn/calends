// App 实时同步提醒（docs/sync-api.md「Live updates」，协议见 shared/live-protocol.ts）。
// readHead 读同步头，托管与自部署共用。LiveHub 是 Docker / Node 单进程里的 SSE 订阅表：只发「有变化」，数据仍由 App 走 POST sync 拉取。
// Cloudflare Workers 没有跨请求的进程内存，不挂 LiveHub，hello 也不声明 live，App 照常轮询。
import { SSE_HEARTBEAT_SEC, type LiveByeReason, type LiveHead } from '../shared/live-protocol.ts';
import type { Env } from './env.ts';
import { syncEnabled } from './sync-mode.ts';

/**
 * 当前同步头 { gen, seq }，与 sync 响应的 cookie 同口径。同步休眠（mode = off）、表或代际缺失时为 null。
 * 一条语句读 sync_meta 与 sync_head，同一份快照；不开写事务，1 秒一次的兜底检查也不抢锁。
 */
export async function readHead(env: Env): Promise<LiveHead | null> {
  let row: { gen: string | null; mode: string | null; seq: number | null } | null;
  try {
    row = await env.DB.prepare(
      "SELECT (SELECT value FROM sync_meta WHERE key = 'generation') AS gen, (SELECT value FROM sync_meta WHERE key = 'mode') AS mode, (SELECT seq FROM sync_head) AS seq",
    ).first();
  } catch (e) {
    // 还没迁移出同步表的库：等同休眠
    if (e instanceof Error && /no such table/i.test(e.message)) return null;
    throw e;
  }
  if (!row || !syncEnabled(row.mode ?? undefined) || !row.gen || row.seq == null) return null;
  return { gen: row.gen, seq: Number(row.seq) };
}

export interface LiveSubscriber {
  id: number;
  tokenId?: string;
  installId?: string;
  send(event: string, payload: unknown): void;
  /** 带 reason 时先发 bye 再关流；不带只关流（进程停止），App 照常重连 */
  close(reason?: LiveByeReason): void;
}

export interface LiveHubOptions {
  /** 并发订阅上限，超出回 429；单进程 Docker 默认 64 */
  max?: number;
  /** SSE 注释心跳间隔（毫秒），默认 SSE_HEARTBEAT_SEC 秒 */
  heartbeatMs?: number;
  /** 有订阅时的兜底检查间隔（毫秒），默认 1 秒 */
  pollMs?: number;
}

export interface LiveNotifyOptions {
  /** 只有 POST /api/sync/v1/sync 传：发起这次同步的安装已经从响应里拿到了新数据，不再提醒它 */
  excludeInstallId?: string;
  /** 该同步响应交付到的 cookie；新头超出它（并发的别处写入）时仍提醒发起方，不漏掉别处的变化 */
  upTo?: LiveHead;
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store, no-transform',
  'x-accel-buffering': 'no',
  connection: 'keep-alive',
};
/** 对方不读也不断开时积压的消息条数上限，超过就断开它，内存不随一个卡住的连接增长 */
const MAX_BACKLOG = 256;

const timer = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  // Node 下不让定时器拖住进程退出（测试、停止时）
  (t as unknown as { unref?: () => void }).unref?.();
  return t;
};

export class LiveHub {
  readonly max: number;
  private readonly heartbeatMs: number;
  private readonly pollMs: number;
  private readonly subs = new Map<number, LiveSubscriber>();
  private readonly revoked = new Set<string>();
  private nextId = 1;
  /** 最近一次广播（或第一个订阅建立时）的头；与它不同才发 changed */
  private last: LiveHead | null = null;
  private env: Env | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  /** 检查串行执行：并发写入的检查不会重复广播或乱序 */
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: LiveHubOptions = {}) {
    this.max = opts.max ?? 64;
    this.heartbeatMs = opts.heartbeatMs ?? SSE_HEARTBEAT_SEC * 1000;
    this.pollMs = opts.pollMs ?? 1000;
  }

  get size(): number {
    return this.subs.size;
  }

  /** 建立一条 SSE 订阅：立即发 hi（当前头），之后按变化发 changed，每 25 秒一行注释心跳。调用方已验过同步令牌 */
  async subscribe(req: Request, env: Env, opts: { tokenId?: string; installId?: string; signal?: AbortSignal } = {}): Promise<Response> {
    const head = await readHead(env);
    if (!head) return Response.json({ error: 'sync_disabled', code: 'sync_disabled' }, { status: 409, headers: { 'cache-control': 'no-store' } });
    const signals = [req.signal, opts.signal].filter((s): s is AbortSignal => !!s);
    if (signals.some((s) => s.aborted)) return new Response(null, { status: 499 });
    // 同一令牌下同一安装的新连接顶替旧连接（App 重连时旧连接可能还没断开）
    if (opts.installId) for (const s of this.subs.values()) if (s.installId === opts.installId && s.tokenId === opts.tokenId) s.close('replaced');
    if (this.subs.size >= this.max)
      return Response.json({ error: 'too_many', code: 'too_many' }, { status: 429, headers: { 'cache-control': 'no-store', 'retry-after': '30' } });

    const id = this.nextId++;
    const enc = new TextEncoder();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    let done = false;
    let beat: ReturnType<typeof setInterval> | null = null;
    const onAbort = () => sub.close();
    const cleanup = () => {
      if (done) return;
      done = true;
      if (beat) clearInterval(beat);
      for (const s of signals) s.removeEventListener('abort', onAbort);
      this.subs.delete(id);
      this.idle();
    };
    const write = (text: string) => {
      if (done) return;
      try {
        ctrl.enqueue(enc.encode(text));
        if ((ctrl.desiredSize ?? 0) < -MAX_BACKLOG) {
          cleanup();
          ctrl.error(new Error('live subscriber backlog'));
        }
      } catch {
        cleanup();
      }
    };
    const sub: LiveSubscriber = {
      id,
      ...(opts.tokenId !== undefined ? { tokenId: opts.tokenId } : {}),
      ...(opts.installId !== undefined ? { installId: opts.installId } : {}),
      send: (event, payload) => write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`),
      close: (reason) => {
        if (done) return;
        if (reason) sub.send('bye', { t: 'bye', reason });
        cleanup();
        try {
          ctrl.close();
        } catch {
          // 对方已取消读取
        }
      },
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        ctrl = c;
      },
      cancel: () => cleanup(),
    });
    for (const s of signals) s.addEventListener('abort', onAbort, { once: true });

    // 第一个订阅以它的 hi 为基准；已有订阅时保留旧基准，不吞掉还没广播给它们的变化
    if (!this.subs.size) this.last = head;
    this.subs.set(id, sub);
    this.env = env;
    if (!this.poll)
      this.poll = timer(() => {
        if (this.env) this.notifyIfChanged(this.env).catch((e) => console.error('[live]', e));
      }, this.pollMs);
    sub.send('hi', { t: 'hi', v: 1, gen: head.gen, seq: head.seq, hb: SSE_HEARTBEAT_SEC });
    beat = timer(() => write(': ping\n\n'), this.heartbeatMs);
    // 鉴权到登记之间令牌可能刚被吊销（closeByToken 当时还找不到这条连接）：登记后按已吊销记录再核对一次
    if (opts.tokenId !== undefined && this.revoked.has(opts.tokenId)) sub.close('revoked');
    return new Response(stream, { headers: SSE_HEADERS });
  }

  /**
   * 写入之后调用：读同步头，与上次广播不同就向所有订阅发 changed（excludeInstallId 除外）。同步已停用则全部 bye sync_disabled。
   * 没有订阅时不读库。另有 1 秒兜底检查，以后新增的写入路径不调用这里也不会漏。
   */
  notifyIfChanged(env: Env, opts: LiveNotifyOptions = {}): Promise<void> {
    const run = this.queue.then(() => this.check(env, opts));
    this.queue = run.catch(() => {});
    return run;
  }

  private async check(env: Env, opts: LiveNotifyOptions): Promise<void> {
    if (!this.subs.size) return;
    const head = await readHead(env);
    if (!this.subs.size) return;
    if (!head) return this.closeAll('sync_disabled');
    const last = this.last;
    if (last && last.gen === head.gen && last.seq === head.seq) return;
    this.last = head;
    const covered = !opts.upTo || (opts.upTo.gen === head.gen && head.seq <= opts.upTo.seq);
    const skip = opts.excludeInstallId && covered ? opts.excludeInstallId : undefined;
    const msg = { t: 'changed', gen: head.gen, seq: head.seq };
    for (const s of this.subs.values()) if (skip === undefined || s.installId !== skip) s.send('changed', msg);
  }

  /** 吊销令牌：该令牌的所有连接 bye revoked 后关闭 */
  closeByToken(tokenId: string, reason: LiveByeReason): void {
    if (reason === 'revoked') {
      // 吊销的令牌不会再通过鉴权，只需记住最近的一批覆盖「已鉴权、未登记」的窗口
      this.revoked.add(tokenId);
      if (this.revoked.size > 256) this.revoked.delete(this.revoked.values().next().value as string);
    }
    for (const s of this.subs.values()) if (s.tokenId === tokenId) s.close(reason);
  }

  /** 全部关闭：同步停用、灾备等带 reason（先发 bye）；进程停止不带，App 照常重连 */
  closeAll(reason?: LiveByeReason): void {
    for (const s of this.subs.values()) s.close(reason);
  }

  private idle(): void {
    if (this.subs.size) return;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.env = null;
  }
}

/** Docker / Node 自部署的进程内单例（env.RUNTIME 为 node / installer 时使用）；Cloudflare 上不用 */
export const dockerLiveHub = new LiveHub();
