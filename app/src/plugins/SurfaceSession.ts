// 插件会话的宿主端（协议见 ARCHITECTURE 的插件段落）：一个插件一个会话 Worker（PluginSession），
// 一个界面一个实例（SurfaceInstance），全局最多 4 个会话（SessionPool）。
// 这里不碰 DOM：连接方式与时钟都是注入的，node 测试拿真实引导脚本跑同一套逻辑。
import { parseUITree, UI_LIMITS, type UINode } from '../../../shared/plugin-ui.ts';
import { autoAmounts, fieldId, fieldsOf, formNode, FormState, walkNodes, type Draft, type FieldRef } from './form-state.ts';

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** 32 位随机数：看门狗的 ping 号，猜不到就伪造不了 pong */
  random(): number;
}
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  random: () => crypto.getRandomValues(new Uint32Array(1))[0],
};

export interface WorkerLink {
  post(msg: Record<string, unknown>): void;
  end(): void;
  /** 实际用上的宿主级别：sandbox-blob / sandbox-data / worker-host */
  level: string;
}
export interface CallContext {
  pluginId: string;
  iid: string;
  method: string;
  signal: AbortSignal;
}
export type CallHandler = (args: unknown, cx: CallContext) => unknown;
export interface PluginHost {
  pluginId: string;
  connect(sid: string, onMessage: (msg: unknown) => void): Promise<WorkerLink>;
  handlers: Record<string, CallHandler>;
}
export interface SurfaceContext {
  today: string;
  locale: string;
  compact: boolean;
  readonly: boolean;
  slot: string;
}
export interface OpenOptions {
  surface: string;
  params: Record<string, unknown>;
  ctx: SurfaceContext;
  /** 整页与弹窗优先于局部块 */
  priority?: 'page' | 'section';
  visible?: boolean;
  /** 币种字段没有值时显示并提交的币种 */
  baseCurrency?: string;
  /** 插件自己调 api.close(value) 时 */
  onClose?: (value: unknown) => void;
}
export type InvalidateReason = 'ledger' | 'plugin' | 'day' | 'locale';
export type NoticeCode = 'submit_timeout' | 'submit_changed' | 'reload_failed' | 'handler_failed';
export type EventStatus = 'ok' | 'error' | 'stale' | 'busy' | 'aborted';
export interface Snapshot {
  status: 'queued' | 'loading' | 'ready' | 'error';
  error?: string;
  tree: UINode | null;
  /** 宿主自己的画面序号（跨 Worker 重建单调递增），渲染提交后回传给 committed */
  rev: number;
  busy: ReadonlySet<string>;
  /** 提案结果未知：锁住表单，禁止重提 */
  locked: boolean;
  notice?: { code: NoticeCode; seq: number };
}

/** 只挂在事件 api 上、要带一次性许可的方法 */
const SENSITIVE = new Set(['propose', 'proposeBatch', 'open', 'openCore', 'close', 'attachReceiptFiles', 'navigate']);
const DATA_WRITES = ['records.put', 'records.delete', 'records.batch', 'kv.set', 'kv.delete'];
/** 不耗许可的方法：读，以及只碰插件自己存储的写（授权在 host-api 里核对） */
const GLOBAL_METHODS = new Set(['records.get', 'records.query', 'kv.get', 'getData', ...DATA_WRITES]);
const WAITS_FOR_USER = new Set(['propose', 'proposeBatch', 'open', 'openCore', 'attachReceiptFiles']);
const PROPOSALS = new Set(['propose', 'proposeBatch']);
export const LIMITS = {
  ackMs: 2000,
  pingEveryMs: 5000,
  pongMs: 2000,
  inFlightMs: 2000,
  submitWaitMs: 2000,
  debounceMs: 120,
  callMs: 15_000,
  /** 每个界面各算各的：一次账本改动会让开着的几层界面同时重载。带点击许可的操作不计 */
  callsPerSecond: 20,
  pendingCalls: 16,
  argsBytes: 65_536,
  permitMs: 15_000,
  sessions: 4,
  treeBytesPerSecond: 2 * 1024 * 1024,
  hiddenMs: 60_000,
  crashes: 3,
  /** 会话活过这么久再出错，不算「连续」 */
  stableMs: 60_000,
} as const;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 没变的子树沿用旧对象：按行 memo 的组件因此不用重画 */
export function shareTree<T>(prev: unknown, next: T): T {
  if (prev === next) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    let same = prev.length === next.length;
    const out = next.map((x, i) => {
      const v = shareTree(prev[i], x);
      if (v !== prev[i]) same = false;
      return v;
    });
    return (same ? prev : out) as T;
  }
  if (!isObject(next) || !isObject(prev)) return next;
  const keys = Object.keys(next);
  let same = keys.length === Object.keys(prev).length;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = shareTree(prev[k], (next as Record<string, unknown>)[k]);
    if (out[k] !== prev[k]) same = false;
  }
  return (same ? prev : out) as T;
}

const NOTHING: ReadonlySet<string> = new Set();
let instanceSeq = 0;

export class SurfaceInstance {
  readonly iid = `i${++instanceSeq}`;
  readonly host: PluginHost;
  readonly options: OpenOptions;
  readonly priority: 'page' | 'section';
  visible: boolean;
  session?: PluginSession;
  closed = false;
  private ctx: OpenOptions['ctx'];
  private readonly pool: SessionPool;
  private readonly listeners = new Set<() => void>();
  private snap: Snapshot = { status: 'loading', tree: null, rev: 0, busy: NOTHING, locked: false };
  private readonly forms = new Map<string, FormState>();
  private readonly busy = new Set<string>();
  private readonly debounce = new Map<string, unknown>();
  /** Worker 这一代的版本号 */
  private received = 0;
  private workerRev = 0;
  private basis: Record<string, number> = {};
  private committedRev = 0;
  private committedWorkerRev = 0;
  private committedTree: UINode | null = null;
  private committedBasis: Record<string, number> = {};
  private readonly commitWaiters = new Set<() => void>();
  private flightTimer?: unknown;
  private stale?: InvalidateReason;
  private noticeSeq = 0;
  private rebuilds = 0;

  constructor(pool: SessionPool, host: PluginHost, options: OpenOptions) {
    this.pool = pool;
    this.host = host;
    this.options = options;
    this.ctx = options.ctx;
    this.priority = options.priority ?? 'page';
    this.visible = options.visible ?? true;
  }

  // ---------- 给渲染器读 ----------
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  getSnapshot = () => this.snap;
  draft(formId: string, ref: FieldRef): Draft {
    return this.forms.get(formId)?.draft(ref);
  }
  fieldError(formId: string, name: string, item?: string): string | undefined {
    return this.forms.get(formId)?.error(name, item);
  }
  isDirty(): boolean {
    return [...this.forms.values()].some((f) => f.dirty);
  }

  private set(patch: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn();
  }
  private setBusy(key: string, on: boolean): void {
    if (on) this.busy.add(key);
    else this.busy.delete(key);
    this.set({ busy: new Set(this.busy) });
  }
  private notice(code: NoticeCode): void {
    this.set({ notice: { code, seq: ++this.noticeSeq } });
  }

  // ---------- 渲染器回报 ----------
  /** React 已把这版画面提交到屏幕 */
  committed(rev: number): void {
    if (rev !== this.snap.rev || rev <= this.committedRev || !this.session) return;
    this.committedRev = rev;
    this.committedTree = this.snap.tree;
    this.committedWorkerRev = this.workerRev;
    this.committedBasis = this.basis;
    this.clearFlight();
    this.session.post({ type: 'committed', iid: this.iid, rev: this.workerRev });
    for (const fn of this.commitWaiters) fn();
  }

  /** 渲染这版时抛错：退回眼前那版 */
  renderFailed(rev: number): void {
    if (rev !== this.snap.rev) return;
    this.clearFlight();
    this.session?.post({ type: 'discarded', iid: this.iid, rev: this.workerRev, reason: 'render' });
    this.workerRev = this.committedWorkerRev;
    this.basis = this.committedBasis;
    if (this.committedTree) this.set({ tree: this.committedTree, rev: this.committedRev });
    else this.set({ tree: null, status: 'error', error: 'render-failed' });
  }

  /** 下一次画面提交（测量用） */
  nextCommit(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.commitWaiters.delete(done);
        resolve();
      };
      this.commitWaiters.add(done);
    });
  }

  // ---------- 用户操作 ----------
  /** 一次点击：busyKey 在处理结束前不重复派发；gesture 为真时发一张敏感操作的一次性许可 */
  press(handler: string, payload: unknown, opts: { busyKey?: string; gesture?: boolean } = {}): Promise<EventStatus> {
    const { busyKey, gesture = true } = opts;
    if (!this.session || !this.committedTree) return Promise.resolve('stale');
    if (busyKey && this.busy.has(busyKey)) return Promise.resolve('busy');
    if (busyKey) this.setBusy(busyKey, true);
    return this.dispatch(handler, payload, gesture, busyKey);
  }

  private dispatch(handler: string, payload: unknown, gesture: boolean, busyKey?: string): Promise<EventStatus> {
    const session = this.session!;
    const forms: Record<string, unknown> = {};
    for (const [id, form] of this.forms) {
      // 组字到一半的值不发
      if (form.composing.size) continue;
      forms[id] = { key: form.key, values: form.values(), formRev: form.rev };
      form.notifiedRev = form.rev;
      this.cancelDebounce(id);
    }
    return session.event(this, { rev: this.committedWorkerRev, handler, payload, forms }, gesture).then((status) => {
      if (busyKey) this.setBusy(busyKey, false);
      return status;
    });
  }

  change(formId: string, ref: FieldRef, value: Draft, opts: { immediate?: boolean } = {}): void {
    const form = this.forms.get(formId);
    if (!form || this.snap.locked) return;
    form.write(ref, value);
    this.set({});
    if (form.composing.size) return;
    this.cancelDebounce(formId);
    if (opts.immediate) this.notify(formId, ref.name, true);
    else
      this.debounce.set(
        formId,
        this.pool.clock.setTimeout(() => this.notify(formId, ref.name, false), LIMITS.debounceMs),
      );
  }

  compose(formId: string, ref: FieldRef, on: boolean): void {
    const form = this.forms.get(formId);
    if (!form) return;
    if (on) {
      form.composing.add(fieldId(ref.name, ref.item));
      this.cancelDebounce(formId);
      return;
    }
    if (!form.composing.delete(fieldId(ref.name, ref.item)) || form.composing.size) return;
    this.cancelDebounce(formId);
    this.debounce.set(
      formId,
      this.pool.clock.setTimeout(() => this.notify(formId, ref.name, false), LIMITS.debounceMs),
    );
  }

  private cancelDebounce(formId: string): void {
    this.pool.clock.clearTimeout(this.debounce.get(formId));
    this.debounce.delete(formId);
  }

  private notify(formId: string, name: string, gesture: boolean): void {
    this.cancelDebounce(formId);
    const form = this.forms.get(formId);
    if (!form || !this.session || !this.committedTree) return;
    const handler = (formNode(this.committedTree, formId)?.onChange as string | undefined) ?? '';
    void this.dispatch(handler, { name, values: form.values(), formRev: form.rev }, gesture);
  }

  /**
   * 提交等于眼前所见：先冲刷未发的变更，等含当前 formRev 的树提交到屏幕再派发；
   * 2 秒等不到、或点击之后值或自动金额又变了，本次取消，须再点一次。
   */
  async submit(formId: string): Promise<'sent' | 'invalid' | 'cancelled' | 'ignored'> {
    const form = this.forms.get(formId);
    const key = `submit:${formId}`;
    const usable = () => !!this.session && !this.closed && this.forms.get(formId) === form;
    if (!form || !usable() || this.snap.locked || this.busy.has(key) || form.composing.size) return 'ignored';
    if (!formNode(this.committedTree, formId)?.onSubmit) return 'ignored';
    if (form.markInvalid(fieldsOf(this.committedTree, formId, this.options.baseCurrency))) {
      this.set({});
      return 'invalid';
    }
    const clicked = form.rev;
    const seen = autoAmounts(this.committedTree, formId);
    this.setBusy(key, true);
    if (form.notifiedRev !== form.rev) this.notify(formId, '', false);
    const fresh = await this.waitFor(() => this.committedBasis[formId] === form.rev, LIMITS.submitWaitMs);
    const handler = formNode(this.committedTree, formId)?.onSubmit as string | undefined;
    const cancel = (code?: NoticeCode) => {
      this.setBusy(key, false);
      if (code) this.notice(code);
      return 'cancelled' as const;
    };
    if (!usable() || !handler || this.snap.locked) return cancel();
    if (!fresh) return cancel('submit_timeout');
    if (form.rev !== clicked || autoAmounts(this.committedTree, formId) !== seen) return cancel('submit_changed');
    const values = form.snapshot(fieldsOf(this.committedTree, formId, this.options.baseCurrency));
    form.submitted();
    void this.dispatch(handler, { values, formRev: form.rev }, true, key);
    return 'sent';
  }

  private waitFor(ready: () => boolean, ms: number): Promise<boolean> {
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        this.pool.clock.clearTimeout(timer);
        this.commitWaiters.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (ready()) finish(true);
        else if (!this.session) finish(false);
      };
      const timer = this.pool.clock.setTimeout(() => finish(false), ms);
      this.commitWaiters.add(check);
    });
  }

  // ---------- 生命周期 ----------
  setVisible(visible: boolean): void {
    if (this.visible === visible || this.closed) return;
    this.visible = visible;
    if (!visible) {
      this.clearFlight();
      this.pool.drain();
      return;
    }
    if (!this.session) {
      if (this.snap.status !== 'error') this.pool.attach(this);
    } else {
      if (this.stale) this.invalidate(this.stale);
      this.armFlight();
    }
  }

  /** 账本、插件数据、日期或语言变了：隐藏时只记下，重新可见再补 */
  invalidate(reason: InvalidateReason, ctx?: OpenOptions['ctx']): void {
    // 跨天、换语言、换布局：以后重建 Worker 也要用新的
    if (ctx) this.ctx = ctx;
    if (!this.session) return;
    if (!this.visible) {
      this.stale = reason;
      return;
    }
    this.stale = undefined;
    this.session.post({ type: 'invalidate', iid: this.iid, reason, ctx: { ...this.ctx, params: this.options.params, surfaceId: this.options.surface } });
  }

  retry(): void {
    if (this.closed) return;
    if (this.session) {
      this.set({ status: this.snap.tree ? 'ready' : 'loading', error: undefined, notice: undefined });
      this.invalidate('plugin');
    } else {
      this.set({ status: 'loading', error: undefined, notice: undefined });
      this.rebuilds = 0;
      this.pool.attach(this);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.busy.clear();
    this.session?.remove(this);
    this.session = undefined;
    for (const fn of this.commitWaiters) fn();
    this.pool.forget(this);
  }

  // ---------- 会话回调 ----------
  attached(session: PluginSession): void {
    this.session = session;
    this.received = 0;
    this.workerRev = 0;
    this.committedWorkerRev = 0;
    this.basis = {};
    this.committedBasis = {};
    this.committedTree = null;
    for (const form of this.forms.values()) {
      form.notifiedRev = -1;
      form.appliedSet = 0;
      form.appliedSaved = 0;
    }
    this.set({ status: 'loading', error: undefined });
    session.post({
      type: 'open',
      iid: this.iid,
      plugin: this.host.pluginId,
      surface: this.options.surface,
      params: this.options.params,
      ctx: { ...this.ctx, params: this.options.params, surfaceId: this.options.surface },
    });
  }

  /** 会话没了：reason 为空表示只是回收，可见时再起 */
  detached(reason?: string): void {
    this.session = undefined;
    this.clearTimers();
    this.busy.clear();
    this.committedTree = null;
    this.set({ tree: null, busy: NOTHING, status: reason ? 'error' : 'queued', error: reason });
    for (const fn of this.commitWaiters) fn();
  }

  queued(): void {
    this.set({ status: 'queued', error: undefined, tree: null });
  }
  failed(code: string): void {
    this.set({ status: 'error', error: code, tree: null });
  }

  /** 返回这棵树是否过得了校验（过不了的会话回 discarded） */
  receive(rev: number, forms: unknown, raw: unknown): boolean {
    if (rev <= this.received) return true;
    this.received = rev;
    const result = parseUITree(raw);
    if (!result.ok) {
      this.pool.log(
        `plugin ${this.host.pluginId} surface ${this.options.surface}: tree rejected ${result.issues.map((i) => `${i.path} ${i.code}`).join('; ')}`,
      );
      if (!this.snap.tree) this.failed('invalid-tree');
      return false;
    }
    if (result.warnings.length)
      this.pool.log(`plugin ${this.host.pluginId} surface ${this.options.surface}: ${result.warnings.map((i) => `${i.path} ${i.code}`).join('; ')}`);
    const tree = shareTree<UINode | null>(this.snap.tree, result.tree);
    this.workerRev = rev;
    this.basis = isObject(forms) ? (forms as Record<string, number>) : {};
    const sync = this.reconcile(tree);
    this.set({ tree, rev: this.snap.rev + 1, status: 'ready', error: undefined });
    this.armFlight();
    for (const id of sync) this.notify(id, '', false);
    return true;
  }

  /** 按新树建表单、收错误与 form.set；返回要重发值的表单 */
  private reconcile(tree: UINode | null): string[] {
    const sync: string[] = [];
    walkNodes(tree, (node) => {
      if (node.type !== 'Form') return;
      const id = node.id as string;
      const key = node.key ?? '';
      let form = this.forms.get(id);
      if (!form || form.key !== key) {
        if (!form && this.forms.size >= UI_LIMITS.forms) return;
        form = new FormState(key, (node.initial as Record<string, never>) ?? {});
        this.forms.set(id, form);
      }
      // 本树依据的版本落后于眼前的值：errors 与 set 整组丢弃
      const current = this.basis[id] === form.rev;
      if (current) form.errors = (node.errors as FormState['errors']) ?? {};
      const set = node.set as { seq: number; values: Record<string, never> } | undefined;
      let resend = form.notifiedRev === -1 && form.rev > 0;
      if (set && set.seq > form.appliedSet) {
        form.appliedSet = set.seq;
        if (current && !form.composing.size && form.applySet(set.values, fieldsOf(tree, id, this.options.baseCurrency))) resend = true;
      }
      const saved = node.saved as number | undefined;
      if (saved && saved > form.appliedSaved) {
        form.appliedSaved = saved;
        if (current) form.savedRev = form.rev;
      }
      if (form.notifiedRev === -1 && form.rev === 0) form.notifiedRev = 0;
      if (resend) sync.push(id);
    });
    return sync;
  }

  private armFlight(): void {
    this.clearFlight();
    if (!this.visible || !this.listeners.size || this.snap.rev === this.committedRev) return;
    // 在途超过 2 s 还没画上：停止等它，换一个新实例（宿主里的表单值保留）
    this.flightTimer = this.pool.clock.setTimeout(() => {
      const session = this.session;
      if (!session) return;
      session.remove(this);
      if (++this.rebuilds >= LIMITS.crashes) {
        this.session = undefined;
        this.failed('stalled');
        return;
      }
      session.add(this);
    }, LIMITS.inFlightMs);
  }
  private clearFlight(): void {
    this.pool.clock.clearTimeout(this.flightTimer);
    this.flightTimer = undefined;
  }
  private clearTimers(): void {
    this.clearFlight();
    for (const id of this.debounce.keys()) this.cancelDebounce(id);
  }

  /** 界面常驻显示锁定原因，不另弹提示 */
  lock(): void {
    this.set({ locked: true });
  }
  reportError(code: string): void {
    if (code === 'load-failed' && this.snap.tree) return this.notice('reload_failed');
    if (code === 'handler-failed') return this.notice('handler_failed');
    this.pool.log(`plugin ${this.host.pluginId} surface ${this.options.surface}: ${code}`);
    if (!this.snap.tree) this.failed(code);
  }
}

interface PendingCall {
  iid: string;
  method: string;
  controller: AbortController;
  timer?: unknown;
}
interface PendingEvent {
  iid: string;
  ack?: unknown;
  resolve: (status: EventStatus) => void;
}

let sessionSeq = 0;

export class PluginSession {
  readonly sid = `s${++sessionSeq}`;
  readonly instances = new Map<string, SurfaceInstance>();
  level = '';
  private readonly pool: SessionPool;
  readonly host: PluginHost;
  private link?: WorkerLink;
  private readonly outbox: Record<string, unknown>[] = [];
  private readonly calls = new Map<string, PendingCall>();
  private readonly events = new Map<string, PendingEvent>();
  /** 还没返回的宿主处理器（含实例已卸载的）：在跑就不回收 Worker */
  private running = 0;
  private readonly permits = new Map<string, { iid: string; until: number; closeOnly?: boolean }>();
  readonly startedAt: number;
  private callStamps: { at: number; by: string }[] = [];
  private eventSeq = 0;
  private dead = false;
  private paused = false;
  private pingTimer?: unknown;
  private pongTimer?: unknown;
  private pingNumber?: number;
  private treeTimers = new Set<unknown>();

  constructor(pool: SessionPool, host: PluginHost) {
    this.pool = pool;
    this.host = host;
    this.startedAt = pool.clock.now();
  }

  start(): void {
    this.host
      .connect(this.sid, (msg) => this.receive(msg))
      .then(
        (link) => {
          if (this.dead) return link.end();
          this.link = link;
          this.level = link.level;
          for (const msg of this.outbox.splice(0)) link.post(msg);
          if (!this.paused) this.schedulePing();
        },
        () => this.terminate('blocked'),
      );
  }

  add(instance: SurfaceInstance): void {
    this.instances.set(instance.iid, instance);
    instance.attached(this);
  }

  /** 实例卸载：派发中的事件按中止结算，它发起的敏感调用中止 */
  remove(instance: SurfaceInstance): void {
    if (!this.instances.delete(instance.iid)) return;
    this.post({ type: 'close', iid: instance.iid });
    for (const [eid, ev] of this.events) if (ev.iid === instance.iid) this.settleEvent(eid, 'aborted');
    for (const [cid, call] of this.calls) {
      if (call.iid !== instance.iid || !SENSITIVE.has(call.method)) continue;
      this.pool.clock.clearTimeout(call.timer);
      this.calls.delete(cid);
      call.controller.abort('closed');
    }
  }

  post(msg: Record<string, unknown>): void {
    if (this.dead) return;
    const full = { sid: this.sid, ...msg };
    if (this.link) this.link.post(full);
    else this.outbox.push(full);
  }

  /** 敏感调用、派发中的事件与未保存表单：任一存在就整个 Worker 都不回收 */
  reclaimable(): boolean {
    return !this.running && !this.calls.size && !this.events.size && ![...this.instances.values()].some((i) => i.isDirty());
  }
  pendingCounts(): { calls: number; events: number } {
    return { calls: this.calls.size, events: this.events.size };
  }

  event(instance: SurfaceInstance, body: Record<string, unknown>, gesture: boolean): Promise<EventStatus> {
    if (this.dead) return Promise.resolve('aborted');
    const eid = `e${++this.eventSeq}`;
    if (gesture) this.permits.set(eid, { iid: instance.iid, until: this.pool.clock.now() + LIMITS.permitMs });
    return new Promise((resolve) => {
      const pending: PendingEvent = { iid: instance.iid, resolve };
      this.events.set(eid, pending);
      // 同步阶段 2 s 内没有 ack 就当死循环
      pending.ack = this.pool.clock.setTimeout(() => this.lastChance(() => pending.ack !== undefined), LIMITS.ackMs);
      this.post({ type: 'event', iid: instance.iid, eid, ...body });
    });
  }

  /** 主线程自己卡住时计时器可能先于已到达的回应执行：让出一轮再下结论 */
  private lastChance(stillWaiting: () => boolean): void {
    this.pool.clock.setTimeout(() => {
      if (!this.dead && stillWaiting()) this.terminate('hung');
    }, 0);
  }

  private settleEvent(eid: string, status: EventStatus): void {
    const ev = this.events.get(eid);
    if (!ev) return;
    this.pool.clock.clearTimeout(ev.ack);
    ev.ack = undefined;
    this.events.delete(eid);
    // done 只撤销还没用掉的许可，已受理的调用照常进行
    this.permits.delete(eid);
    ev.resolve(status);
  }

  private schedulePing(): void {
    this.pool.clock.clearTimeout(this.pingTimer);
    this.pingTimer = this.pool.clock.setTimeout(() => this.ping(), LIMITS.pingEveryMs);
  }
  private ping(): void {
    if (this.dead || this.paused || this.pingNumber !== undefined) return;
    const n = this.pool.clock.random();
    this.pingNumber = n;
    this.pongTimer = this.pool.clock.setTimeout(() => this.lastChance(() => this.pingNumber === n), LIMITS.pongMs);
    this.post({ type: 'ping', n });
  }

  pause(): void {
    this.paused = true;
    this.pool.clock.clearTimeout(this.pingTimer);
    this.pool.clock.clearTimeout(this.pongTimer);
    this.pingNumber = undefined;
  }
  resume(): void {
    this.paused = false;
    if (this.link) this.schedulePing();
  }

  private receive(raw: unknown): void {
    if (this.dead || !isObject(raw) || raw.sid !== this.sid || typeof raw.type !== 'string') return;
    const m = raw as Record<string, unknown> & { type: string; iid: string; eid: string };
    if (m.type === 'pong') {
      if (m.n !== this.pingNumber) return;
      this.pingNumber = undefined;
      this.pool.clock.clearTimeout(this.pongTimer);
      this.schedulePing();
    } else if (m.type === 'ack') {
      const ev = this.events.get(m.eid);
      if (!ev || ev.iid !== m.iid) return;
      this.pool.clock.clearTimeout(ev.ack);
      ev.ack = undefined;
    } else if (m.type === 'done') {
      if (this.events.get(m.eid)?.iid === m.iid) this.settleEvent(m.eid, m.status === 'ok' || m.status === 'stale' ? m.status : 'error');
    } else if (m.type === 'tree') {
      this.tree(m.iid, m.rev, m.forms, m.raw);
    } else if (m.type === 'call') {
      this.call(m);
    } else if (m.type === 'error') {
      const code = typeof m.code === 'string' ? m.code : 'error';
      if (!m.iid) this.terminate(code);
      else this.instances.get(m.iid)?.reportError(code);
    }
  }

  private tree(iid: string, rev: unknown, forms: unknown, raw: unknown): void {
    if (!Number.isSafeInteger(rev)) return;
    const instance = this.instances.get(iid);
    if (!instance) return this.post({ type: 'discarded', iid, rev, reason: 'unmounted' });
    const wait = this.pool.takeBytes(typeof raw === 'string' ? raw.length : 0);
    if (wait) {
      const timer = this.pool.clock.setTimeout(() => {
        this.treeTimers.delete(timer);
        this.tree(iid, rev, forms, raw);
      }, wait);
      this.treeTimers.add(timer);
      return;
    }
    if (!instance.receive(rev as number, forms, raw)) this.post({ type: 'discarded', iid, rev, reason: 'invalid' });
  }

  private call(m: Record<string, unknown>): void {
    const { iid, cid, method, eid } = m as { iid: string; cid: string; method: string; eid?: string };
    if (typeof cid !== 'string' || typeof method !== 'string' || this.calls.has(cid)) return;
    const reply = (ok: boolean, payload: unknown) => this.post({ type: 'reply', iid, cid, ok, ...(ok ? { value: payload } : { code: payload }) });
    const instance = this.instances.get(iid);
    const sensitive = SENSITIVE.has(method);
    const handler = Object.hasOwn(this.host.handlers, method) ? this.host.handlers[method] : undefined;
    if (!sensitive && !GLOBAL_METHODS.has(method)) return reply(false, 'forbidden_method');
    if (method !== 'close' && !handler) return reply(false, 'forbidden_method');
    const now = this.pool.clock.now();
    if (!sensitive) {
      // 编造的实例号都算在同一份里，换号绕不过上限
      const by = instance ? iid : '';
      this.callStamps = this.callStamps.filter((x) => now - x.at < 1000);
      if (this.callStamps.filter((x) => x.by === by).length >= LIMITS.callsPerSecond) return reply(false, 'rate_limited');
      this.callStamps.push({ at: now, by });
      if ([...this.calls.values()].filter((x) => (this.instances.has(x.iid) ? x.iid : '') === by).length >= LIMITS.pendingCalls)
        return reply(false, 'too_many_calls');
    }
    if ((JSON.stringify(m.args ?? null) ?? '').length > LIMITS.argsBytes) return reply(false, 'args_too_large');
    if (sensitive) {
      if (!instance) return reply(false, 'closed');
      const permit = typeof eid === 'string' ? this.permits.get(eid) : undefined;
      if (!permit || permit.iid !== iid || now > permit.until || (permit.closeOnly && method !== 'close')) return reply(false, 'no_permit');
      if (PROPOSALS.has(method) && instance.getSnapshot().locked) return reply(false, 'locked');
      // 受理即消费
      this.permits.delete(eid!);
    }
    if (method === 'close') {
      reply(true, null);
      const value = isObject(m.args) ? m.args.value : undefined;
      instance!.close();
      instance!.options.onClose?.(value);
      return;
    }
    const controller = new AbortController();
    const pending: PendingCall = { iid, method, controller };
    this.calls.set(cid, pending);
    const settle = (ok: boolean, payload: unknown) => {
      const status = ok && isObject(payload) ? payload.status : undefined;
      // Worker 已经没了，账本却可能写过：表单值还在，锁住才不会重复入账
      if (PROPOSALS.has(method) && (status === 'unknown' || (status === 'confirmed' && this.calls.get(cid) !== pending))) instance?.lock();
      if (this.calls.get(cid) !== pending) {
        // 实例没了，Worker 里的处理函数还在等：如实告诉它结果（中止、取消，或确认已发出后的写入结果），好让它收尾
        if (!this.dead && WAITS_FOR_USER.has(method)) reply(ok, payload);
        return;
      }
      this.calls.delete(cid);
      this.pool.clock.clearTimeout(pending.timer);
      if (ok && WAITS_FOR_USER.has(method)) {
        // 用户在确认卡、子弹窗里真的做完了事，才另发一张完整许可（处理函数还没结束时）；
        // 取消、关掉核心弹层、一张没挂、结果不明都只许关闭自己，否则一次点击就能无限弹窗
        const attached = method === 'attachReceiptFiles' && isObject(payload) && Number(payload.attached) > 0;
        const closeOnly = !(attached || (PROPOSALS.has(method) && status === 'confirmed') || (method === 'open' && status === 'closed'));
        if (typeof eid === 'string' && this.events.has(eid)) this.permits.set(eid, { iid, until: this.pool.clock.now() + LIMITS.permitMs, closeOnly });
      }
      reply(ok, payload);
      this.pool.drain();
    };
    if (!WAITS_FOR_USER.has(method))
      pending.timer = this.pool.clock.setTimeout(() => {
        controller.abort('timeout');
        settle(false, 'timeout');
      }, LIMITS.callMs);
    this.running++;
    const work = new Promise((resolve) => resolve(handler!(m.args, { pluginId: this.host.pluginId, iid, method, signal: controller.signal }))).then(
      (value) => settle(true, value ?? null),
      (e: { code?: unknown }) => settle(false, typeof e?.code === 'string' && /^[a-z_]{1,32}$/.test(e.code) ? e.code : 'failed'),
    );
    void work.finally(() => {
      this.running--;
      this.pool.drain();
    });
  }

  /** 停 Worker 并结算一切在途的东西。reclaimed 时实例休眠，其余按错误呈现 */
  terminate(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    this.link?.end();
    this.pool.clock.clearTimeout(this.pingTimer);
    this.pool.clock.clearTimeout(this.pongTimer);
    for (const t of this.treeTimers) this.pool.clock.clearTimeout(t);
    for (const call of this.calls.values()) {
      this.pool.clock.clearTimeout(call.timer);
      call.controller.abort(reason);
    }
    this.calls.clear();
    for (const eid of Array.from(this.events.keys())) this.settleEvent(eid, 'aborted');
    this.permits.clear();
    this.pool.ended(this, reason);
  }
}

export class SessionPool {
  readonly clock: Clock;
  readonly log: (message: string) => void;
  private readonly sessions = new Map<string, PluginSession>();
  private readonly waiting: SurfaceInstance[] = [];
  private readonly dormant = new Set<SurfaceInstance>();
  private readonly crashes = new Map<string, number>();
  private bytes: Array<[number, number]> = [];
  private hidden = false;
  private hiddenTimer?: unknown;
  private draining = false;

  constructor(clock: Clock = systemClock, log: (message: string) => void = (m) => console.warn(m)) {
    this.clock = clock;
    this.log = log;
  }

  open(host: PluginHost, options: OpenOptions): SurfaceInstance {
    const instance = new SurfaceInstance(this, host, options);
    this.attach(instance);
    return instance;
  }

  session(pluginId: string): PluginSession | undefined {
    return this.sessions.get(pluginId);
  }

  attach(instance: SurfaceInstance): void {
    const { pluginId } = instance.host;
    this.dormant.delete(instance);
    const queuedAt = this.waiting.indexOf(instance);
    if (queuedAt >= 0) this.waiting.splice(queuedAt, 1);
    if ((this.crashes.get(pluginId) ?? 0) >= LIMITS.crashes) return instance.failed('suspended');
    let session = this.sessions.get(pluginId);
    if (!session) {
      if (this.sessions.size >= LIMITS.sessions && !this.makeRoom(instance)) return;
      session = new PluginSession(this, instance.host);
      this.sessions.set(pluginId, session);
      session.start();
    }
    session.add(instance);
  }

  private idle(filter: (i: SurfaceInstance) => boolean): PluginSession | undefined {
    return [...this.sessions.values()].find((s) => s.reclaimable() && [...s.instances.values()].every(filter));
  }

  private makeRoom(instance: SurfaceInstance): boolean {
    const victim = this.idle((i) => !i.visible) ?? (instance.priority === 'page' ? this.idle((i) => i.priority === 'section') : undefined);
    if (victim) {
      this.draining = true;
      victim.terminate('reclaimed');
      this.draining = false;
      return true;
    }
    // 全部不可回收：明确告诉用户，而不是一直排着
    if (![...this.sessions.values()].some((s) => s.reclaimable())) {
      instance.failed('no-capacity');
      return false;
    }
    if (instance.priority === 'page') this.waiting.unshift(instance);
    else this.waiting.push(instance);
    instance.queued();
    return false;
  }

  drain(): void {
    if (this.draining) return;
    this.draining = true;
    while (this.waiting.length) {
      const next = this.waiting[0];
      if (!this.sessions.has(next.host.pluginId) && this.sessions.size >= LIMITS.sessions && !this.idle((i) => !i.visible)) break;
      this.waiting.shift();
      this.draining = false;
      this.attach(next);
      this.draining = true;
    }
    this.draining = false;
  }

  forget(instance: SurfaceInstance): void {
    const i = this.waiting.indexOf(instance);
    if (i >= 0) this.waiting.splice(i, 1);
    this.dormant.delete(instance);
    this.drain();
  }

  ended(session: PluginSession, reason: string): void {
    const { pluginId } = session.host;
    if (this.sessions.get(pluginId) === session) this.sessions.delete(pluginId);
    const reclaimed = reason === 'reclaimed';
    if (['crash', 'hung', 'flood', 'blocked'].includes(reason)) {
      const stable = this.clock.now() - session.startedAt >= LIMITS.stableMs;
      this.crashes.set(pluginId, (stable ? 0 : (this.crashes.get(pluginId) ?? 0)) + 1);
    }
    for (const instance of session.instances.values()) {
      instance.detached(reclaimed ? undefined : reason);
      if (!reclaimed) continue;
      // 被挤掉的可见块排队等位置；不可见的等重新可见
      if (instance.visible && !this.hidden) this.waiting.push(instance);
      else this.dormant.add(instance);
    }
    session.instances.clear();
    if (!this.draining) this.drain();
  }

  /** 停用、撤销、升级、登出、安全模式：立即销毁 */
  stop(pluginId: string): void {
    this.sessions.get(pluginId)?.terminate('stopped');
    for (const instance of [...this.waiting, ...this.dormant]) {
      if (instance.host.pluginId !== pluginId) continue;
      this.forget(instance);
      instance.failed('stopped');
    }
    this.crashes.delete(pluginId);
  }

  stopAll(): void {
    for (const id of new Set([...this.sessions.keys(), ...[...this.waiting, ...this.dormant].map((i) => i.host.pluginId)])) this.stop(id);
  }

  /** 页面进后台：停止探测；满 60 秒且可回收就销毁，回前台重开 */
  setPageHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.clock.clearTimeout(this.hiddenTimer);
    if (hidden) {
      for (const s of this.sessions.values()) s.pause();
      this.hiddenTimer = this.clock.setTimeout(() => {
        for (const s of Array.from(this.sessions.values())) if (s.reclaimable()) s.terminate('reclaimed');
      }, LIMITS.hiddenMs);
      return;
    }
    for (const s of this.sessions.values()) s.resume();
    for (const instance of Array.from(this.dormant)) if (instance.visible) this.attach(instance);
  }

  /** 全局每秒合计的树字节数；超了返回还要等多少毫秒 */
  takeBytes(n: number): number {
    const now = this.clock.now();
    this.bytes = this.bytes.filter(([at]) => now - at < 1000);
    const used = this.bytes.reduce((sum, [, b]) => sum + b, 0);
    if (used && used + n > LIMITS.treeBytesPerSecond) return 1000 - (now - this.bytes[0][0]);
    this.bytes.push([now, n]);
    return 0;
  }
}

export interface Port {
  send(data: Record<string, unknown>): void;
  listen(fn: (data: unknown) => void): () => void;
}

/** 与引导页之间的信封：session-start / post / end 出，session-msg 进；sid 与 nonce 对不上的一律丢弃 */
export function envelopeLink(
  port: Port,
  opts: { sid: string; nonce: string; source: string; strings?: Record<string, string>; level: string },
  onMessage: (msg: unknown) => void,
): WorkerLink {
  const { sid, nonce } = opts;
  const off = port.listen((data) => {
    if (isObject(data) && data.type === 'session-msg' && data.sid === sid && data.nonce === nonce) onMessage(data.msg);
  });
  port.send({ type: 'session-start', sid, nonce, source: opts.source, strings: opts.strings ?? {} });
  return {
    level: opts.level,
    post: (msg) => port.send({ type: 'session-post', sid, nonce, msg }),
    end: () => {
      off();
      port.send({ type: 'session-end', sid, nonce });
    },
  };
}
