import { commandLabel, focusPageSearch, pageShortcut, preventBrowserSave } from './keyboard.ts';
import { KeyboardHelp } from './components/KeyboardHelp.tsx';
import { isPasskeyCancellation } from './passkey-autofill.ts';
import { base } from './base.ts';
import { createRoot } from 'react-dom/client';
import { Component, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { addDays, currentPhase, currentPrice, diffDays, effectiveStatus, nextRenewals, isStopped } from '../../shared/billing.ts';
import { bundleSource, bundleView, isFreeBundlePhase } from '../../shared/bundle.ts';
import { money, nearDate, setSignedAmounts } from '../../shared/format.ts';
import { avatarOf, type AppState, type Subscription } from '../../shared/types.ts';
import { IconButton } from './components/ui.tsx';
import { AiSwitch, Dock, type MobileItem } from './components/MobileNav.tsx';
import { mobileKey, mobileNav, navPath, WIDE_DOCK } from './mobile-nav.ts';
import { AskLayer, TipLayer, Toasts } from './components/overlays.tsx';
import { Icon } from './components/icons.tsx';
import { SubIcon } from './components/marks.tsx';
import { useMedia } from './components/inputs.tsx';
import { authStatus, boot, getState, login, loginPasskey, saveSettings, setupPassword, startPasskeyAutofill, today, useStore } from './store.ts';
import { run } from './toast.ts';
import { autoCheckUpdate, availableUpdate, useUpdateState } from './update-check.ts';
import { usePref } from './prefs.ts';
import { allCurrencies, setOrig, usedCurrencies, useOrig } from './display.ts';
import { syncCategories } from './derive.ts';
import { CurrencyPicker } from './components/CurrencyPicker.tsx';
import { THEME_LABEL, ThemeIcon, useThemeMode, type ThemeMode } from './theme.tsx';
import './heroui.css';
import './styles.css';
import { loadAi, loadAssistant, loadCalendar, loadFiles, loadWallet, MODULES, ROUTES, SETTINGS } from './modules.tsx';
import { coreNav, moduleFor, pluginCommands, routeFor, shownPluginNav, type AppContext } from './registry.ts';
import { Detail } from './views/Detail.tsx';
import { Editor } from './views/Editor.tsx';
import { newSub } from './views/editor/new-sub.ts';
import { IcsSheet } from './views/Settings.tsx';
import { countPage, startTelemetry } from './telemetry.ts';
import { currentRoute, go as navigate, href, initRouter, loginNext, onRoute, replaceRoute } from './router.ts';
import { locale, t } from '../../shared/i18n.ts';
import { initialLocale, loadLocale, preferredLocale } from './i18n.ts';
import { loadPlugins, refreshLocaleOverlay, usePlugins } from './plugins/runtime.ts';
import { PublicSnapshotPublisher } from './plugins/CardSpecRenderer.tsx';
import { PluginNav, runPluginAction } from './plugins/PluginNav.tsx';
import { cardBusy, hostUi, subscribeHostUi } from './plugins/host-ui.ts';
import { setSubscriptionOpener } from './plugins/navigate.ts';
import { fly } from './components/fly.ts';
import { flyName, leave, standing, visit, type Stop } from './trail.ts';
import { monthEnd } from '../../shared/metrics.ts';
import { paymentRouteAt } from '../../shared/payment-chain.ts';
import { useTextSearch } from './use-search.ts';
import { installTitleTips } from './components/title-tips.ts';

const loadReview = () => import('./views/Review.tsx');
const loadOAuthAuthorize = () => import('./views/OAuthAuthorize.tsx');
/** 账户弹窗和钱包页在同一个分包里。先取到再打开，不用 lazy：它第一次显示会晚约 0.3 秒，点的那张卡接不上弹窗里的 */
let AccountSheet: typeof import('./views/Wallet.tsx').AccountSheet | undefined;
const withAccountSheet = async (open: () => void) => {
  AccountSheet ??= (await loadWallet()).AccountSheet;
  open();
};
const Review = lazy(() => loadReview().then((m) => ({ default: m.Review })));
const OAuthAuthorize = lazy(() => loadOAuthAuthorize().then((m) => ({ default: m.OAuthAuthorize })));
// 插件打开的弹窗与确认卡：没装插件时永远用不到
const PluginHostLayer = lazy(() => import('./plugins/PluginHostLayer.tsx').then((m) => ({ default: m.PluginHostLayer })));
function prefetchViews() {
  const run = () => [loadCalendar, loadWallet, loadAi, loadReview, loadAssistant, loadFiles].forEach((load) => void load().catch(() => {}));
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 3000 });
  else setTimeout(run, 1500);
}

/**
 * 手机导航：助手与连接合成一个入口，名称同桌面「助手」（只读时没有助手，退回「连接」）；底栏按侧边栏顺序放前 4 项，其余进「更多」；
 * wide（平板、横屏）时模块全部上底栏
 */
function mobileOf(st: AppState['settings'], ro: boolean, wide: boolean) {
  const shown = coreNav(MODULES, st).filter((n) => !(ro && n.phoneNeedsWrite));
  const hasAssistant = shown.some((n) => n.path === 'assistant');
  const hasConnect = shown.some((n) => n.path === 'connect');
  const paths = shown.map((n) => n.path);
  const item = (key: string): MobileItem => {
    const n = shown.find((x) => x.path === navPath(key, paths))!;
    // 手机上的圆按钮与底栏放不下全称，用短名
    return { key, path: n.path, label: t(`app.navShort.${n.labelKey}`), icon: n.icon };
  };
  const { bar, more } = mobileNav(paths, wide ? Infinity : undefined);
  return { bar: bar.map(item), more: more.map(item), aiSwitch: hasAssistant && hasConnect };
}

function useRoute() {
  const [r, setR] = useState(currentRoute());
  const last = useRef(r);
  useEffect(
    () =>
      onRoute(() => {
        const next = currentRoute();
        // 再点一次当前页回到起点；助手的起点是底部的最新对话，由助手页自己定位（见 Assistant 的 jump）
        const same = last.current === next;
        last.current = next;
        setR(next);
        if (!(same && next === 'assistant')) window.scrollTo({ top: 0 });
      }),
    [],
  );
  return r;
}

/** 整页提示（连不上且没有缓存、页面出错）：沿用登录页的卡片，只给重试，不出现密码框 */
function Notice({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="login">
      <div className="login-card fade-in">
        <img src={base('/icons/icon-192.png')} alt="" />
        <h1>{t('app.name')}</h1>
        <p>{text}</p>
        <button type="button" className="btn primary lg" onClick={onRetry}>
          {t('app.reload')}
        </button>
      </div>
    </div>
  );
}

/** 渲染出错时不留白屏：整页提示并可重新加载；正常渲染时不包任何元素 */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error(error);
  }
  render() {
    return this.state.failed ? <Notice text={t('app.crashed')} onRetry={() => location.reload()} /> : this.props.children;
  }
}

function Login() {
  const [status, setStatus] = useState<{ needsSetup: boolean; passkeys: number }>();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [token, setToken] = useState('');
  // 服务端只认密码；账号固定，界面上不显示。字段仍是可编辑的普通输入框，只读字段会被 Safari 与密码管理器跳过，账号密码就存不成一条
  const account = `owner@${location.hostname}`;
  const [err, setErr] = useState<string>();
  /** 正在进行的那种登录：只有被点的按钮显示「验证中」 */
  const [busy, setBusy] = useState<'password' | 'passkey'>();
  const autofill = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    authStatus().then(setStatus, () => setStatus({ needsSetup: false, passkeys: 0 }));
  }, []);
  const go = async (kind: 'password' | 'passkey', fn: () => Promise<void>) => {
    autofill.current?.();
    setBusy(kind);
    setErr(undefined);
    try {
      await fn();
    } catch (x) {
      // 用户在系统弹窗里取消 Passkey 不算错误
      if (!isPasskeyCancellation(x)) setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(undefined);
    }
  };
  const setupMode = status?.needsSetup;
  const mismatch = setupMode && pw2 !== '' && pw !== pw2;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void go('password', () => (setupMode ? setupPassword(token.trim(), pw) : login(pw)));
  };
  const canPasskey = !setupMode && !!status?.passkeys && typeof window.PublicKeyCredential === 'function';
  useEffect(() => {
    if (!canPasskey || busy) return;
    const stop = startPasskeyAutofill((x) => setErr(x instanceof Error ? x.message : String(x)));
    autofill.current = stop;
    return stop;
  }, [canPasskey, busy]);
  return (
    <div className="login">
      <form className="login-card fade-in" onSubmit={submit}>
        <img src={base('/icons/icon-192.png')} alt="" />
        <h1>{t('app.name')}</h1>
        <p>{setupMode ? t('app.login.setupHint') : t('app.login.tagline')}</p>
        <input
          name="username"
          type="text"
          className="login-account"
          tabIndex={-1}
          aria-hidden="true"
          aria-label={t('app.login.username')}
          autoComplete={setupMode ? 'username' : 'username webauthn'}
          value={account}
          onChange={() => {}}
        />
        {setupMode && (
          <input
            type="password"
            autoComplete="off"
            aria-label={t('app.login.setupToken')}
            placeholder={t('app.login.setupToken')}
            value={token}
            onChange={(e) => setToken((e.target as HTMLInputElement).value)}
          />
        )}
        <input
          type="password"
          autoFocus
          name="password"
          aria-label={setupMode ? t('app.login.newPassword') : t('app.login.password')}
          autoComplete={setupMode ? 'new-password' : 'current-password webauthn'}
          placeholder={setupMode ? t('app.login.newPassword') : t('app.login.password')}
          value={pw}
          onChange={(e) => setPw((e.target as HTMLInputElement).value)}
        />
        {setupMode && (
          <input
            type="password"
            autoComplete="new-password"
            aria-label={t('app.login.again')}
            placeholder={t('app.login.again')}
            value={pw2}
            onChange={(e) => setPw2((e.target as HTMLInputElement).value)}
          />
        )}
        {(err || mismatch) && (
          <div className="red" style={{ fontSize: 'var(--fs-2)' }}>
            {mismatch ? t('app.login.mismatch') : err}
          </div>
        )}
        <button className="btn primary lg" disabled={!status || !pw || !!busy || (setupMode && (!token || pw.length < 8 || pw !== pw2))}>
          {busy === 'password' ? t('app.login.verifying') : setupMode ? t('app.login.setupEnter') : t('app.login.enter')}
        </button>
        {canPasskey && (
          <button type="button" className="btn lg" disabled={!!busy} onClick={() => go('passkey', () => loginPasskey())}>
            <Icon name="key" /> {busy === 'passkey' ? t('app.login.verifying') : t('app.login.passkey')}
          </button>
        )}
      </form>
    </div>
  );
}

function Sidebar({
  state,
  route,
  d,
  theme,
  toggleTheme,
  onOpen,
  onAdd,
  onSearch,
  onCollapse,
  inert,
  offline,
}: {
  state: AppState;
  route: string;
  d: string;
  theme: ThemeMode;
  toggleTheme: () => void;
  onOpen: (s: Subscription) => void;
  onAdd: () => void;
  onSearch: () => void;
  onCollapse: () => void;
  inert?: boolean;
  offline?: boolean;
}) {
  const update = availableUpdate(useUpdateState());
  // 即将扣款：像聊天记录一样列在导航下方；往后看 0 天表示看到本月月底
  const days = state.settings.upcomingDays ?? 45;
  const horizon = days === 0 ? monthEnd(d.slice(0, 7)) : addDays(d, days);
  const upcoming = state.subscriptions
    .filter((s) => !s.proxy) // 代付在「代付」页单独管
    .flatMap((s) => {
      const renewals = nextRenewals(bundleView(s, state.subscriptions), d, horizon, !state.readonly);
      return renewals.map(({ date, kind }) => ({ s, date, kind, parallel: renewals.length > 1 }));
    })
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 12);
  const showUpcoming = state.settings.sidebarUpcoming !== false;
  return (
    <aside className="sidebar" inert={inert}>
      <div className="sb-top">
        <a className="sb-mark" href={href('overview')}>
          <img src={base(avatarOf(state.settings))} alt="" />
          {t('app.name')}
          {offline && <span className="badge orange">{t('app.offline')}</span>}
        </a>
        <IconButton className="sb-btn sb-toggle" onClick={onCollapse} title={t('app.sidebar.collapse')} aria-label={t('app.sidebar.collapse')}>
          <Icon name="sidebar" />
        </IconButton>
      </div>
      {!state.readonly && (
        <button className="side-item" onClick={onAdd}>
          <Icon name="compose" />
          <span>{t('app.sidebar.new')}</span>
          <kbd>N</kbd>
        </button>
      )}
      <button className="side-item" onClick={onSearch}>
        <Icon name="search" />
        <span>{t('app.sidebar.search')}</span>
        <kbd>{commandLabel()}K</kbd>
      </button>
      <div className="side-gap" />
      {coreNav(MODULES, state.settings).map((n) => {
        const active = moduleFor(MODULES, route)?.id === n.path;
        return (
          <a key={n.path} className={`side-item ${active ? 'active' : ''}`} href={href(n.path)}>
            <Icon name={n.icon} active={active} />
            <span>{n.label}</span>
          </a>
        );
      })}
      <PluginNav route={route} hiddenNav={state.settings.hiddenNav} />
      <div className="side-scroll side-recent">
        {showUpcoming && upcoming.length > 0 && <div className="side-label">{t('app.sidebar.upcoming')}</div>}
        {showUpcoming &&
          upcoming.map(({ s, date, kind, parallel }) => {
            const days = diffDays(d, date);
            return (
              <button key={`${s.id}-${kind}`} className={`side-item ${days <= 3 ? 'soon' : ''}`} title={s.name} onClick={() => onOpen(s)}>
                <SubIcon sub={s} size={18} />
                <span>{s.name}</span>
                <small>
                  {kind === 'manual' && days >= 0 && <span>{t('list.badge.manual')}</span>}
                  {kind === 'auto' && parallel && <span>{t('editor.renewal.auto')}</span>}
                  {days < 0 ? t('list.manualOverdue', { count: -days }) : nearDate(date, d)}
                </small>
              </button>
            );
          })}
      </div>
      <div className="side-foot">
        <CurrencyItem state={state} />
        <button className="side-item theme-item" onClick={toggleTheme}>
          <ThemeIcon mode={theme} size={17} />
          <span>{t('app.sidebar.theme')}</span>
          <small>{THEME_LABEL[theme]}</small>
        </button>
        {!state.readonly && (
          <a className={`side-item ${moduleFor([SETTINGS], route) ? 'active' : ''}`} href={href('settings')}>
            <Icon name="gear" active={!!moduleFor([SETTINGS], route)} />
            <span>{t('app.nav.settings')}</span>
            {update && <span className="side-dot" role="img" aria-label={t('settings.update.available')} />}
          </a>
        )}
      </div>
    </aside>
  );
}

/**
 * 侧边栏「货币」：点开直接是下拉。原币 = 列表按各自币种显示；选一种货币 = 全站统计按它折算，列表也换成它。
 * 原币只影响显示，统计仍沿用上次选的货币。
 */
function CurrencyItem({ state, arc }: { state: AppState; arc?: boolean }) {
  const orig = useOrig();
  const base = state.settings.baseCurrency;
  const value = orig ? 'orig' : base;
  // 常用在前；其余按代码排序，汇率接口支持的全部列出
  const used = usedCurrencies(state).filter((c) => state.fx.rates[c]);
  const rest = allCurrencies(state.fx.rates).filter((c) => !used.includes(c));
  const pick = (v: string) => {
    if (v === 'orig') return setOrig(true);
    setOrig(false);
    if (v !== base && !state.readonly) run(() => saveSettings({ baseCurrency: v }));
  };
  return <CurrencyPicker value={value} used={used} all={rest} onChange={pick} arc={arc} />;
}

/** ⌘K 搜索：订阅、页面、操作 */
function Palette({
  state,
  d,
  onClose,
  onOpen,
  onAdd,
}: {
  state: AppState;
  d: string;
  onClose: () => void;
  onOpen: (s: Subscription) => void;
  onAdd: () => void;
}) {
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const lower = q.trim().toLowerCase();
  const haystack = (s: Subscription) => {
    const m = state.methods.find((x) => x.id === paymentRouteAt(currentPhase(s, d), d).methodId)?.name ?? '';
    const parent = bundleSource(s, state.subscriptions, d)?.parent.name ?? '';
    const perks = (s.perks ?? [])
      .flatMap((p) => [p.name, p.note])
      .filter(Boolean)
      .join(' ');
    return `${s.name} ${s.category} ${s.tags.join(' ')} ${m} ${s.region ?? ''} ${s.notes ?? ''} ${s.proxy?.forName ?? ''} ${parent} ${perks}`;
  };
  const nav = [...coreNav(MODULES, state.settings), { path: 'settings', label: t('app.nav.settings'), icon: 'gear' }];
  const addKeywords = t('app.palette.addKeywords');
  // 插件命令：没有时是空数组，搜索索引与条目都与原来一样
  const commands = pluginCommands(usePlugins());
  const matches = useTextSearch([...state.subscriptions.map(haystack), ...nav.map((n) => n.label), addKeywords, ...commands.map((c) => c.label)]);
  const subs = state.subscriptions
    // Multiple words must all match, as before.
    .filter((s) => !lower || lower.split(/\s+/).every((w) => matches(w, haystack(s))))
    .sort(
      (a, b) =>
        (isStopped(effectiveStatus(bundleView(a, state.subscriptions), d)) ? 1 : 0) -
        (isStopped(effectiveStatus(bundleView(b, state.subscriptions), d)) ? 1 : 0),
    )
    .slice(0, 8);
  const pages = nav.filter((n) => matches(lower, n.label));
  const items: Array<{ key: string; run: () => void; el: React.JSX.Element }> = [
    ...subs.map((s) => {
      const view = bundleView(s, state.subscriptions);
      const cur = currentPhase(view, d);
      return {
        key: s.id,
        run: () => onOpen(s),
        el: (
          <>
            <SubIcon sub={s} size={24} />
            {s.name}
            <small>{isFreeBundlePhase(cur) ? t('list.badge.included') : money(currentPrice(view, d), cur.currency)}</small>
          </>
        ),
      };
    }),
    ...pages.map((n) => ({
      key: n.path,
      run: () => navigate(n.path),
      el: (
        <>
          <Icon name={n.icon} />
          {n.label}
          <small>{t('app.palette.page')}</small>
        </>
      ),
    })),
    ...commands
      .filter((c) => matches(lower, c.label))
      .map((c) => ({
        key: c.key,
        run: () => runPluginAction(c.entry),
        el: (
          <>
            <Icon name={c.icon} />
            {c.label}
            <small>{c.source}</small>
          </>
        ),
      })),
    ...(!state.readonly && matches(lower, addKeywords)
      ? [
          {
            key: 'add',
            run: onAdd,
            el: (
              <>
                <Icon name="compose" />
                {t('app.palette.add')}
                <small>N</small>
              </>
            ),
          },
        ]
      : []),
  ];
  const go = (k: number) => {
    items[k]?.run();
    onClose();
  };
  // autoFocus 只在首次挂载可靠，第二次打开时手动聚焦
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="palette" role="dialog" aria-modal="true">
        <input
          ref={input}
          placeholder={t('app.palette.placeholder')}
          value={q}
          onChange={(e) => {
            setQ((e.target as HTMLInputElement).value);
            setI(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setI(Math.min(items.length - 1, i + 1));
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setI(Math.max(0, i - 1));
            }
            if (e.key === 'Enter') go(i);
            if (e.key === 'Escape') onClose();
          }}
        />
        <div className="palette-list">
          {items.length === 0 && <div className="pal-group">{t('app.palette.empty')}</div>}
          {items.map((it, k) => (
            <button key={it.key} className={`pal-item ${k === i ? 'on' : ''}`} onMouseEnter={() => setI(k)} onClick={() => go(k)}>
              {it.el}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function App() {
  const { phase, state, error } = useStore();
  const route = useRoute();
  const [theme, toggleTheme] = useThemeMode();
  const [editing, setEditing] = useState<Subscription | null>(null);
  // 点开的订阅详情和账户弹窗，按点进去的先后；关掉一层回到上一层（见 trail.ts）
  const [trail, setTrail] = useState<Stop[]>([]);
  // 从详情点「编辑」时记下走到哪了，编辑关闭后回到原处，直接看到改动效果（订阅删掉了就回到它的上一层）
  const [backTo, setBackTo] = useState<Stop[] | null>(null);
  const [review, setReview] = useState<string | null>(null);
  const [ics, setIcs] = useState(false);
  const [palette, setPalette] = useState(false);
  const [keyboardHelp, setKeyboardHelp] = useState(false);
  const goTo = (stop: Stop) => {
    setMore(false);
    fly(flyName(stop.kind, stop.id), () => setTrail((t) => visit(t, stop)));
  };
  const close = (stop: Stop) => fly(flyName(stop.kind, stop.id), () => setTrail((t) => leave(t, stop)), true);
  const layers = state ? standing(trail, state) : [];
  const top = layers.at(-1);
  const viewId = top?.kind === 'sub' ? top.id : null;
  const editFromDetail = () => {
    const sub = state?.subscriptions.find((s) => s.id === viewId);
    if (!sub || state?.readonly) return;
    setBackTo(trail);
    setTrail([]);
    setEditing(sub);
  };
  const [collapsedPref, setCollapsedPref] = usePref<'0' | '1'>('sidebar-collapsed', '0', (v): v is '0' | '1' => v === '0' || v === '1');
  const collapsed = collapsedPref === '1';
  const setCollapsed = (v: boolean) => setCollapsedPref(v ? '1' : '0');
  const [more, setMore] = useState(false);
  const pluginLayers = useSyncExternalStore(subscribeHostUi, () => !!hostUi().card || hostUi().layers.length > 0);
  const pluginMore: MobileItem[] = shownPluginNav(usePlugins(), state?.settings.hiddenNav).map(({ path, label, icon }) => ({ key: path, path, label, icon }));
  const loaded = !!state;
  useEffect(() => {
    if (loaded) prefetchViews();
  }, [loaded]);
  // 检查更新只在登录后的应用里做（公开页是另一个入口，不引入）；只读演示没有设置页，不查
  const checkUpdates = loaded && !state.readonly;
  // 插件列表：只在登录后的完整账本里读；读不到（离线、旧服务器）当作没有插件
  useEffect(() => {
    if (checkUpdates) void loadPlugins();
  }, [checkUpdates]);
  useEffect(() => {
    if (!checkUpdates) return;
    autoCheckUpdate();
    // 标签页或 PWA 长时间开着：回到前台时再按间隔查一次
    const onVisible = () => {
      if (document.visibilityState === 'visible') autoCheckUpdate();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [checkUpdates]);
  // 匿名使用统计：同样只在登录后的应用里记；开关和发送在服务端
  useEffect(() => {
    if (checkUpdates) startTelemetry();
  }, [checkUpdates]);
  useEffect(() => {
    if (checkUpdates) countPage(route);
  }, [checkUpdates, route]);
  // 窄屏：侧边栏换成底栏 +「更多」
  const narrow = useMedia('(max-width: 860px)');
  const wideDock = useMedia(WIDE_DOCK);
  useEffect(() => {
    if (!narrow) setMore(false);
  }, [narrow]);
  useEffect(() => setMore(false), [route]);
  // 插件页 ui.navigate 的唯一出口：只能打开订阅详情（宿主已核对存在且非代付）
  useEffect(() => {
    setSubscriptionOpener((id) => {
      setMore(false);
      setTrail((t) => visit(t, { kind: 'sub', id }));
    });
    return () => setSubscriptionOpener(undefined);
  }, []);
  // 未登录：除登录页外都跳到 /login 并记下原地址（含查询串，供 OAuth 授权回调复用）；根路径在开了公开页时让访客看公开页
  useEffect(() => {
    if (phase !== 'login' || route === 'login') return;
    if (route) return replaceRoute(`login?next=${encodeURIComponent(`${route}${location.search}`)}`);
    authStatus().then(
      (s) => (s.publicView ? location.replace(base('/public')) : replaceRoute('login')),
      () => replaceRoute('login'),
    );
  }, [phase, route]);
  // 根路径和登录页都不是页面：登录后回到原地址，否则去设置里的启动页（默认概览）
  useEffect(() => {
    if (!state || (route !== '' && route !== 'login')) return;
    const sp = state.settings.startPage;
    const start = sp && coreNav(MODULES, state.settings).some((n) => n.path === sp) ? sp : 'overview';
    replaceRoute((route === 'login' && loginNext()) || start);
  }, [state, route]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 插件确认卡打开时冻结应用快捷键与新弹窗
      if (cardBusy()) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(true);
        return;
      }
      // ⌘B 折叠或展开侧栏（旧的 ⌘\ 保留）；窄屏没有侧栏
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'b' || e.key === '\\')) {
        e.preventDefault();
        if (!narrow) setCollapsed(!collapsed);
        return;
      }
      // 只认这条订阅自己的详情：它上面又叠了合租、插件等弹窗时不响应
      const detail = viewId ? document.querySelector<HTMLElement>(`.scrim:not(.covered) .dt[data-sub="${CSS.escape(viewId)}"]`) : null;
      const action = pageShortcut(e, detail);
      if (action === 'edit') {
        e.preventDefault();
        editFromDetail();
      } else if (action === 'search') {
        e.preventDefault();
        if (!focusPageSearch(document)) setPalette(true);
      } else if (action === 'help') {
        e.preventDefault();
        setKeyboardHelp(true);
      } else if (action === 'new' && state && !state.readonly) {
        e.preventDefault();
        setEditing(newSub(today(), state.settings.defaultMethodId, state.settings.baseCurrency, state.methods));
      } else if (typeof action === 'number' && state) {
        const target = coreNav(MODULES, state.settings)[action - 1];
        if (target) navigate(target.path);
      }
    };
    // 可以带着草稿（AI 助手「编辑后添加」）
    const onAdd = (e: Event) =>
      state &&
      !state.readonly &&
      !cardBusy() &&
      setEditing(
        (e as CustomEvent<Subscription | undefined>).detail ?? newSub(today(), state?.settings.defaultMethodId, state?.settings.baseCurrency, state?.methods),
      );
    document.addEventListener('keydown', onKey);
    document.addEventListener('keydown', preventBrowserSave, true);
    window.addEventListener('ledger:add', onAdd);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', preventBrowserSave, true);
      window.removeEventListener('ledger:add', onAdd);
    };
  }, [state, collapsed, narrow, editing, viewId, review, ics, palette]);

  if (phase === 'loading' || (phase === 'login' && route !== 'login')) return <div className="login" />;
  // 连不上又没有缓存：只提示离线并可重试，不显示登录表单（此时输入密码也无法验证）
  if (phase === 'offline' && !state) return <Notice text={t('app.offlineError', { error: error ?? '' })} onRetry={() => void boot()} />;
  if (phase === 'login' || !state) return <Login />;
  // 分类表（图标、颜色、顺序）先于各页面同步，页面里按分类名直接查
  syncCategories(state);

  // OAuth 2.1 授权确认页独立居中渲染，不带侧边栏和底栏，方便系统浏览器/弹窗与 iOS ASWebAuthenticationSession 内直接操作
  if (route === 'oauth/authorize') {
    return (
      <>
        <Suspense fallback={<div className="login" />}>
          <OAuthAuthorize state={state} />
        </Suspense>
        <Toasts />
      </>
    );
  }

  const d = today();
  const ro = !!state.readonly;
  const open = (s: Subscription) => goTo({ kind: 'sub', id: s.id });
  const openMethod = (id: string) => void run(() => withAccountSheet(() => goTo({ kind: 'method', id })));
  const add = () => {
    setEditing(newSub(d, state?.settings.defaultMethodId, state?.settings.baseCurrency, state?.methods));
  };
  const mobile = narrow ? mobileOf(state.settings, ro, wideDock) : null;
  // 插件页只进「更多」，不占底栏胶囊的位置
  const mobileMore = mobile && pluginMore.length ? [...mobile.more, ...pluginMore] : mobile?.more;
  // 手机端 AI 入口里的「助手 | 连接」切换
  const aiSwitch = mobile?.aiSwitch ? <AiSwitch route={route} /> : undefined;

  const app: AppContext = {
    route,
    state,
    today: d,
    readonly: ro,
    onOpen: open,
    onOpenMethod: openMethod,
    onAdd: add,
    onIcs: () => setIcs(true),
    onReview: (y) => setReview(String(y)),
    switcher: aiSwitch,
  };
  const match = routeFor(ROUTES, route);
  const view = match ? match.render(app) : null;
  // 不认识的地址回到概览，地址栏也一并改正；根路径与登录页等上面的副作用跳到启动页或原地址
  if (!match && route !== '' && route !== 'login') queueMicrotask(() => replaceRoute('overview'));
  // 手机底栏与「更多」按模块高亮（助手与连接合一），插件页按路由
  const owner = moduleFor(MODULES, route);

  const sidebar = (
    <Sidebar
      inert={narrow || collapsed}
      offline={phase === 'offline'}
      state={state}
      route={route}
      d={d}
      theme={theme}
      toggleTheme={toggleTheme}
      onOpen={open}
      onAdd={add}
      onSearch={() => setPalette(true)}
      onCollapse={() => setCollapsed(true)}
    />
  );

  return (
    <div className={`app ${collapsed ? 'collapsed' : ''}`}>
      {sidebar}
      <div className="main">
        {collapsed && (
          <IconButton
            className="sb-btn sb-toggle reopen"
            onClick={() => setCollapsed(false)}
            title={t('app.sidebar.expand')}
            aria-label={t('app.sidebar.expand')}
          >
            <Icon name="sidebar" />
          </IconButton>
        )}
        <Suspense fallback={null}>{view}</Suspense>
        {!ro && <PublicSnapshotPublisher state={state} today={d} />}
      </div>
      {mobile && (
        <Dock
          bar={mobile.bar}
          more={mobileMore!}
          active={owner ? mobileKey(owner.id) : route}
          settingsActive={!!moduleFor([SETTINGS], route)}
          open={more}
          onOpen={setMore}
          currency={<CurrencyItem state={state} arc />}
          theme={theme}
          toggleTheme={toggleTheme}
          settings={!ro}
          onAdd={ro ? undefined : add}
        />
      )}

      {layers.map((stop) =>
        stop.kind === 'sub' ? (
          <Detail
            key={`sub ${stop.id}`}
            sub={state.subscriptions.find((s) => s.id === stop.id)!}
            state={state}
            today={d}
            onEdit={editFromDetail}
            onOpen={open}
            onOpenMethod={openMethod}
            onLeave={() => setTrail([])}
            onClose={() => close(stop)}
          />
        ) : (
          AccountSheet && (
            <AccountSheet key={`method ${stop.id}`} id={stop.id} state={state} today={d} onOpen={open} onOpenMethod={openMethod} onClose={() => close(stop)} />
          )
        ),
      )}
      {editing && (
        <Editor
          key={editing.id}
          sub={editing}
          state={state}
          today={d}
          onClose={() => {
            setEditing(null);
            // 不是从这里的详情进的编辑（插件叠出来的详情）时，下面开着的弹窗不动
            if (backTo) setTrail(standing(backTo, getState()));
            setBackTo(null);
          }}
        />
      )}
      {review && (
        <Suspense fallback={null}>
          <Review state={state} today={d} year={review} onClose={() => setReview(null)} />
        </Suspense>
      )}
      {ics && <IcsSheet state={state} onClose={() => setIcs(false)} />}
      {palette && <Palette state={state} d={d} onClose={() => setPalette(false)} onOpen={open} onAdd={add} />}
      {keyboardHelp && <KeyboardHelp onClose={() => setKeyboardHelp(false)} />}
      {pluginLayers && (
        <Suspense fallback={null}>
          <PluginHostLayer state={state} today={d} onEdit={setEditing} onOpen={open} onOpenMethod={openMethod} />
        </Suspense>
      )}
      <Toasts />
      <TipLayer />
      <AskLayer />
    </div>
  );
}

/** 语言跟着设置走：设置变了就加载新语言包，并整棵树重新挂载 */
function Root() {
  const { state } = useStore();
  const [loc, setLoc] = useState(locale());
  const want = state ? preferredLocale(state.settings.language) : loc;
  const signed = state?.settings.signedAmounts !== false;
  setSignedAmounts(signed);
  const red = state?.settings.gainColor === 'red';
  // 插件语言包变了：整棵树按新文案重新挂载；没有语言包时始终为空串，key 与原来一样
  const { overlayKey } = usePlugins();
  useEffect(() => {
    if (red) document.documentElement.dataset.gain = 'red';
    else delete document.documentElement.dataset.gain;
  }, [red]);
  useEffect(() => {
    if (want !== loc)
      void loadLocale(want).then(() => {
        refreshLocaleOverlay();
        setLoc(want);
      });
    document.title = t('app.name');
    // 跟随浏览器时，把实际用的语言记到设置里，提醒邮件和 MCP 用同一种
    if (state && !state.readonly && !state.settings.language && state.settings.languageSeen !== want) void saveSettings({ languageSeen: want }).catch(() => {});
    // 记下站点地址，定时提醒里的链接要用（本地开发不记）
    if (
      state &&
      !state.readonly &&
      state.settings.siteUrl !== `${location.origin}${base('/').replace(/\/$/, '')}` &&
      !/^http:\/\/(localhost|127\.)/.test(location.origin)
    )
      void saveSettings({ siteUrl: `${location.origin}${base('/').replace(/\/$/, '')}` }).catch(() => {});
  }, [want, loc]);
  return (
    <ErrorBoundary>
      <App key={overlayKey ? `${loc}:${signed}:${overlayKey}` : `${loc}:${signed}`} />
    </ErrorBoundary>
  );
}

initRouter();
void loadLocale(initialLocale()).then(() => {
  installTitleTips();
  createRoot(document.getElementById('app')!).render(<Root />);
  // 根路径和登录页要按当前会话分流。旧缓存不能抢先把访客带到已登录的启动页。
  const route = currentRoute();
  void boot({ waitForSession: route === '' || route === 'login' });
});
