// 隐藏计算沙箱：每个插件一个懒加载的 <iframe sandbox="allow-scripts">，页面是服务端自写的引导页（/api/plugins/sandbox-boot，不透明来源）。
// 主页面带登录会话取插件入口脚本、核对清单里的 SHA-256，再经 postMessage 交给引导页，由它在 Web Worker 里运行。
// Worker 降级链：沙箱帧里的 blob: Worker -> 同一帧里的 data: Worker -> 零插件代码的宿主页 /api/plugins/worker-host 里的 data: Worker；
// 都起不来时 fail-closed（worker-unavailable，卡片显示明确的错误），任何情况下都不在主线程执行插件代码。
// 沙箱帧探测为 none 时立刻摘掉并丢弃这个帧，不留死 iframe；宿主页在 ready 后先用 init 绑定本帧的随机 nonce，之后 run / abort 都带它。
// 硬上限：单次 500 ms（超时立即 abort -> worker.terminate()），输出按 CARD_SPEC_LIMITS 校验，连续 3 次失败本次会话内熔断。
// 插件运行时拿到的 config 不含宿主开关（事件投递与 MCP 授权）。
import { maskForPlugin } from '../../../shared/plugin-mask.ts';
import { locale } from '../../../shared/i18n.ts';
import { CARD_SPEC_LIMITS, validateCardSpec, withoutHostConfig, type CardSpec, type PluginCardDecl } from '../../../shared/plugin-contract.ts';
import type { AppState } from '../../../shared/types.ts';
import { base } from '../base.ts';
import type { ClientPlugin } from './runtime.ts';

const READY_TIMEOUT_MS = 10_000;
const MAX_FAILURES = 3;

type FrameMode = 'sandbox' | 'host';

export interface Frame {
  frame: HTMLIFrameElement;
  win: Window;
  mode: FrameMode;
  /** 引导页探测到能起哪种 Worker；none 表示这一级不可用 */
  worker: 'blob' | 'data' | 'none';
  /** 本帧的随机 nonce：宿主页在 init 时绑定，之后的 run / abort 必须带同一个 */
  nonce: string;
}

const frames = new Map<string, Promise<Frame>>();
/** 本浏览器沙箱帧里起不了 Worker：之后所有插件都直接用第三级宿主页（能力是浏览器级的） */
let preferHost = false;
const sources = new Map<string, Promise<string>>();
const failures = new Map<string, number>();

type RunErrorCode = 'suspended' | 'integrity' | 'timeout' | 'crash' | 'invalid-output' | 'boot' | 'worker-unavailable';
export class PluginRunError extends Error {
  readonly code: RunErrorCode;
  constructor(code: RunErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
const randomId = () => (crypto.randomUUID ? crypto.randomUUID() : hex(crypto.getRandomValues(new Uint8Array(16)).buffer));

export const isSuspended = (pluginId: string) => (failures.get(pluginId) ?? 0) >= MAX_FAILURES;

/** 消息来源核对：沙箱帧是不透明来源（'null'），宿主页与主站同源 */
const fromFrame = (ev: MessageEvent, f: Pick<Frame, 'mode'> & { win: Window | null }) =>
  ev.source === f.win && ev.origin === (f.mode === 'sandbox' ? 'null' : location.origin);

function frameFor(pluginId: string, mode: FrameMode = preferHost ? 'host' : 'sandbox'): Promise<Frame> {
  const key = `${mode}:${pluginId}`;
  let p = frames.get(key);
  if (p) return p;
  p = new Promise<Frame>((resolve, reject) => {
    const frame = document.createElement('iframe');
    if (mode === 'sandbox') {
      frame.src = base('/api/plugins/sandbox-boot');
      frame.setAttribute('sandbox', 'allow-scripts');
    } else {
      // 第三级：不带 sandbox（WebKit 在沙箱帧里拒绝一切 Worker），页面 CSP 锁死、只跑宿主代码，插件代码只进 data: Worker
      frame.src = base('/api/plugins/worker-host');
    }
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.title = 'plugin sandbox';
    frame.style.display = 'none';
    const timer = setTimeout(() => {
      removeEventListener('message', onReady);
      frame.remove();
      frames.delete(key);
      reject(new PluginRunError('boot'));
    }, READY_TIMEOUT_MS);
    const onReady = (ev: MessageEvent) => {
      const m = ev.data as { type?: unknown; worker?: unknown } | null;
      if (!fromFrame(ev, { mode, win: frame.contentWindow }) || m?.type !== 'ready') return;
      clearTimeout(timer);
      removeEventListener('message', onReady);
      const worker = m.worker === 'blob' || m.worker === 'data' ? m.worker : 'none';
      const nonce = randomId();
      const win = frame.contentWindow!;
      // 宿主页只认第一次 init 绑定的 nonce；同一来源的消息按发送顺序到达，init 一定先于任何 run
      if (mode === 'host') win.postMessage({ type: 'init', nonce }, location.origin);
      resolve({ frame, win, mode, worker, nonce });
    };
    addEventListener('message', onReady);
    document.body.appendChild(frame);
  });
  frames.set(key, p);
  return p;
}

/** 摘掉并丢弃一个帧（探测失败、卸载或升级） */
function disposeFrame(key: string): void {
  void frames.get(key)?.then(
    (f) => f.frame.remove(),
    () => {},
  );
  frames.delete(key);
}

/** 按降级链取一个能起 Worker 的帧；两级都不行时 fail-closed。host 为真时直接用第三级（验证用） */
export async function workerFrame(pluginId: string, opts: { host?: boolean } = {}): Promise<Frame> {
  // 已经建好沙箱帧的插件继续用它：别的插件探测失败不能动到正在使用的帧
  if (!opts.host && (!preferHost || frames.has(`sandbox:${pluginId}`))) {
    const f = await frameFor(pluginId, 'sandbox');
    if (f.worker !== 'none') return f;
    preferHost = true;
    // 起不了 Worker 的沙箱帧之后再也用不上：只摘掉自己这个
    disposeFrame(`sandbox:${pluginId}`);
  }
  const h = await frameFor(pluginId, 'host');
  if (h.worker !== 'none') return h;
  throw new PluginRunError('worker-unavailable');
}

/** 与一个帧收发消息：发送指定来源，接收按 source、来源认人 */
export function framePort(f: Frame) {
  const target = f.mode === 'sandbox' ? '*' : location.origin;
  return {
    send: (data: Record<string, unknown>) => f.win.postMessage(data, target),
    listen: (fn: (data: unknown) => void) => {
      const on = (ev: MessageEvent) => {
        if (fromFrame(ev, f)) fn(ev.data);
      };
      addEventListener('message', on);
      return () => removeEventListener('message', on);
    },
  };
}

const resetListeners = new Set<(pluginId: string) => void>();
/** 停用、卸载、升级时通知会话层一起销毁 */
export function onSandboxReset(fn: (pluginId: string) => void): () => void {
  resetListeners.add(fn);
  return () => void resetListeners.delete(fn);
}

/** 带登录会话取一个随包资源的文本，并核对清单里声明的 SHA-256；不符或未声明都拒绝（fail-closed） */
export async function fetchVerifiedAsset(plugin: ClientPlugin, path: string): Promise<string> {
  const want = plugin.manifest.assets?.[path];
  if (!want) throw new PluginRunError('integrity');
  const res = await fetch(base(`/api/plugins/${encodeURIComponent(plugin.id)}/assets/${path}`), { credentials: 'same-origin' });
  if (!res.ok) throw new PluginRunError('integrity');
  const bytes = await res.arrayBuffer();
  if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== want) throw new PluginRunError('integrity');
  return new TextDecoder().decode(bytes);
}

/** 取入口脚本并核对清单哈希；对不上就不执行（fail-closed） */
function sourceFor(plugin: ClientPlugin): Promise<string> {
  const main = plugin.manifest.main;
  const want = main ? plugin.manifest.assets?.[main] : undefined;
  if (!main || !want) return Promise.reject(new PluginRunError('integrity'));
  const key = `${plugin.id}@${plugin.version}:${want}`;
  let p = sources.get(key);
  if (p) return p;
  p = fetchVerifiedAsset(plugin, main);
  p.catch(() => sources.delete(key));
  sources.set(key, p);
  return p;
}

function fail(pluginId: string, e: PluginRunError): never {
  failures.set(pluginId, (failures.get(pluginId) ?? 0) + 1);
  throw e;
}

/** 在沙箱里跑一次：input 已是投影后的数据；超时或崩溃计入熔断 */
async function execute(plugin: ClientPlugin, cardId: string, input: unknown): Promise<unknown> {
  if (isSuspended(plugin.id)) throw new PluginRunError('suspended');
  let f: Frame;
  let source: string;
  try {
    [f, source] = await Promise.all([workerFrame(plugin.id), sourceFor(plugin)]);
  } catch (e) {
    return fail(plugin.id, e instanceof PluginRunError ? e : new PluginRunError('boot'));
  }
  const callId = randomId();
  const nonce = f.nonce;
  return new Promise<unknown>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      removeEventListener('message', onMsg);
    };
    const target = f.mode === 'sandbox' ? '*' : location.origin;
    const timer = setTimeout(() => {
      done();
      // 超时立即强杀 Worker：死循环插件拖不住页面
      f.win.postMessage({ type: 'abort', callId, nonce }, target);
      try {
        fail(plugin.id, new PluginRunError('timeout'));
      } catch (e) {
        reject(e);
      }
    }, CARD_SPEC_LIMITS.timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      if (!fromFrame(ev, f)) return;
      const m = ev.data as { type?: string; callId?: string; nonce?: string; ok?: boolean; out?: unknown; error?: string; blocked?: boolean };
      if (m?.type !== 'result' || m.callId !== callId || m.nonce !== nonce) return;
      done();
      if (m.ok) resolve(m.out);
      // 探测时能起、运行时却被拒：同样 fail-closed，不退回主线程
      else if (m.blocked) reject(new PluginRunError('worker-unavailable'));
      else
        try {
          fail(plugin.id, new PluginRunError('crash', m.error));
        } catch (e) {
          reject(e);
        }
    };
    addEventListener('message', onMsg);
    // 不透明来源的 iframe 只能用 '*'（宿主页同源，指定本站来源）；收到的回复按 source、来源与随机 nonce 认人
    f.win.postMessage({ type: 'run', callId, nonce, source, cardId, input }, target);
  });
}

function checkOutput(plugin: ClientPlugin, out: unknown, publicMode: boolean): CardSpec {
  // 来源由宿主盖章：插件说自己是谁不算数
  const raw = out && typeof out === 'object' ? { ...(out as Record<string, unknown>), source: { pluginId: plugin.id, pluginName: plugin.manifest.name } } : out;
  const r = validateCardSpec(raw, { publicMode });
  if (!r.ok) fail(plugin.id, new PluginRunError('invalid-output', r.issues.map((i) => `${i.path} ${i.code}`).join('; ')));
  failures.delete(plugin.id);
  return (r as { ok: true; value: CardSpec }).value;
}

export interface CardContext {
  today: string;
  /** 详情页卡片：当前订阅 */
  subscriptionId?: string;
}

/** 应用内卡片：按插件授权投影数据（app 上下文），算出的 CardSpec 交给宿主原生渲染 */
export async function runCard(plugin: ClientPlugin, card: PluginCardDecl, state: AppState, ctx: CardContext): Promise<CardSpec> {
  const data = maskForPlugin(state, plugin.manifest.capabilities.data, 'app', { today: ctx.today });
  const out = await execute(plugin, card.id, {
    slot: card.slot,
    cardId: card.id,
    today: ctx.today,
    locale: locale(),
    ...(ctx.subscriptionId ? { subscriptionId: ctx.subscriptionId } : {}),
    // 插件自己的生效配置（不含密钥与宿主开关）；公开页快照不带
    config: withoutHostConfig(plugin.config),
    data,
  });
  return checkOutput(plugin, out, false);
}

/**
 * 公开页快照：只喂 maskForPublic 的投影（public 上下文，读不到 kv、扩展数据与密钥），按公开模式校验后交给服务端盖四重哈希。
 * rev 是计算所依据的账本版本，服务端发现已变就拒收。
 */
export async function publishPublicSnapshot(plugin: ClientPlugin, card: PluginCardDecl, state: AppState, today: string): Promise<CardSpec> {
  const data = maskForPlugin(state, ['public:projected'], 'public');
  const out = await execute(plugin, card.id, { slot: card.slot, cardId: card.id, today, locale: locale(), data });
  const spec = checkOutput(plugin, out, true);
  const res = await fetch(base(`/api/plugins/${encodeURIComponent(plugin.id)}/public-snapshot`), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cardId: card.id, spec, rev: state.rev }),
  });
  if (!res.ok) throw new PluginRunError('invalid-output', String(res.status));
  return spec;
}

/** 测试与插件管理页用：卸载或升级后丢掉该插件的沙箱与脚本缓存、清零熔断 */
export function resetSandbox(pluginId: string): void {
  for (const fn of resetListeners) fn(pluginId);
  for (const mode of ['sandbox', 'host'] as const) disposeFrame(`${mode}:${pluginId}`);
  failures.delete(pluginId);
  for (const k of sources.keys()) if (k.startsWith(`${pluginId}@`)) sources.delete(k);
}
