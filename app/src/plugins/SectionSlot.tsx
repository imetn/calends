// 订阅详情、人员详情末尾的插件区块宿主。随首屏打包，只做筛选与占位；
// 滚动到附近、且 when.refs 命中之后才加载界面代码、启动 Worker。没有插件时不多一个节点。
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { base } from '../base.ts';
import { currentState, onStoreChange, useStore } from '../store.ts';
import { fingerprint, pickSections, sectionCandidates, usePlugins, type SurfaceEntry } from './runtime.ts';
import { createRefCache, type RefAnswer, type RefKind } from './slot-refs.ts';
import './section-slot.css';

const SectionSurface = lazy(() => import('./surfaces.tsx').then((m) => ({ default: m.SectionSurface })));

const refs = createRefCache(async (pluginId, collections) => {
  const res = await fetch(base(`/api/plugins/${encodeURIComponent(pluginId)}/refs?collections=${collections.map(encodeURIComponent).join(',')}`), {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw Object.assign(new Error('refs'), { status: res.status });
  return (await res.json()) as RefAnswer;
});

const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`calends:plugin-data:${base('/')}`) : undefined;
if (channel) {
  channel.onmessage = (e) => refs.invalidate(String(e.data));
  // 测试环境（Node）里不让它拖住进程
  (channel as unknown as { unref?: () => void }).unref?.();
}
// 账本变了（含删除订阅、转代付、恢复备份）、切回页面：引用结果可能过期。登出则清空
let ledger = currentState();
onStoreChange(() => {
  const next = currentState();
  if (next === ledger) return;
  ledger = next;
  if (next) refs.invalidate();
  else refs.clear();
});
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refs.invalidate());

/** 本页写了插件数据：自己和其他标签页都重查 */
export function slotDataChanged(pluginId: string): void {
  refs.invalidate(pluginId);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  channel?.postMessage(pluginId);
}

/** 插槽参数指向的对象 */
export type SectionTarget = { slot: 'subscription.section'; subscriptionId: string } | { slot: 'person.section'; personId: string };

export function PluginSectionSlot(target: SectionTarget) {
  const candidates = sectionCandidates(usePlugins(), target.slot);
  const readonly = useStore().state?.readonly;
  if (!candidates.length || readonly) return null;
  return <Slot candidates={candidates} target={target} />;
}

function Slot({ candidates, target }: { candidates: SurfaceEntry[]; target: SectionTarget }) {
  useSyncExternalStore(refs.subscribe, refs.version);
  const conditional = candidates.filter((c) => c.surface.when);
  useEffect(() => {
    for (const { plugin } of conditional)
      refs.request(plugin.id, fingerprint(plugin), [...new Set(conditional.filter((c) => c.plugin === plugin).map((c) => c.surface.when!.refs))]);
  });
  const person = target.slot === 'person.section';
  const kind: RefKind = person ? 'people' : 'subscriptions';
  const id = person ? target.personId : target.subscriptionId;
  const shown = pickSections(candidates, ({ plugin, surface }) => !surface.when || refs.has(plugin.id, surface.when.refs, kind, id));
  const [near, setNear] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const waiting = shown.length > 0 && !near;
  useEffect(() => {
    const el = box.current;
    if (!waiting || !el) return;
    if (typeof IntersectionObserver !== 'function') return setNear(true);
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: '240px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [waiting]);
  if (!shown.length) return null;
  const params: Record<string, string> = person ? { personId: id } : { subscriptionId: id };
  return (
    <div className="pui-slot" ref={box}>
      {near &&
        shown.map(({ plugin, surface }) => (
          <Suspense key={`${plugin.id}/${surface.id}`} fallback={null}>
            <SectionSurface plugin={plugin} surface={surface} params={params} />
          </Suspense>
        ))}
    </div>
  );
}
