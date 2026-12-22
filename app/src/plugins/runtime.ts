// 浏览器端插件运行时：登录后异步读 /api/plugins，跟踪 plugin_rev，按安全模式（?safe=1）决定是否启用任何插件。
// 一个插件都没装时：不改页面样式、不写本机存储、各插槽不渲染任何东西。读取失败（离线、旧服务器）同样当作没有插件。
import { useSyncExternalStore } from 'react';
import { locale, setLocaleOverlay } from '../../../shared/i18n.ts';
import {
  THEME_TOKENS,
  validateThemePack,
  type CardSlot,
  titleText,
  type ActionTarget,
  type CatalogPackEntry,
  type LocalizedTitle,
  type PluginActionDecl,
  type PluginCardDecl,
  type PluginEditorSection,
  type PluginSurfaceDecl,
  type SurfaceSlot,
  type PluginManifest,
  type PluginRisk,
  type ThemePack,
} from '../../../shared/plugin-contract.ts';
import { base } from '../base.ts';

export type PluginStatus = 'enabled' | 'disabled' | 'missing_assets' | 'error';

export interface ClientPlugin {
  id: string;
  version: string;
  tier: 1 | 2 | 3;
  status: PluginStatus;
  manifest: PluginManifest;
  /** 来源：official 由服务端在官方目录安装时写入，界面据此标「官方」，其余都标「第三方」 */
  sourceType?: 'official' | 'registry' | 'local' | 'github';
  sourceRef?: string;
  /** 服务端保留了上一版本：可以回滚 */
  hasRollback?: boolean;
  rollbackVersion?: string;
  /** 每日检查发现的新版本（服务端缓存，打开列表不联网） */
  availableUpdate?: { version: string; tag?: string; source: 'official' | 'registry' | 'github' };
  /** 已被官方目录或签名社区索引吊销：不渲染、不运行任何卡片、页面与主题 */
  revoked?: true;
  /** 宿主开关：只经专用接口改，不在 config 里 */
  outboxEnabled?: boolean;
  mcpReadEnabled?: boolean;
  mcpAllowWriteToken?: boolean;
  mcpToolsEnabled?: boolean;
  risk: PluginRisk;
  config: Record<string, unknown>;
  configValid: boolean;
  secrets: Array<{ key: string; set: true }>;
  /** 版本戳：改配置、密钥、授权与启用时带回服务端核对 */
  etag: string;
  installedAt: string;
  updatedAt: string;
  lastError?: string;
}

export interface ActiveTheme {
  pluginId: string;
  themeId: string;
}

export type PluginSnapshot = Snapshot;

interface Snapshot {
  loaded: boolean;
  rev: number;
  plugins: ClientPlugin[];
  activeTheme: ActiveTheme | null;
  /** 语言包覆盖层的标识：变了要整棵树重新渲染文案；没有语言包时始终为空串 */
  overlayKey: string;
}

const THEME_KEY = 'ledger:plugin-theme';
const SAFE_KEY = 'ledger:safe';
const EMPTY: Snapshot = { loaded: false, rev: -1, plugins: [], activeTheme: null, overlayKey: '' };
let snap: Snapshot = EMPTY;
const listeners = new Set<() => void>();
const emit = (next: Snapshot) => {
  snap = next;
  for (const l of listeners) l();
};

/** 非组件代码（会话管理）跟踪插件列表变化 */
export function subscribePlugins(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * 安全模式：地址带 ?safe=1 时本次会话内不启用任何插件（站内跳转会丢掉查询串，所以记在 sessionStorage）。
 * 首屏防闪烁脚本同样看 ?safe=1，不套插件主题。
 */
export function safeMode(): boolean {
  try {
    if (/(?:^|[?&])safe=1(?:&|$)/.test(location.search)) {
      sessionStorage.setItem(SAFE_KEY, '1');
      return true;
    }
    return sessionStorage.getItem(SAFE_KEY) === '1';
  } catch {
    return /(?:^|[?&])safe=1(?:&|$)/.test(location.search);
  }
}

/** 退出安全模式：清掉会话标记并去掉地址里的 safe=1 后重新载入 */
export function exitSafeMode(): void {
  try {
    sessionStorage.removeItem(SAFE_KEY);
  } catch {
    /* 隐私模式 */
  }
  const url = new URL(location.href);
  url.searchParams.delete('safe');
  location.replace(url.href);
}

/** 可以运行：已启用且未被吊销 */
const enabled = (p: ClientPlugin) => p.status === 'enabled' && p.revoked !== true;

// ---------- 主题包 ----------

/** 当前生效的主题包（目标含 app）；安全模式或没有时为 undefined */
export function activeThemePack(s: Snapshot = snap): ThemePack | undefined {
  const a = s.activeTheme;
  if (!a || safeMode()) return undefined;
  const p = s.plugins.find((x) => x.id === a.pluginId && enabled(x));
  const raw = p?.manifest.contributes.themes?.find((x) => x.id === a.themeId);
  const checked = raw ? validateThemePack(raw) : undefined;
  return checked?.ok && checked.value.targets.includes('app') ? checked.value : undefined;
}

const tokenVars = (v: Partial<Record<string, string>> | undefined) => Object.fromEntries(Object.entries(v ?? {}).map(([k, c]) => [`--${k}`, c as string]));

/** 主题令牌写成一段样式：跟随 data-theme 切换亮暗，不用在切换主题时再改内联样式 */
export function themeCss(light?: Partial<Record<string, string>>, dark?: Partial<Record<string, string>>): string {
  const block = (sel: string, v: Record<string, string>) =>
    Object.keys(v).length
      ? `${sel}{${Object.entries(v)
          .map(([k, c]) => `${k}:${c}`)
          .join(';')}}`
      : '';
  return [block("html:root[data-theme='light']", tokenVars(light)), block("html:root[data-theme='dark']", tokenVars(dark))].join('');
}

/** 首屏脚本可能按本机镜像设过内联令牌：交给样式表后清掉，免得切换亮暗时内联值压住样式表 */
function clearInlineTokens() {
  const st = document.documentElement.style;
  for (const k of THEME_TOKENS) if (st.getPropertyValue(`--${k}`)) st.removeProperty(`--${k}`);
}

const STYLE_ID = 'calends-plugin-theme';

/** 套用或撤下主题；本机镜像只在真有主题时写入，没有时仅删除已存在的旧镜像 */
export function applyTheme(pack: Pick<ThemePack, 'light' | 'dark'> | undefined, mirror = true): void {
  const existing = document.getElementById(STYLE_ID);
  if (!pack) {
    existing?.remove();
    clearInlineTokens();
    if (mirror) {
      try {
        if (localStorage.getItem(THEME_KEY) !== null) localStorage.removeItem(THEME_KEY);
      } catch {
        /* 隐私模式 */
      }
    }
    return;
  }
  const el = existing ?? Object.assign(document.createElement('style'), { id: STYLE_ID });
  el.textContent = themeCss(pack.light, pack.dark);
  if (!existing) document.head.appendChild(el);
  clearInlineTokens();
  if (mirror) {
    try {
      localStorage.setItem(THEME_KEY, JSON.stringify({ light: tokenVars(pack.light), dark: tokenVars(pack.dark) }));
    } catch {
      /* 隐私模式 */
    }
  }
}

// ---------- 语言包 ----------

function applyLocale(s: Snapshot): string {
  if (safeMode()) {
    setLocaleOverlay(locale(), null);
    return '';
  }
  const cur = locale();
  const packs = s.plugins.filter(enabled).flatMap((p) => (p.manifest.contributes.locales ?? []).map((l) => ({ p, l })));
  const exact = packs.filter((x) => x.l.locale === cur);
  const chosen = exact.length ? exact : packs.filter((x) => x.l.locale.split('-')[0] === cur.split('-')[0] && !x.l.locale.includes('-'));
  if (!chosen.length) {
    setLocaleOverlay(cur, null);
    return '';
  }
  const messages = Object.assign({}, ...chosen.map((x) => x.l.messages)) as Record<string, string>;
  setLocaleOverlay(cur, messages);
  return `${cur}:${chosen.map((x) => `${x.p.id}@${x.p.version}`).join(',')}`;
}

/** 当前语言切换后重新挑语言包（由 app.tsx 在语言加载完后调用）；没有语言包时什么都不做 */
export function refreshLocaleOverlay(): void {
  if (!snap.plugins.some((p) => p.manifest.contributes.locales?.length)) return;
  const key = applyLocale(snap);
  if (key !== snap.overlayKey) emit({ ...snap, overlayKey: key });
}

// ---------- 读取 ----------

let inflight: Promise<void> | undefined;
let again = false;

// 别的标签页停用、撤销、升级了插件：这一页要跟着销毁会话，不能等到下一次读写
let channel: BroadcastChannel | undefined;
if (typeof document !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    channel = new BroadcastChannel(`calends:plugins:${base('/')}`);
    channel.onmessage = (e: MessageEvent<{ rev?: unknown }>) => {
      if (snap.loaded && e.data?.rev !== snap.rev) void loadPlugins();
    };
  } catch {
    /* 浏览器策略禁用时靠重新可见复核 */
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && snap.plugins.length) void loadPlugins();
  });
}

/** 读插件列表；失败时保持（或回到）空状态，不报错、不闪烁 */
export function loadPlugins(): Promise<void> {
  // 在途的那次可能是改动之前发出的：读完再读一次
  if (inflight) again = true;
  inflight ??= (async () => {
    try {
      const res = await fetch(base('/api/plugins'), { credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { rev: number; plugins: ClientPlugin[]; activeTheme: ActiveTheme | null };
      // 这一页看到版本变了就告诉其他标签页
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      if (snap.loaded && body.rev !== snap.rev) channel?.postMessage({ rev: body.rev });
      adopt({ loaded: true, rev: body.rev, plugins: Array.isArray(body.plugins) ? body.plugins : [], activeTheme: body.activeTheme ?? null, overlayKey: '' });
    } catch {
      applyTheme(undefined, false);
      if (!snap.loaded) emit({ ...EMPTY, loaded: true });
    } finally {
      inflight = undefined;
      if (again) {
        again = false;
        void loadPlugins();
      }
    }
  })();
  return inflight;
}

/** 服务端响应头里的 plugin_rev 变了就重读（插件管理页的写入之后） */
export function notePluginRev(rev: string | null): void {
  if (rev !== null && Number(rev) !== snap.rev) void loadPlugins();
}

function adopt(next: Snapshot) {
  // 没装插件：不碰样式与本机存储（只清理以前留下的旧镜像），也不设语言覆盖层
  if (!next.plugins.length) {
    if (snap.plugins.length || document.getElementById(STYLE_ID)) applyTheme(undefined);
    else
      try {
        if (localStorage.getItem(THEME_KEY) !== null) applyTheme(undefined);
      } catch {
        /* 隐私模式 */
      }
    if (snap.overlayKey) setLocaleOverlay(locale(), null);
    emit({ ...next, overlayKey: '' });
    return;
  }
  applyTheme(activeThemePack(next));
  emit({ ...next, overlayKey: applyLocale(next) });
}

export function usePlugins(): Snapshot {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snap,
  );
}

export const pluginsSnapshot = () => snap;

// ---------- 贡献点查询 ----------

export type SlotName = 'overview.card' | 'report.card' | 'public.widget';
const SLOT_OF: Record<SlotName, CardSlot> = {
  'overview.card': 'overview',
  'report.card': 'report',
  'public.widget': 'public.widget',
};

/** 某个插槽上已启用插件声明的卡片（每页最多 4 张）；安全模式或没有时为空数组 */
export function cardsFor(s: Snapshot, slot: SlotName): Array<{ plugin: ClientPlugin; card: PluginCardDecl }> {
  if (!s.plugins.length || safeMode()) return [];
  const want = SLOT_OF[slot];
  return s.plugins
    .filter((p) => enabled(p) && p.tier >= 2 && !!p.manifest.main)
    .flatMap((p) => (p.manifest.contributes.cards ?? []).filter((c) => c.slot === want).map((card) => ({ plugin: p, card })))
    .slice(0, 4);
}

export function editorSections(s: Snapshot): Array<{ plugin: ClientPlugin; section: PluginEditorSection }> {
  if (!s.plugins.length || safeMode()) return [];
  return s.plugins.filter(enabled).flatMap((p) => (p.manifest.contributes.editorSections ?? []).map((section) => ({ plugin: p, section })));
}

/** 服务目录包的条目；图标不外链（选用时不带图标，避免账本里存第三方地址） */
export function catalogEntries(s: Snapshot = snap): CatalogPackEntry[] {
  if (!s.plugins.length || safeMode()) return [];
  return s.plugins.filter(enabled).flatMap((p) => (p.manifest.contributes.catalogs ?? []).flatMap((c) => c.services));
}

// ---------- 界面与动作 ----------

/** 能提供界面的插件：已启用、Tier 2 以上、带入口脚本 */
const surfaceHost = (p: ClientPlugin) => enabled(p) && p.tier >= 2 && !!p.manifest.main;

export interface SurfaceEntry {
  plugin: ClientPlugin;
  surface: PluginSurfaceDecl;
}
export interface ActionEntry {
  plugin: ClientPlugin;
  action: PluginActionDecl;
  /** action.opens 指向的界面（nav.page 或 sheet） */
  surface: PluginSurfaceDecl;
}

/** 某个插槽上已启用插件声明的界面；安全模式或没有时为空数组，各处据此保持原样 */
export function surfacesFor(s: Snapshot, slot: SurfaceSlot): SurfaceEntry[] {
  if (!s.plugins.length || safeMode()) return [];
  return s.plugins
    .filter(surfaceHost)
    .flatMap((p) => (p.manifest.contributes.surfaces ?? []).filter((x) => x.slot === slot).map((surface) => ({ plugin: p, surface })));
}

/** 会话与缓存绑定的东西：安装版本、资源哈希、授权与启停。任何一项变了就作废重建 */
export const fingerprint = (p: ClientPlugin) => JSON.stringify([p.version, p.status, p.revoked === true, p.manifest.assets, p.manifest.capabilities]);

/** 插槽要读的数据授权：没授权的插件不挂 */
const SLOT_SCOPE: Partial<Record<SurfaceSlot, string>> = { 'subscription.section': 'subscriptions:summary', 'person.section': 'people:summary' };
export const MAX_SECTIONS = 4;

/** 某个详情末尾插槽的候选（还没按 when 筛） */
export function sectionCandidates(s: Snapshot, slot: SurfaceSlot): SurfaceEntry[] {
  const scope = SLOT_SCOPE[slot];
  return surfacesFor(s, slot).filter(({ plugin }) => !scope || (plugin.manifest.capabilities.data as readonly string[]).includes(scope));
}

/** 每插件每处一块、每处至多 4 块；声明了 when 的只留命中的 */
export function pickSections(candidates: readonly SurfaceEntry[], hit: (entry: SurfaceEntry) => boolean): SurfaceEntry[] {
  const seen = new Set<string>();
  const out: SurfaceEntry[] = [];
  for (const entry of candidates) {
    if (out.length >= MAX_SECTIONS) break;
    if (seen.has(entry.plugin.id) || !hit(entry)) continue;
    seen.add(entry.plugin.id);
    out.push(entry);
  }
  return out;
}

export function findSurface(s: Snapshot, pluginId: string, surfaceId: string): SurfaceEntry | undefined {
  if (safeMode()) return undefined;
  const plugin = s.plugins.find((p) => p.id === pluginId && surfaceHost(p));
  const surface = plugin?.manifest.contributes.surfaces?.find((x) => x.id === surfaceId);
  return plugin && surface ? { plugin, surface } : undefined;
}

export function actionsFor(s: Snapshot, on: ActionTarget): ActionEntry[] {
  if (!s.plugins.length || safeMode()) return [];
  // 订阅上的入口会把订阅 id 交给插件：没有订阅读取权限的不给
  const allowed = (p: (typeof s.plugins)[number]) =>
    on !== 'subscription' || (p.manifest.capabilities.data as readonly string[]).includes('subscriptions:summary');
  return s.plugins
    .filter((p) => surfaceHost(p) && allowed(p))
    .flatMap((p) =>
      (p.manifest.contributes.actions ?? [])
        .filter((a) => a.on === on)
        .flatMap((action) => {
          const surface = p.manifest.contributes.surfaces?.find((x) => x.id === action.opens);
          return surface ? [{ plugin: p, action, surface }] : [];
        }),
    );
}

/** 插件自带标题按当前语言取 */
export const titleOf = (title: LocalizedTitle) => titleText(title, locale());

/** 插件整页的路由：plugins/<插件 ID>/<界面 ID> */
export const pluginPagePath = (pluginId: string, surfaceId: string) => `plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(surfaceId)}`;
/** 合租页 family.mode 界面的路由：family/view/<插件 ID>/<界面 ID> */
export const familyViewPath = (pluginId: string, surfaceId: string) => `family/view/${encodeURIComponent(pluginId)}/${encodeURIComponent(surfaceId)}`;
/** 嵌入界面在切换器里的键：plugin:<插件 ID>:<界面 ID> */
export const pluginViewKey = (pluginId: string, surfaceId: string) => `plugin:${pluginId}:${surfaceId}`;
