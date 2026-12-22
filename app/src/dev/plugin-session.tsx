// 插件会话的开发验证页（只由 scripts/plugin-session-dev.mjs 打开，不进生产构建）。
// 数据全是虚构的，调用处理器在内存里，不连任何后端。
// 查询参数：host=3 强制第三级宿主页；measure=0 不自动测量；soak=1 跑 10 分钟存活测试。
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ask, AskLayer, TipLayer, Toasts } from '../components/overlays.tsx';
import { initialLocale, loadLocale } from '../i18n.ts';
import { emptyTotal } from '../../../shared/fx-total.ts';
import type { EntityResolver } from '../plugins/entities.ts';
import { NativeSurface } from '../plugins/NativeRenderer.tsx';
import { createSessionPool, framePluginHost } from '../plugins/session-frame.ts';
import { framePort, workerFrame } from '../plugins/sandbox.ts';
import type { CallHandler, SurfaceInstance } from '../plugins/SurfaceSession.ts';
import collectSource from './fixtures/collect.js?raw';
import pingSource from './fixtures/ping.js?raw';
import timelineSource from './fixtures/timeline.js?raw';
import '../heroui.css';
import '../styles.css';

const query = new URLSearchParams(location.search);
const forceHost = query.get('host') === '3';
const today = new Date().toISOString().slice(0, 10);
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const SUBS = [
  { id: 'demo-music', name: '示例音乐', category: 'music', icon: '🎵' },
  { id: 'demo-video', name: '示例视频', category: 'video', icon: '🎬' },
  { id: 'demo-cloud', name: '示例网盘', category: 'cloud', icon: '📦' },
];
const entities = {
  baseCurrency: 'CNY',
  resolve: (kind: string, id: string) => (kind === 'subscription' ? SUBS.find((s) => s.id === id) : undefined),
  list: (kind: string) => (kind === 'subscription' ? SUBS : []),
  charges: () => undefined,
  total: emptyTotal,
} as unknown as EntityResolver;

// ---------- 内存里的假账本 ----------
const ledger = { writes: 0, proposals: 0 };
type Outcome = 'confirmed' | 'unsynced' | 'unknown' | 'cancelled';
let outcome: Outcome = 'confirmed';

const handlers: Record<string, CallHandler> = {
  'records.get': (args) => {
    const { collection, id } = args as { collection: string; id: string };
    if (collection === 'bundles') return { id, data: { defaultFee: 100, currency: 'CNY', subscriptionIds: SUBS.map((s) => s.id) } };
    return {
      id,
      data: {
        currency: 'CNY',
        rows: 200,
        subscriptionIds: SUBS.map((s) => s.id),
        window: { start: day(-360), end: day(360) },
        days: Array.from({ length: 40 }, (_, i) => day(-300 + i * 15)),
      },
    };
  },
  async proposeBatch(args) {
    const { steps } = args as { steps: { args: { subscriptionId: string; amount?: number; date?: string } }[] };
    ledger.proposals++;
    // 假确认：想停多久停多久，会话不计时
    const ok = await ask(
      <div>
        <b>假确认（结果：{outcome}）</b>
        {steps.map((s) => (
          <div key={s.args.subscriptionId}>
            {s.args.subscriptionId} {s.args.amount ?? '—'} {s.args.date}
          </div>
        ))}
      </div>,
      { ok: () => '确认写入' },
    );
    if (!ok || outcome === 'cancelled') return { status: 'cancelled' };
    if (outcome === 'unknown') return { status: 'unknown', proposalId: `p${ledger.proposals}` };
    ledger.writes += steps.length;
    return { status: 'confirmed', results: steps.map(() => ({ ok: true })), synced: outcome !== 'unsynced' };
  },
};

const pool = createSessionPool();
const hostFor = (pluginId: string, source: string) =>
  framePluginHost({
    pluginId,
    source: async () => source,
    handlers,
    host: forceHost,
    strings: async () => ({ 'collect.title': '收款', confirm: '确认收款', total: '合计', date: '收款日期' }),
  });
const hosts = {
  collect: hostFor('demo-collect', collectSource),
  timeline: hostFor('demo-timeline', timelineSource),
  ping: hostFor('demo-ping', pingSource),
};
const ctx = { today, locale: 'zh-CN', compact: false, readonly: false, slot: 'page' };
const openSurface = (name: keyof typeof hosts, params: Record<string, unknown>, onClose?: (v: unknown) => void) =>
  pool.open(hosts[name], { surface: name, params, ctx, onClose });

// ---------- 测量 ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise<number>((r) => requestAnimationFrame(() => setTimeout(() => r(performance.now()), 0)));
const percentile = (list: number[], p: number) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] * 10) / 10 : null;
};
async function until(ready: () => boolean, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (!ready()) {
    if (performance.now() > end) throw new Error('timeout');
    await sleep(20);
  }
}

/** 主线程最长一段没让出的时间：用 MessageChannel 心跳量间隔，浏览器支持时再收 longtask */
function watchBlocking() {
  const channel = new MessageChannel();
  let last = performance.now();
  let max = 0;
  let longest = 0;
  let running = true;
  channel.port1.onmessage = () => {
    const now = performance.now();
    max = Math.max(max, now - last);
    last = now;
    if (running) channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  let observer: PerformanceObserver | undefined;
  if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longest = Math.max(longest, e.duration);
    });
    observer.observe({ type: 'longtask' });
  }
  return () => {
    running = false;
    channel.port1.close();
    observer?.disconnect();
    return { maxGapMs: Math.round(max * 10) / 10, longTaskMs: observer ? Math.round(longest) : null };
  };
}

function findNode(value: unknown, match: (n: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (!Array.isArray(value) && match(value as Record<string, unknown>)) return value as Record<string, unknown>;
  for (const child of Object.values(value)) {
    const hit = findNode(child, match);
    if (hit) return hit;
  }
  return undefined;
}

async function pressAndWait(instance: SurfaceInstance, key: string) {
  const button = findNode(instance.getSnapshot().tree, (n) => n.type === 'Button' && n.key === key);
  if (!button) throw new Error(`no button ${key}`);
  const committed = instance.nextCommit();
  const start = performance.now();
  void instance.press(button.onPress as string, {}, { busyKey: key });
  await committed;
  return { commitMs: performance.now() - start, frameMs: (await frame()) - start };
}

async function measure(ping: SurfaceInstance, timeline: SurfaceInstance, mounted: Promise<number>) {
  await until(() => ping.getSnapshot().status === 'ready' && timeline.getSnapshot().status === 'ready');
  const initialMs = Math.round(await mounted);
  await sleep(1200);
  const commit: number[] = [];
  const painted: number[] = [];
  for (let i = 0; i < 100; i++) {
    const r = await pressAndWait(ping, 'inc');
    commit.push(r.commitMs);
    painted.push(r.frameMs);
    // 低于每秒 10 棵树的上限
    await sleep(120);
  }
  const big: number[] = [];
  const gaps: number[] = [];
  const longTasks: (number | null)[] = [];
  for (let i = 0; i < 15; i++) {
    const stop = watchBlocking();
    big.push((await pressAndWait(timeline, 'bump')).frameMs);
    const b = stop();
    gaps.push(b.maxGapMs);
    longTasks.push(b.longTaskMs);
    await sleep(200);
  }
  let nodes = 0;
  const count = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if (!Array.isArray(v) && typeof (v as { type?: unknown }).type === 'string') nodes++;
    Object.values(v).forEach(count);
  };
  count(timeline.getSnapshot().tree);
  return {
    workerLevel: ping.session?.level,
    userAgent: navigator.userAgent,
    initialMountMs: initialMs,
    lightEvent: {
      samples: commit.length,
      toCommit: { p50: percentile(commit, 50), p95: percentile(commit, 95) },
      toNextFrame: { p50: percentile(painted, 50), p95: percentile(painted, 95) },
    },
    bigTree: {
      nodes,
      bytes: new TextEncoder().encode(JSON.stringify(timeline.getSnapshot().tree)).length,
      updates: big.length,
      toNextFrame: { p50: percentile(big, 50), max: percentile(big, 100) },
      maxBlockMs: { heartbeat: Math.max(...gaps), longTask: longTasks.includes(null) ? null : Math.max(...(longTasks as number[])) },
    },
  };
}

/** 10 分钟存活：期间持续点按计数、并行在同一帧里跑一次性卡片；手动切前后台 */
async function soak(ping: SurfaceInstance, report: (v: unknown) => void) {
  const result = { startedAt: new Date().toISOString(), events: 0, eventFailures: 0, cards: 0, cardFailures: 0, visibilityChanges: 0, finished: false };
  document.addEventListener('visibilitychange', () => result.visibilityChanges++);
  const f = await workerFrame('demo-ping', { host: forceHost });
  const port = framePort(f);
  const runCard = () =>
    new Promise<boolean>((resolve) => {
      const callId = `soak-${result.cards}`;
      const off = port.listen((data) => {
        const m = data as { type?: string; callId?: string; ok?: boolean };
        if (m?.type !== 'result' || m.callId !== callId) return;
        off();
        clearTimeout(timer);
        resolve(!!m.ok);
      });
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, 2000);
      port.send({ type: 'run', callId, nonce: f.nonce, source: pingSource, cardId: 'spin', input: {} });
    });
  const end = Date.now() + 10 * 60_000;
  while (Date.now() < end) {
    await sleep(2000);
    if (document.hidden) continue;
    result.cards++;
    if (!(await runCard())) result.cardFailures++;
    const button = findNode(ping.getSnapshot().tree, (n) => n.type === 'Button');
    if (!button || ping.getSnapshot().status !== 'ready') result.eventFailures++;
    else if ((await ping.press(button.onPress as string, {}, { busyKey: 'inc' })) === 'ok') result.events++;
    else result.eventFailures++;
    report({ ...result });
  }
  result.finished = true;
  report({ ...result });
}

// 验收脚本按这个名字读结果
/* oxlint-disable no-underscore-dangle */
declare global {
  interface Window {
    __pluginSessionReport?: unknown;
  }
}

function App() {
  const [mode, setMode] = useState<Outcome>('confirmed');
  const [report, setReport] = useState<Record<string, unknown>>({ status: 'running' });
  const [collect, setCollect] = useState<SurfaceInstance>();
  const [surfaces, setSurfaces] = useState<{ ping: SurfaceInstance; timeline: SurfaceInstance }>();
  const [closed, setClosed] = useState<unknown>();

  useEffect(() => {
    const start = performance.now();
    const ping = openSurface('ping', {});
    const timeline = openSurface('timeline', { id: 'demo' });
    setSurfaces({ ping, timeline });
    const merge = (patch: Record<string, unknown>) =>
      setReport((prev) => {
        const next = { ...prev, ...patch };
        window.__pluginSessionReport = next;
        return next;
      });
    const off = timeline.subscribe(() => {
      if (timeline.getSnapshot().status !== 'ready') return;
      off();
      const mounted = frame().then((t) => t - start);
      const work =
        query.get('measure') === '0'
          ? Promise.resolve(merge({ status: 'idle' }))
          : measure(ping, timeline, mounted).then((r) => merge({ status: 'done', ...r }));
      work
        .then(() => (query.get('soak') === '1' ? soak(ping, (v) => merge({ soak: v })) : undefined))
        .catch((e: Error) => merge({ status: 'failed', error: e.message }));
    });
    return () => {
      off();
      ping.close();
      timeline.close();
    };
  }, []);

  const openCollect = () => {
    setClosed(undefined);
    const instance = openSurface('collect', { id: 'demo' }, (value) => {
      setCollect(undefined);
      setClosed(value);
    });
    setCollect(instance);
  };

  return (
    <main style={{ maxWidth: 900, margin: '0 auto', padding: 16, display: 'grid', gap: 16 }}>
      <h1>插件会话验证{forceHost ? '（第三级宿主页）' : ''}</h1>
      <p>
        <button type="button" className="btn primary" onClick={openCollect}>
          打开收款表单
        </button>{' '}
        {(['confirmed', 'unsynced', 'unknown', 'cancelled'] as const).map((o) => (
          <button
            key={o}
            type="button"
            className={`btn${mode === o ? ' primary' : ''}`}
            onClick={() => {
              outcome = o;
              setMode(o);
            }}
          >
            {o}
          </button>
        ))}
      </p>
      <p>
        假账本写入 {ledger.writes} 次，提案 {ledger.proposals} 次{closed !== undefined && `，上次返回 ${JSON.stringify(closed)}`}
      </p>
      <pre id="report" style={{ whiteSpace: 'pre-wrap' }}>
        {JSON.stringify(report, null, 2)}
      </pre>
      {surfaces && (
        <>
          <NativeSurface instance={surfaces.ping} frame="page" pluginName="示例计数" entities={entities} today={today} />
          <NativeSurface instance={surfaces.timeline} frame="page" pluginName="示例时间线" entities={entities} today={today} />
        </>
      )}
      {collect && (
        <NativeSurface
          key={collect.iid}
          instance={collect}
          frame="sheet"
          pluginName="示例收款"
          entities={entities}
          today={today}
          onClose={() => setCollect(undefined)}
        />
      )}
    </main>
  );
}

await loadLocale(initialLocale());
createRoot(document.getElementById('app')!).render(
  // 与正式入口一致，不套 StrictMode：它的双挂载会清空 AskLayer 的入口，确认框永远弹不出
  <>
    <App />
    <AskLayer />
    <TipLayer />
    <Toasts />
  </>,
);
