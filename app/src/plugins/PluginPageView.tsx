// 插件独立页（nav.page）：路由 plugins/<插件>/<页面>，可带 ?subId= 行操作上下文。按需加载，没装插件时永远不会进到这里。
// 页面本身跑在服务端自写的引导页里（/api/plugins/page-boot，sandbox="allow-scripts" 的不透明来源，connect-src 'none'），
// 宿主带会话取页面源码、核对清单 SHA-256 后经 postMessage 交过去。引导页的一切请求都回到这里，由宿主按插件授权代办：
// getData 只给 maskForPlugin 的投影，kv 走插件自己的存储接口，propose 弹宿主原生的确认卡。10 秒握手不成功就显示重试。
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { locale, t } from '../../../shared/i18n.ts';
import { maskForPlugin } from '../../../shared/plugin-mask.ts';
import type { AppState } from '../../../shared/types.ts';
import { base } from '../base.ts';
import { Toolbar } from '../components/ui.tsx';
import { href, replaceRoute } from '../router.ts';
import { toast } from '../toast.ts';
import { ProposalSheet, type ProposalView } from './ProposalSheet.tsx';
import { notePluginRev, pagesFor, usePlugins, type ClientPlugin } from './runtime.ts';
import { fetchVerifiedAsset } from './sandbox.ts';
import './plugins.css';

export const PAGE_HANDSHAKE_MS = 10_000;

const randomId = () =>
  crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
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
  args?: { key?: unknown; value?: unknown; action?: unknown; args?: unknown };
}

const KV_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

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
    const reply = (callId: string, ok: boolean, value?: unknown, error?: string) =>
      win?.postMessage({ type: 'reply', nonce, callId, ok, ...(ok ? { value: value ?? null } : { error: error ?? 'failed' }) }, '*');
    const handle = async (m: CallMsg): Promise<unknown> => {
      const id = encodeURIComponent(plugin.id);
      switch (m.method) {
        case 'getData':
          return maskForPlugin(live.current.state, plugin.manifest.capabilities.data, 'app', { today: live.current.today });
        case 'kvGet': {
          if (!plugin.manifest.capabilities.writes.includes('plugin:kv')) throw new Error('plugin may not access kv');
          if (typeof m.args?.key !== 'string' || !KV_KEY_RE.test(m.args.key)) throw new Error('invalid key');
          const { kv } = await api<{ kv: Record<string, unknown> }>(`/${id}/kv`);
          return Object.hasOwn(kv, m.args.key) ? kv[m.args.key] : null;
        }
        case 'kvSet': {
          if (!plugin.manifest.capabilities.writes.includes('plugin:kv')) throw new Error('plugin may not write kv');
          if (typeof m.args?.key !== 'string' || !KV_KEY_RE.test(m.args.key)) throw new Error('invalid key');
          await api(`/${id}/kv/${encodeURIComponent(m.args.key)}`, { method: 'PUT', body: JSON.stringify({ value: m.args.value ?? null }) });
          return true;
        }
        case 'propose': {
          // 同一时间只开一张确认卡：插件刷提案时后来的直接拒绝
          if (busy.current) throw new Error('another proposal is waiting for the user');
          busy.current = true;
          try {
            const view = await api<ProposalView>(`/${id}/proposals`, { method: 'POST', body: JSON.stringify({ action: m.args?.action, args: m.args?.args }) });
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
        if (typeof c.callId !== 'string' || typeof c.method !== 'string') return;
        handle(c).then(
          (v) => reply(c.callId, true, v),
          (e: unknown) => reply(c.callId, false, undefined, e instanceof Error ? e.message.slice(0, 200) : 'failed'),
        );
      } else if (m.type === 'shortcut') {
        // 焦点在插件页里时 ⌘K 与 Esc 照常作用于宿主
        const s = m as { key?: string; metaKey?: boolean; ctrlKey?: boolean };
        if (s.key === 'k' || s.key === 'Escape')
          document.dispatchEvent(new KeyboardEvent('keydown', { key: s.key, metaKey: !!s.metaKey, ctrlKey: !!s.ctrlKey, bubbles: true }));
      }
    };
    addEventListener('message', onMsg);
    return () => {
      done = true;
      clearTimeout(timer);
      removeEventListener('message', onMsg);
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
              await api(`/proposals/${proposal.view.proposalId}/confirm`, { method: 'POST', body: '{}' });
              settle(true);
            } catch (e) {
              toast(e instanceof Error ? e.message : t('ui.error.requestFailed', { status: 409 }), 'error');
              settle(false);
            }
          }}
          onReject={() => {
            void api(`/proposals/${proposal.view.proposalId}/reject`, { method: 'POST', body: '{}' }).catch(() => {});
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
  return (
    <>
      <Toolbar
        title={
          <span className="plg-page-title">
            {page.title}
            <a className="badge" href={href('settings/plugins')}>
              {t('plugins.card.source', { name: plugin.manifest.name })}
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
