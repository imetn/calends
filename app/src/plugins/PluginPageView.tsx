// 插件独立页（nav.page）：路由 plugins/<插件>/<页面>，可带 ?subId= 行操作上下文。按需加载，没装插件时永远不会进到这里。
// 页面本身跑在服务端自写的引导页里（/api/plugins/page-boot，sandbox="allow-scripts" 的不透明来源，connect-src 'none'），
// 宿主带会话取页面源码、核对清单 SHA-256 后经 postMessage 交过去。引导页的一切请求都回到这里，由宿主按插件授权代办：
// getData 只给 maskForPlugin 的投影，kv 与 records 走插件自己的存储接口，propose 弹宿主原生的确认卡，ui.* 由宿主限流与清洗。
// 全部限制都在宿主这边执行（插件与引导脚本共享同一个 window，引导页里的检查不可信）：单次 15 秒超时、最多 16 个挂起、
// 每秒频控（快捷键消息同样计入）、单条参数 64 KiB，页面卸载时作废所有挂起的调用。每次调用绑定一个一次性令牌与 AbortController：
// 超时即中止对应的请求，迟到的结果对不上令牌一律丢弃，复用的 callId 也结算不了旧调用。创建提案的请求 15 秒超时，等用户确认不计时。
// 主题令牌按计算值推送，亮暗、主题包与涨跌配色变化时重推。10 秒握手不成功就显示重试。
import { Component, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { locale, t } from '../../../shared/i18n.ts';
import { COLLECTION_ID_RE, PLUGIN_KV_KEY_RE, PLUGIN_RECORD_ID_RE, isDay } from '../../../shared/plugin-contract.ts';
import { maskForPlugin } from '../../../shared/plugin-mask.ts';
import type { AppState } from '../../../shared/types.ts';
import { base } from '../base.ts';
import { Toolbar } from '../components/ui.tsx';
import { href, replaceRoute } from '../router.ts';
import { toast } from '../toast.ts';
import { ProposalSheet, type ProposalView } from './ProposalSheet.tsx';
import { notePluginRev, pagesFor, usePlugins, type ClientPlugin } from './runtime.ts';
import {
  PAGE_CALL_TIMEOUT_MS,
  PAGE_CALLS_PER_SECOND,
  PAGE_MAX_INFLIGHT,
  PAGE_MAX_PAYLOAD_BYTES,
  PROPOSAL_CREATE_TIMEOUT_MS,
  clampPageHeight,
  cleanToast,
  payloadBytes,
  readThemeTokens,
  takeRate,
} from './bridge-limits.ts';
import { openSubscriptionShielded } from './navigate.ts';
import { fetchVerifiedAsset } from './sandbox.ts';
import './plugins.css';

export const PAGE_HANDSHAKE_MS = 10_000;

const randomId = () =>
  crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(base(`/api/plugins${path}`), {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...init.headers },
  });
  notePluginRev(res.headers.get('x-calends-plugin-rev'));
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? t('ui.error.requestFailed', { status: res.status }));
  return body;
}

/** 单个插件页崩了只影响这一页：显示失败与重试，不连累整个应用 */
class PageBoundary extends Component<{ children: ReactNode; onRetry: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error('[plugin page]', error);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Failed
        onRetry={() => {
          this.setState({ failed: false });
          this.props.onRetry();
        }}
      />
    );
  }
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="plg-page-failed" role="alert">
      <p>{t('plugins.page.failed')}</p>
      <button type="button" className="btn" onClick={onRetry}>
        {t('plugins.page.retry')}
      </button>
    </div>
  );
}

interface CallMsg {
  type: 'call';
  nonce: string;
  callId: string;
  method: string;
  args?: Record<string, unknown> & { key?: unknown; value?: unknown; action?: unknown; args?: unknown };
}

/** kv 键：与服务端同一条规则（. 与 .. 拒绝，拼进地址前就挡住，绝不变成路径段） */
const checkKvKey = (v: unknown): string => {
  if (typeof v !== 'string' || !PLUGIN_KV_KEY_RE.test(v)) throw new Error('invalid key');
  return v;
};

/** 任一信号中止即中止（不依赖 AbortSignal.any） */
function linkedSignal(...signals: AbortSignal[]): AbortSignal {
  const ctrl = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true });
  }
  return ctrl.signal;
}
const QUERY_KEYS = ['idx1', 'idx2', 'idx3', 'idx1Gte', 'idx1Lte', 'sort', 'cursor', 'limit', 'includeDeleted'] as const;

const checkCollection = (v: unknown): string => {
  if (typeof v !== 'string' || !COLLECTION_ID_RE.test(v) || v === 'batch') throw new Error('invalid collection');
  return v;
};
const checkRecordId = (v: unknown): string => {
  if (typeof v !== 'string' || !PLUGIN_RECORD_ID_RE.test(v)) throw new Error('invalid record id');
  return v;
};

function Frame({
  plugin,
  pageId,
  entry,
  subId,
  state,
  today,
  onFailed,
}: {
  plugin: ClientPlugin;
  pageId: string;
  entry: string;
  subId?: string;
  state: AppState;
  today: string;
  onFailed: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [mounted, setMounted] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const [proposal, setProposal] = useState<{ view: ProposalView; resolve: (v: { confirmed: boolean }) => void } | null>(null);
  // 处理插件调用时要读最新账本，不让消息监听器因 state 变化反复重挂
  const live = useRef({ state, today, onFailed });
  live.current = { state, today, onFailed };
  const busy = useRef(false);

  useEffect(() => {
    const nonce = randomId();
    let win: Window | null = null;
    let done = false;
    const onFailed = () => live.current.onFailed();
    const timer = setTimeout(() => !done && onFailed(), PAGE_HANDSHAKE_MS);
    const source = fetchVerifiedAsset(plugin, entry);
    source.catch(() => {});
    let disposed = false;
    interface Inflight {
      token: string;
      timer: ReturnType<typeof setTimeout> | undefined;
      ctrl: AbortController;
    }
    const inflight = new Map<string, Inflight>();
    const recent: number[] = [];
    let lastToast = 0;
    let navigated = false;
    let wantHeight = 0;
    let raf = 0;
    // 只有令牌对得上的那一次调用能结算：超时后迟到的结果、或同一 callId 后来的新调用都碰不到旧的
    const reply = (callId: string, token: string, ok: boolean, value?: unknown, error?: string) => {
      const entry = inflight.get(callId);
      if (!entry || entry.token !== token) return;
      clearTimeout(entry.timer);
      inflight.delete(callId);
      if (!disposed) win?.postMessage({ type: 'reply', nonce, callId, ok, ...(ok ? { value: value ?? null } : { error: error ?? 'failed' }) }, '*');
    };
    const caps = plugin.manifest.capabilities;
    const needRecords = () => {
      if (!caps.writes.includes('plugin:records')) throw new Error('plugin may not use records');
    };
    const recordsPath = (collection: unknown, recordId?: unknown) =>
      `/${encodeURIComponent(plugin.id)}/records/${checkCollection(collection)}${recordId === undefined ? '' : `/${checkRecordId(recordId)}`}`;
    const handle = async (m: CallMsg, signal: AbortSignal): Promise<unknown> => {
      const id = encodeURIComponent(plugin.id);
      const a = m.args ?? {};
      const api = <T,>(path: string, init: RequestInit = {}) => request<T>(path, { signal, ...init });
      switch (m.method) {
        case 'getData': {
          // 时间窗只认真实日期；其余由 maskForPlugin 夹到最长 3 年
          const from = isDay(a.from) ? a.from : undefined;
          const to = isDay(a.to) ? a.to : undefined;
          return maskForPlugin(live.current.state, caps.data, 'app', { today: live.current.today, ...(from ? { from } : {}), ...(to ? { to } : {}) });
        }
        case 'records.query': {
          needRecords();
          const filter = a.filter && typeof a.filter === 'object' && !Array.isArray(a.filter) ? (a.filter as Record<string, unknown>) : {};
          const q = new URLSearchParams();
          for (const k of QUERY_KEYS) {
            const v = filter[k];
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') q.set(k, String(v));
          }
          const qs = q.toString();
          return api(`${recordsPath(a.collection)}${qs ? `?${qs}` : ''}`);
        }
        case 'records.get': {
          needRecords();
          return (await api<{ record: unknown }>(recordsPath(a.collection, a.id))).record;
        }
        case 'records.put': {
          needRecords();
          return api(recordsPath(a.collection, a.id), {
            method: 'PUT',
            body: JSON.stringify({ data: a.data ?? null, ...(a.expectedVersion === undefined ? {} : { expectedVersion: a.expectedVersion }) }),
          });
        }
        case 'records.delete': {
          needRecords();
          const q = new URLSearchParams();
          if (a.expectedVersion !== undefined && a.expectedVersion !== null) q.set('expectedVersion', String(a.expectedVersion));
          if (a.hard === true) q.set('hard', '1');
          const qs = q.toString();
          return api(`${recordsPath(a.collection, a.id)}${qs ? `?${qs}` : ''}`, { method: 'DELETE' });
        }
        case 'records.batch': {
          needRecords();
          if (!Array.isArray(a.ops)) throw new Error('ops must be an array');
          return api(`/${id}/records/batch`, { method: 'POST', body: JSON.stringify({ ops: a.ops }) });
        }
        case 'kvDelete': {
          if (!caps.writes.includes('plugin:kv')) throw new Error('plugin may not write kv');
          await api(`/${id}/kv/${encodeURIComponent(checkKvKey(a.key))}`, { method: 'DELETE' });
          return true;
        }
        case 'ui.resize': {
          const h = clampPageHeight(a.height);
          // 迟滞 2 px + 每帧最多一次：插件反复抖动高度也不会让宿主重排
          wantHeight = h;
          if (!raf)
            raf = requestAnimationFrame(() => {
              raf = 0;
              setHeight((cur) => (cur !== null && Math.abs(cur - wantHeight) < 2 ? cur : wantHeight));
            });
          return { height: h };
        }
        case 'ui.toast': {
          const { text, tone } = cleanToast(a.message, a.tone);
          if (document.visibilityState !== 'visible') throw new Error('page is not visible');
          const now = Date.now();
          if (now - lastToast < 1000) throw new Error('rate limited');
          lastToast = now;
          // 固定 id 原地替换，前缀标明来自哪个插件；不带操作按钮，也不许冒充错误提示
          toast(t('plugins.page.toast', { name: plugin.manifest.name, text }), { kind: tone, id: `plugin-toast:${plugin.id}` });
          return true;
        }
        case 'ui.navigate': {
          if (!caps.data.includes('subscriptions:summary')) throw new Error('plugin may not navigate to subscriptions');
          if (busy.current) throw new Error('another proposal is waiting for the user');
          if (navigated) throw new Error('navigate already used');
          navigated = true;
          const target = typeof a.subscriptionId === 'string' ? a.subscriptionId : '';
          const sub = live.current.state.subscriptions.find((x) => x.id === target);
          // 只打开存在的非代付订阅；不论找没找到都回同样的结果，不让插件据此探测订阅是否存在
          if (sub && !sub.proxy) openSubscriptionShielded(sub.id);
          return { ok: true };
        }
        case 'kvGet': {
          if (!caps.writes.includes('plugin:kv')) throw new Error('plugin may not access kv');
          const key = checkKvKey(m.args?.key);
          const { kv } = await api<{ kv: Record<string, unknown> }>(`/${id}/kv`);
          return Object.hasOwn(kv, key) ? kv[key] : null;
        }
        case 'kvSet': {
          if (!caps.writes.includes('plugin:kv')) throw new Error('plugin may not write kv');
          const key = checkKvKey(m.args?.key);
          await api(`/${id}/kv/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value: m.args?.value ?? null }) });
          return true;
        }
        case 'propose': {
          // 同一时间只开一张确认卡：插件刷提案时后来的直接拒绝
          if (busy.current) throw new Error('another proposal is waiting for the user');
          busy.current = true;
          try {
            // 创建提案的请求有 15 秒超时；之后等用户确认不计时
            const timeout = new AbortController();
            const timer = setTimeout(() => timeout.abort(new DOMException('timeout', 'TimeoutError')), PROPOSAL_CREATE_TIMEOUT_MS);
            let view: ProposalView;
            try {
              view = await request<ProposalView>(`/${id}/proposals`, {
                method: 'POST',
                body: JSON.stringify({ action: m.args?.action, args: m.args?.args }),
                signal: linkedSignal(signal, timeout.signal),
              });
            } finally {
              clearTimeout(timer);
            }
            if (signal.aborted) throw new Error('page closed');
            return await new Promise<{ confirmed: boolean }>((resolve) => setProposal({ view, resolve }));
          } finally {
            busy.current = false;
          }
        }
        default:
          throw new Error('unknown method');
      }
    };
    const onMsg = (ev: MessageEvent) => {
      const f = frame.current;
      if (!f || ev.origin !== 'null' || ev.source !== f.contentWindow) return;
      const m = ev.data as { type?: string; nonce?: string } | null;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'ready' && !win) {
        win = f.contentWindow;
        void source.then(
          (text) =>
            win?.postMessage(
              {
                type: 'init',
                nonce,
                entry: { kind: entry.endsWith('.html') ? 'html' : 'js', source: text },
                context: {
                  pluginId: plugin.id,
                  pageId,
                  ...(subId ? { subId } : {}),
                  today: live.current.today,
                  locale: locale(),
                  theme: document.documentElement.dataset.theme ?? 'light',
                },
                tokens: (lastTokens = readThemeTokens()),
              },
              '*',
            ),
          () => {
            done = true;
            onFailed();
          },
        );
        return;
      }
      if (m.nonce !== nonce) return;
      if (m.type === 'mounted') {
        done = true;
        clearTimeout(timer);
        setMounted(true);
      } else if (m.type === 'error') {
        done = true;
        onFailed();
      } else if (m.type === 'call') {
        const c = m as CallMsg;
        if (disposed || typeof c.callId !== 'string' || typeof c.method !== 'string' || c.callId.length > 64 || inflight.has(c.callId)) return;
        const refuse = (error: string) => win?.postMessage({ type: 'reply', nonce, callId: c.callId, ok: false, error }, '*');
        if (inflight.size >= PAGE_MAX_INFLIGHT) return refuse('too many pending calls');
        if (!takeRate(recent, Date.now(), PAGE_CALLS_PER_SECOND)) return refuse('rate limited');
        // 宿主侧再核一次参数大小：引导页里的检查插件绕得过去
        if (payloadBytes(c.args) > PAGE_MAX_PAYLOAD_BYTES) return refuse('arguments too large');
        const token = randomId();
        const ctrl = new AbortController();
        const callId = c.callId;
        // 提案等用户确认，不设超时（同一时间只有一张卡）；其余调用 15 秒没结果就中止请求并按超时作废
        const timer =
          c.method === 'propose'
            ? undefined
            : setTimeout(() => {
                ctrl.abort();
                reply(callId, token, false, undefined, 'timeout');
              }, PAGE_CALL_TIMEOUT_MS);
        inflight.set(callId, { token, timer, ctrl });
        handle(c, ctrl.signal).then(
          (v) => reply(callId, token, true, v),
          (e: unknown) => reply(callId, token, false, undefined, e instanceof Error ? e.message.slice(0, 200) : 'failed'),
        );
      } else if (m.type === 'shortcut') {
        // 焦点在插件页里时 ⌘K 与 Esc 照常作用于宿主；与调用共用每秒频控，插件刷不出快捷键风暴
        if (!takeRate(recent, Date.now(), PAGE_CALLS_PER_SECOND)) return;
        const s = m as { key?: string; metaKey?: boolean; ctrlKey?: boolean };
        if (s.key === 'k' || s.key === 'Escape')
          document.dispatchEvent(new KeyboardEvent('keydown', { key: s.key, metaKey: !!s.metaKey, ctrlKey: !!s.ctrlKey, bubbles: true }));
      }
    };
    addEventListener('message', onMsg);
    // 主题同步：亮暗、主题包样式、涨跌配色与内联令牌变了就按计算值重推（每帧最多一次，没变不发）
    let lastTokens: Record<string, string> = {};
    let themeRaf = 0;
    const pushTheme = () => {
      themeRaf = 0;
      if (!win || disposed) return;
      const tokens = readThemeTokens();
      if (JSON.stringify(tokens) === JSON.stringify(lastTokens)) return;
      lastTokens = tokens;
      win.postMessage({ type: 'theme', nonce, theme: document.documentElement.dataset.theme ?? 'light', tokens }, '*');
    };
    const schedule = () => {
      if (!themeRaf) themeRaf = requestAnimationFrame(pushTheme);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-gain', 'style', 'class'] });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => {
      done = true;
      disposed = true;
      clearTimeout(timer);
      removeEventListener('message', onMsg);
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
      if (themeRaf) cancelAnimationFrame(themeRaf);
      // 卸载时作废所有挂起的调用：之后到达的结果一律丢弃
      for (const [callId, h] of inflight) {
        clearTimeout(h.timer);
        h.ctrl.abort();
        try {
          win?.postMessage({ type: 'reply', nonce, callId, ok: false, error: 'page closed' }, '*');
        } catch {
          /* 页面已移除 */
        }
      }
      inflight.clear();
    };
    // 插件、页面、订阅上下文或重试次数变了由外层的 key 整个重挂；插件列表重读（plugin_rev 变化；kv 与记录写入只推进 plugin_data_rev）不打断已握手的页面
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const settle = (confirmed: boolean) => {
    proposal?.resolve({ confirmed });
    setProposal(null);
  };
  return (
    <>
      <iframe
        ref={frame}
        className={`plg-page-frame ${mounted ? 'on' : ''}`}
        // 插件申请的高度（已夹紧）；触顶时页面在 iframe 里照常滚动
        style={height === null ? undefined : ({ height, minHeight: height, flex: 'none' } satisfies CSSProperties)}
        src={base('/api/plugins/page-boot')}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        title={plugin.manifest.contributes.pages?.find((p) => p.id === pageId)?.title ?? plugin.manifest.name}
      />
      {proposal && (
        <ProposalSheet
          key={proposal.view.proposalId}
          proposal={proposal.view}
          onConfirm={async () => {
            try {
              await request(`/proposals/${proposal.view.proposalId}/confirm`, { method: 'POST', body: '{}' });
              settle(true);
            } catch (e) {
              toast(e instanceof Error ? e.message : t('ui.error.requestFailed', { status: 409 }), 'error');
              settle(false);
            }
          }}
          onReject={() => {
            void request(`/proposals/${proposal.view.proposalId}/reject`, { method: 'POST', body: '{}' }).catch(() => {});
            settle(false);
          }}
        />
      )}
    </>
  );
}

export function PluginPageView({ route, state, today }: { route: string; state: AppState; today: string }) {
  const snap = usePlugins();
  const [, pluginId = '', wantPage] = route.split('/');
  const subId = new URLSearchParams(location.search).get('subId') ?? undefined;
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const pages = pagesFor(snap).filter((x) => x.plugin.id === pluginId);
  const hit = wantPage ? pages.find((x) => x.page.id === wantPage) : pages[0];
  useEffect(() => {
    // 插件列表读完了仍找不到这一页（卸载、停用、安全模式）：回到概览
    if (snap.loaded && !hit) replaceRoute('overview');
  }, [snap.loaded, hit]);
  useEffect(() => setFailed(false), [pluginId, wantPage, subId]);
  if (!hit) return null;
  const { plugin, page } = hit;
  const retry = () => {
    setFailed(false);
    setAttempt((n) => n + 1);
  };
  const readsData = plugin.manifest.capabilities.data.length > 0;
  const sameName = page.title.trim().toLowerCase() === plugin.manifest.name.trim().toLowerCase();
  return (
    <>
      <Toolbar
        title={
          <span className="plg-page-title">
            {page.title}
            <a
              className="badge"
              href={href(`settings/plugins?plugin=${encodeURIComponent(plugin.id)}`)}
              title={t('plugins.card.source', { name: plugin.manifest.name })}
            >
              {sameName ? t('plugins.card.badge') : t('plugins.card.source', { name: plugin.manifest.name })}
            </a>
            {readsData && <span className="badge red">{t('plugins.page.readsData')}</span>}
          </span>
        }
      />
      <div className="page plg-page">
        {failed ? (
          <Failed onRetry={retry} />
        ) : (
          <PageBoundary onRetry={retry}>
            <Frame
              key={`${plugin.id}@${plugin.version}:${page.id}:${subId ?? ''}:${attempt}`}
              plugin={plugin}
              pageId={page.id}
              entry={page.entry}
              subId={subId}
              state={state}
              today={today}
              onFailed={() => setFailed(true)}
            />
          </PageBoundary>
        )}
      </div>
    </>
  );
}
