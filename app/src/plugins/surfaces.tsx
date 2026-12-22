// 插件界面接到应用上：会话池、处理器、实体解析、数据变化时的重跑，以及停用、升级、登出时的立即销毁。
// 只在真有插件界面时按需加载。
import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react';
import { locale, t } from '../../../shared/i18n.ts';
import { FORBIDDEN_KEYS, type PluginSurfaceDecl } from '../../../shared/plugin-contract.ts';
import { base } from '../base.ts';
import { clearLocalSession, currentState, onStoreChange, refreshNow, today as todayNow, useStore } from '../store.ts';
import { toast } from '../toast.ts';
import { pluginEntities, resolveEntity } from './entities.ts';
import { createHostHandlers, type HostDeps } from './host-api.ts';
import { closePluginLayers } from './host-ui.ts';
import { NativeSurface } from './NativeRenderer.tsx';
import { openSubscriptionShielded } from './navigate.ts';
import { fingerprint, notePluginRev, pluginsSnapshot, safeMode, subscribePlugins, type ClientPlugin } from './runtime.ts';
import { fetchVerifiedAsset } from './sandbox.ts';
import { slotDataChanged } from './SectionSlot.tsx';
import { createSessionPool, framePluginHost } from './session-frame.ts';
import type { PluginHost, SurfaceContext, SurfaceInstance } from './SurfaceSession.ts';

const pool = createSessionPool();

const hosts = new Map<string, { print: string; host: PluginHost }>();

function drop(pluginId: string) {
  hosts.delete(pluginId);
  closePluginLayers(pluginId, 'stopped');
  pool.stop(pluginId);
}

subscribePlugins(() => {
  const { plugins } = pluginsSnapshot();
  for (const [id, entry] of hosts) {
    const plugin = plugins.find((x) => x.id === id);
    if (safeMode() || !plugin || plugin.status !== 'enabled' || plugin.revoked || fingerprint(plugin) !== entry.print) drop(id);
  }
});
// 登出或登录过期：确认卡随会话中止一起撤下，账本不写
onStoreChange(() => {
  if (currentState() || !hosts.size) return;
  hosts.clear();
  closePluginLayers(undefined, 'logout');
  pool.stopAll();
});

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(base(`/api/plugins${path}`), {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...init.headers },
  });
  if (res.status === 401) {
    // 登录过期：与核心请求一样清掉本机数据回到登录页，插件会话随之销毁
    await clearLocalSession();
    throw Object.assign(new Error(t('ui.error.loginRequired')), { status: 401 });
  }
  notePluginRev(res.headers.get('x-calends-plugin-rev'));
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!res.ok) throw Object.assign(new Error(body.error ?? t('ui.error.requestFailed', { status: res.status })), { status: res.status, code: body.code });
  return body;
}

/** 插件自己的数据变了（它不推进账本版本）：让这个插件的界面重跑 load */
export function pluginDataChanged(pluginId: string): void {
  for (const instance of pool.session(pluginId)?.instances.values() ?? []) instance.invalidate('plugin');
}

const deps: HostDeps = {
  request,
  state: currentState,
  today: todayNow,
  refresh: refreshNow,
  navigate: openSubscriptionShielded,
  dataChanged: (pluginId) => {
    pluginDataChanged(pluginId);
    slotDataChanged(pluginId);
  },
  notify: (message) => toast(message, 'error'),
};

/** 插件自己的文案：当前语言，缺了退到英文或第一种；内容只认「键到字符串」 */
async function loadStrings(plugin: ClientPlugin): Promise<Record<string, string>> {
  const all = plugin.manifest.strings;
  if (!all) return {};
  const lang = locale();
  const path = all[lang] ?? all[lang.split('-')[0]] ?? all.en ?? Object.values(all)[0];
  const raw = JSON.parse(await fetchVerifiedAsset(plugin, path)) as unknown;
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : [];
  return Object.fromEntries(entries.filter(([k, v]) => !FORBIDDEN_KEYS.has(k) && typeof v === 'string')) as Record<string, string>;
}

function hostFor(plugin: ClientPlugin): PluginHost {
  const print = fingerprint(plugin);
  const hit = hosts.get(plugin.id);
  if (hit?.print === print) return hit.host;
  if (hit) drop(plugin.id);
  const host = framePluginHost({
    pluginId: plugin.id,
    source: () => fetchVerifiedAsset(plugin, plugin.manifest.main!),
    strings: () => loadStrings(plugin),
    handlers: createHostHandlers(plugin, deps),
  });
  hosts.set(plugin.id, { print, host });
  return host;
}

/**
 * 详情与概览末尾的一个局部块。参数指向的订阅或人员须在插件投影内（代付订阅、只在代付里的人解析不到），
 * 否则不启动 Worker。
 */
export function SectionSurface({ plugin, surface, params }: { plugin: ClientPlugin; surface: PluginSurfaceDecl; params: Record<string, string> }) {
  const state = useStore().state!;
  const entities = useMemo(() => pluginEntities(state, plugin.manifest.capabilities.data, todayNow()), [plugin, state]);
  if (params.subscriptionId !== undefined && !resolveEntity(entities, 'subscription', params.subscriptionId)) return null;
  if (params.personId !== undefined && !resolveEntity(entities, 'person', params.personId)) return null;
  return <PluginSurface plugin={plugin} surface={surface} params={params} frame="section" compact />;
}

export interface PluginSurfaceProps {
  plugin: ClientPlugin;
  surface: PluginSurfaceDecl;
  params?: Record<string, unknown>;
  frame: 'sheet' | 'page' | 'section';
  compact?: boolean;
  header?: (title: ReactNode | undefined, actions: ReactNode | undefined) => ReactNode;
  /** 插件自己调 close(value)；整页不给时重开一个实例 */
  onPluginClose?: (value: unknown) => void;
  /** 用户关掉弹窗；failed 表示当时插件界面已经出错 */
  onUserClose?: (failed: boolean) => void;
}

export function PluginSurface(props: PluginSurfaceProps) {
  const [again, setAgain] = useState(0);
  const key = `${props.plugin.id}/${props.surface.id}/${fingerprint(props.plugin)}/${JSON.stringify(props.params ?? {})}/${again}`;
  return <Mounted key={key} {...props} reopen={() => setAgain((n) => n + 1)} />;
}

function Mounted({ plugin, surface, params, frame, compact = false, header, onPluginClose, onUserClose, reopen }: PluginSurfaceProps & { reopen: () => void }) {
  const state = useStore().state!;
  const today = todayNow();
  const lang = locale();
  const context = (): SurfaceContext => ({ today, locale: lang, compact, readonly: false, slot: surface.slot });
  const [instance, setInstance] = useState<SurfaceInstance>();
  const seen = useRef({ state, today, lang, compact });
  const closed = useEffectEvent((value: unknown) => (onPluginClose ? onPluginClose(value) : reopen()));
  const open = useEffectEvent(() =>
    pool.open(hostFor(plugin), {
      surface: surface.id,
      params: params ?? {},
      ctx: context(),
      priority: frame === 'section' ? 'section' : 'page',
      baseCurrency: state.settings.baseCurrency,
      onClose: (value) => closed(value),
    }),
  );
  useEffect(() => {
    const next = open();
    setInstance(next);
    return () => next.close();
  }, []);
  const changed = useEffectEvent(async () => {
    const prev = seen.current;
    seen.current = { state, today, lang, compact };
    if (!instance) return;
    if (prev.lang !== lang) {
      const strings = await loadStrings(plugin).catch(() => undefined);
      if (strings) instance.session?.post({ type: 'strings', strings });
      instance.invalidate('locale', context());
    } else if (prev.today !== today) instance.invalidate('day', context());
    else if (prev.state !== state || prev.compact !== compact) instance.invalidate('ledger', context());
  });
  useEffect(() => void changed(), [instance, state, today, lang, compact]);
  const entities = useMemo(() => pluginEntities(state, plugin.manifest.capabilities.data, today), [plugin, state, today]);
  if (!instance) return null;
  return (
    <NativeSurface
      instance={instance}
      frame={frame}
      pluginName={plugin.manifest.name}
      entities={entities}
      today={today}
      header={header}
      onClose={() => onUserClose?.(instance.getSnapshot().status === 'error')}
    />
  );
}
