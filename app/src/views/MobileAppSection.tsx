import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { encode } from 'uqr';
import { addDays, chargeMethodId, cycleLabel, diffDays } from '../../../shared/billing.ts';
import { localTime, money, nearDate } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import type { AppState } from '../../../shared/types.ts';
import { base, storageKey } from '../base.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Icon } from '../components/icons.tsx';
import { SubIcon } from '../components/marks.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { allCharges } from '../derive.ts';
import { api } from '../store.ts';
import { copyText, run, toast } from '../toast.ts';
import { deviceName } from './Security.tsx';

export interface SyncToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface SyncTokensState {
  list: SyncToken[] | undefined;
  failed: boolean;
  /** 仅用于首帧防闪烁：已知有已连接设备时先按紧凑管理卡占位，真实数据回来立刻覆盖 */
  likelyConnected: boolean;
  load: () => Promise<void>;
  sheet: 'pair' | 'token' | undefined;
  setSheet: (next: 'pair' | 'token' | undefined) => void;
}

const SYNC_HINT_KEY = () => storageKey('calends:sync-apps-hint');

function readSyncHint(): boolean {
  try {
    return localStorage.getItem(SYNC_HINT_KEY()) === '1';
  } catch {
    return false;
  }
}

function writeSyncHint(connected: boolean) {
  try {
    if (connected) localStorage.setItem(SYNC_HINT_KEY(), '1');
    else localStorage.removeItem(SYNC_HINT_KEY());
  } catch {
    /* 隐私模式等 */
  }
}

export function useSyncTokens(enabled: boolean): SyncTokensState {
  const [list, setList] = useState<SyncToken[]>();
  const [failed, setFailed] = useState(false);
  const [sheet, setSheet] = useState<'pair' | 'token'>();
  const [hint, setHint] = useState(() => (enabled ? readSyncHint() : false));
  const load = () =>
    api<SyncToken[]>('/api/sync/tokens').then(
      (v) => {
        setList(v);
        setFailed(false);
        const has = v.length > 0;
        setHint(has);
        writeSyncHint(has);
      },
      () => setFailed(true),
    );
  useEffect(() => {
    if (enabled) void load();
  }, [enabled]);
  return { list, failed, likelyConnected: list ? list.length > 0 : hint, load, sheet, setSheet };
}

/** 还原 Calends iOS 26 液态玻璃 App 图标（多层色块 + 倾斜磨砂日历 + 顶环），随深浅主题自适应 */
export function CalendsAppIcon({ size = 48 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <span className="calends-app-ico" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 1024 1024" width={size} height={size}>
        <defs>
          <linearGradient id={`cai-sky-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#38BDF8" />
            <stop offset="1" stopColor="#007AFF" />
          </linearGradient>
          <linearGradient id={`cai-royal-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#5B8EFF" />
            <stop offset="1" stopColor="#2563EB" />
          </linearGradient>
          <linearGradient id={`cai-em-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#4ADE80" />
            <stop offset="1" stopColor="#10B981" />
          </linearGradient>
          <linearGradient id={`cai-mint-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#5EEAD4" />
            <stop offset="1" stopColor="#00B8B0" />
          </linearGradient>
          <linearGradient id={`cai-coral-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FF6B5B" />
            <stop offset="1" stopColor="#FF2D55" />
          </linearGradient>
          <linearGradient id={`cai-org-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FFA033" />
            <stop offset="1" stopColor="#FF5500" />
          </linearGradient>
          <linearGradient id={`cai-amb-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FFD60A" />
            <stop offset="1" stopColor="#FF9500" />
          </linearGradient>
          <linearGradient id={`cai-pink-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FF78A5" />
            <stop offset="1" stopColor="#E11D48" />
          </linearGradient>
          <linearGradient id={`cai-frost-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.92" />
            <stop offset="1" stopColor="#E4E9F5" stopOpacity="0.82" />
          </linearGradient>
          <linearGradient id={`cai-rim-${uid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.95" />
            <stop offset="1" stopColor="#94A3B8" stopOpacity="0.35" />
          </linearGradient>
        </defs>
        <rect x="374" y="174" width="144" height="144" rx="38" fill={`url(#cai-em-${uid})`} />
        <rect x="538" y="174" width="144" height="144" rx="38" fill={`url(#cai-sky-${uid})`} />
        <rect x="374" y="338" width="144" height="144" rx="38" fill={`url(#cai-royal-${uid})`} />
        <rect x="538" y="338" width="144" height="144" rx="38" fill={`url(#cai-coral-${uid})`} />
        <rect x="702" y="338" width="144" height="144" rx="38" fill={`url(#cai-org-${uid})`} />
        <rect x="374" y="502" width="144" height="144" rx="38" fill={`url(#cai-pink-${uid})`} />
        <rect x="538" y="502" width="144" height="144" rx="38" fill={`url(#cai-amb-${uid})`} />
        <rect x="702" y="502" width="144" height="144" rx="38" fill={`url(#cai-mint-${uid})`} />
        <g transform="rotate(-8 434 548)">
          <rect
            className="calends-app-ico-front"
            x="160"
            y="274"
            width="548"
            height="548"
            rx="136"
            fill={`url(#cai-frost-${uid})`}
            stroke={`url(#cai-rim-${uid})`}
            strokeWidth="16"
          />
          <path
            className="calends-app-ico-grid"
            d="M342 330V766M526 330V766M216 462H652M216 634H652"
            stroke="currentColor"
            strokeWidth="14"
            strokeLinecap="round"
            opacity="0.16"
          />
          <rect className="calends-app-ico-ring" x="296" y="224" width="46" height="98" rx="23" fill={`url(#cai-sky-${uid})`} />
          <rect className="calends-app-ico-ring" x="526" y="224" width="46" height="98" rx="23" fill={`url(#cai-sky-${uid})`} />
        </g>
      </svg>
    </span>
  );
}

/**
 * 复用 App Store Edition A（Atelier Paper & Glass）标志性的「扇形票据卡堆 + 精密时间刻度尺」构图。
 * 优先取用户账本里最近一笔真实即将扣款，空账本时回退到精致示例；金额用无符号原币写法，不伪造汇率或正号。
 */
function AppShowcaseVisual({ state, today }: { state: AppState; today: string }) {
  const data = useMemo(() => {
    const windowCharges = allCharges(state, addDays(today, -2), addDays(today, 90), today)
      .filter((c) => c.kind !== 'failed')
      .sort((a, b) => a.date.localeCompare(b.date));
    const next = windowCharges.find((c) => c.date >= today);
    const method = next ? state.methods.find((m) => m.id === chargeMethodId(next)) : undefined;

    // 标尺覆盖 [-2, +6] 共 9 天，每 1 天对应 1 根主刻度 + 1 根半格小刻度
    const offsets = [-2, -1, 0, 1, 2, 3, 4, 5, 6];
    const dueOffsets = new Set<number>();
    if (windowCharges.length > 0) {
      for (const c of windowCharges) {
        const d = diffDays(today, c.date);
        if (d >= -2 && d <= 6 && d !== 0) dueOffsets.add(d);
      }
    } else {
      dueOffsets.add(1);
      dueOffsets.add(4);
    }

    const days = offsets.map((off) => {
      const iso = addDays(today, off);
      return { off, day: String(Number(iso.slice(8, 10))), isToday: off === 0, isDue: dueOffsets.has(off) };
    });

    const price = next ? money(next.amount, next.currency) : '$19.99';
    const dot = price.search(/\.\d+$/);
    const priceMain = dot > 0 ? price.slice(0, dot) : price;
    const priceFrac = dot > 0 ? price.slice(dot) : '';

    return {
      next,
      name: next ? next.sub.name : 'Claude Pro',
      when: next ? nearDate(next.date, today) : nearDate(addDays(today, 2), today),
      priceMain,
      priceFrac,
      meta: next ? [cycleLabel(next.sub.cycle), method?.name].filter(Boolean).join(' ') : t('settings.security.apps.previewSynced'),
      days,
    };
  }, [state, today]);

  return (
    <div className="app-hero-visual" aria-hidden="true">
      <div className="stub-deck">
        <div className="stub-back stub-back-l2" />
        <div className="stub-back stub-back-l1" />
        <div className="stub-back stub-back-r2" />
        <div className="stub-back stub-back-r1" />
        <div className="stub-card">
          <div className="stub-ico">
            {data.next ? <SubIcon sub={data.next.sub} size={36} /> : <span className="stub-sample-ico" />}
          </div>
          <div className="stub-name">{data.name}</div>
          <div className="stub-sub">{data.when}</div>
          <div className="stub-notch">
            <span className="stub-dash" />
          </div>
          <div className="stub-price tnum">
            {data.priceMain}
            {data.priceFrac && <span className="stub-frac">{data.priceFrac}</span>}
          </div>
          <div className="stub-meta">{data.meta}</div>
        </div>
      </div>

      <div className="stub-ruler">
        <div className="stub-ruler-ticks">
          {data.days.map((d, i) => (
            <span key={d.off} className="stub-tick-pair">
              {i > 0 && <span className="stub-tick minor" />}
              <span className={`stub-tick${d.isToday ? ' hot' : d.isDue ? ' due' : ' day'}`} />
            </span>
          ))}
        </div>
        <div className="stub-ruler-labels tnum">
          {data.days.map((d) => (
            <span key={d.off} className={d.isToday ? 'today' : undefined}>
              {d.isToday ? t('common.today') : d.day}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 设置页顶部区块：未连接时展示精致的 iOS App 卡片与微缩预览；连接任一设备后自动收紧为设备管理卡 */
export function MobileAppTopSection({
  state,
  today,
  apps,
  onMoveToBottom,
}: {
  state: AppState;
  today: string;
  apps: SyncTokensState;
  onMoveToBottom: () => void;
}) {
  const tz = state.settings.timezone;
  const connected = (apps.list?.length ?? 0) > 0;

  if (connected || (apps.list === undefined && apps.likelyConnected && !apps.failed)) {
    const list = apps.list ?? [];
    return (
      <section className="app-mgmt">
        <div className="app-mgmt-head">
          <div className="app-mgmt-id">
            <CalendsAppIcon size={36} />
            <div className="app-mgmt-title-wrap">
              <div className="app-mgmt-title-row">
                <span className="app-mgmt-title">{t('settings.security.apps.title')}</span>
                {list.length > 0 && (
                  <span className="app-mgmt-badge">
                    <span className="ios-sync-dot" aria-hidden="true" />
                    {t('settings.security.deviceCount', { count: list.length })}
                  </span>
                )}
              </div>
              <span className="app-mgmt-sub">{t('settings.security.apps.platforms')}</span>
            </div>
          </div>
          <button type="button" className="btn primary" onClick={() => apps.setSheet('pair')}>
            {t('settings.security.apps.connectDevice')}
          </button>
        </div>
        <div className="group-body">
          {apps.failed && !apps.list && <LoadFailed onRetry={() => void apps.load()} />}
          {list.map((k) => (
            <Cell
              key={k.id}
              label={k.name}
              sub={
                k.lastUsedAt
                  ? t('settings.security.lastUsed', { time: localTime(k.lastUsedAt, tz, { part: 'date' }) })
                  : t('settings.security.addedAt', { time: localTime(k.createdAt, tz, { part: 'date' }) })
              }
            >
              <ConfirmButton
                onConfirm={() =>
                  run(() => api(`/api/sync/tokens/${encodeURIComponent(k.id)}`, { method: 'DELETE' }).then(apps.load), t('settings.security.apps.removed'))
                }
              >
                {t('settings.security.remove')}
              </ConfirmButton>
            </Cell>
          ))}
        </div>
        <div className="app-mgmt-foot">
          <span>{t('settings.security.apps.foot')}</span>
          <button type="button" className="as-link" onClick={() => apps.setSheet('token')}>
            {t('settings.security.apps.advanced')}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="app-hero">
      <button type="button" className="app-hero-dismiss" onClick={onMoveToBottom}>
        {t('settings.security.apps.moveToBottom')}
      </button>
      <div className="app-hero-grid">
        <div className="app-hero-copy">
          <div className="app-hero-brand">
            <CalendsAppIcon size={44} />
            <div className="app-hero-heading">
              <h2>{t('settings.security.apps.title')}</h2>
              <span className="app-hero-plat">{t('settings.security.apps.platforms')}</span>
            </div>
          </div>
          <p className="app-hero-desc">{t('settings.security.apps.heroDesc')}</p>
          <div className="app-hero-feats">
            <span className="app-hero-feat">
              <i className="app-hero-dot c-green" aria-hidden="true" />
              <span>{t('settings.security.apps.featWidgets')}</span>
            </span>
            <span className="app-hero-feat">
              <i className="app-hero-dot c-indigo" aria-hidden="true" />
              <span>{t('settings.security.apps.featCalendar')}</span>
            </span>
            <span className="app-hero-feat">
              <i className="app-hero-dot c-orange" aria-hidden="true" />
              <span>{t('settings.security.apps.featSync')}</span>
            </span>
          </div>
          <div className="app-hero-actions">
            <button type="button" className="btn primary" onClick={() => apps.setSheet('pair')}>
              {t('settings.security.apps.connectDevice')}
            </button>
            <button type="button" className="btn" onClick={() => apps.setSheet('token')}>
              {t('settings.security.apps.advanced')}
            </button>
          </div>
        </div>
        <AppShowcaseVisual state={state} today={today} />
      </div>
    </section>
  );
}

/** 用户收起顶部卡片后，退回设置底部的安静折叠入口（不打扰非 iOS 用户，随时可展开连接或恢复置顶） */
export function MobileAppBottomSection({ apps, tz, onPinToTop }: { apps: SyncTokensState; tz: string; onPinToTop: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Group foot={open ? t('settings.security.apps.foot') : undefined}>
      <button type="button" className="cell tap" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="cell-l">{t('settings.security.apps.entry')}</span>
        <span className="cell-r">{apps.list?.length ? t('settings.security.deviceCount', { count: apps.list.length }) : null}</span>
        <span className="disclose">
          <Icon name="down" />
        </span>
      </button>
      {open && (
        <>
          {apps.failed && !apps.list && <LoadFailed onRetry={() => void apps.load()} />}
          {apps.list?.map((k) => (
            <Cell
              key={k.id}
              label={k.name}
              sub={
                k.lastUsedAt
                  ? t('settings.security.lastUsed', { time: localTime(k.lastUsedAt, tz, { part: 'date' }) })
                  : t('settings.security.addedAt', { time: localTime(k.createdAt, tz, { part: 'date' }) })
              }
            >
              <ConfirmButton
                onConfirm={() =>
                  run(() => api(`/api/sync/tokens/${encodeURIComponent(k.id)}`, { method: 'DELETE' }).then(apps.load), t('settings.security.apps.removed'))
                }
              >
                {t('settings.security.remove')}
              </ConfirmButton>
            </Cell>
          ))}
          <Cell label={<span style={{ color: 'var(--accent)' }}>{t('settings.security.apps.pair')}</span>} onClick={() => apps.setSheet('pair')} />
          <Cell label={t('settings.security.apps.advanced')} sub={t('settings.security.apps.advancedSub')} onClick={() => apps.setSheet('token')} />
          <Cell label={t('settings.security.apps.pinToTop')} onClick={onPinToTop} />
        </>
      )}
    </Group>
  );
}

/** 扫码连接与手动生成令牌弹窗：供顶部卡片与底部折叠入口共用 */
export function MobileAppSheets({ apps }: { apps: SyncTokensState }) {
  return (
    <>
      {apps.sheet === 'pair' && (
        <PairSheet
          onClose={() => apps.setSheet(undefined)}
          onConnected={(device) => {
            void apps.load();
            apps.setSheet(undefined);
            toast(t('settings.security.apps.connected', { name: device.name }), 'success');
          }}
        />
      )}
      {apps.sheet === 'token' && <ConnectAppSheet onClose={() => apps.setSheet(undefined)} onCreated={() => void apps.load()} />}
    </>
  );
}

/** 本服务器给 App 用的地址：站点根加部署前缀，不带结尾斜杠 */
const serverUrl = () => `${location.origin}${base('/')}`.replace(/\/$/, '');
/** App 不放行明文 HTTP（无 ATS 例外）；本机开发地址除外 */
const insecureOrigin = () => location.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/.test(location.hostname);

/** 本地生成的二维码（uqr，无网络请求）；始终白底黑块，深色模式下也能扫 */
function QrCode({ text, dim }: { text: string; dim?: boolean }) {
  const { size, path } = useMemo(() => {
    const qr = encode(text, { ecc: 'M', border: 4 });
    let d = '';
    qr.data.forEach((row, y) => row.forEach((on, x) => on && (d += `M${x} ${y}h1v1h-1z`)));
    return { size: qr.size, path: d };
  }, [text]);
  return (
    <svg
      className="pair-qr"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={t('settings.security.apps.scan')}
      style={{ opacity: dim ? 0.15 : 1 }}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

type PairStatus = { status: 'pending' | 'expired' | 'invalid' } | { status: 'connected'; device: { id: string; name: string } };

export function PairCopyRow({
  label,
  value,
  mono,
  dim,
  disabled,
  copied,
  onCopy,
}: {
  label: string;
  value: string;
  mono?: boolean;
  dim?: boolean;
  disabled?: boolean;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <button type="button" className="cell tap pair-copy-row" disabled={disabled || !value} onClick={onCopy}>
      <span className="pair-copy-meta">
        <span className="pair-copy-label">{label}</span>
        <span className={`pair-copy-val${mono ? ' mono' : ''}`} style={dim ? { opacity: 0.4 } : undefined}>
          {value || '\u00a0'}
        </span>
      </span>
      <span className={`pair-copy-tag${copied ? ' copied' : ''}`}>
        <Icon name={copied ? 'check' : 'copy'} size={14} />
        <span>{copied ? t('settings.security.apps.copied') : t('settings.security.apps.copy')}</span>
      </span>
    </button>
  );
}

/**
 * 扫码连接手机：生成一次性配对码（5 分钟、用一次），二维码内容 calends://connect?server=…&code=…。
 * 倒计时按服务器给的 ttlMs 与本地单调时钟，不受两端时钟偏差影响；码有效期间每 3 秒凭码查一次兑换结果，
 * 只有这个码换出的令牌才算连上（别的标签页手动签发不算），过期或被新码覆盖即停查。
 */
export function PairSheet({ onClose, onConnected }: { onClose: () => void; onConnected: (device: { id: string; name: string }) => void }) {
  const [pair, setPair] = useState<{ code: string; deadline: number; gone?: boolean }>();
  const [now, setNow] = useState(() => performance.now());
  const [manual, setManual] = useState(false);
  const [copied, setCopied] = useState<'server' | 'code'>();
  const server = serverUrl();
  // 连点「重新生成」时只认最后一次请求的结果，先回来的旧响应丢弃
  const seq = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const copy = (field: 'server' | 'code', value: string) => {
    void copyText(value, t('settings.security.apps.copied')).then((ok) => {
      if (!ok) return;
      setCopied(field);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied((cur) => (cur === field ? undefined : cur)), 1600);
    });
  };
  const generate = () => {
    const n = ++seq.current;
    clearTimeout(copyTimer.current);
    setCopied(undefined);
    setPair(undefined);
    return run(async () => {
      const r = await api<{ code: string; ttlMs: number }>('/api/sync/pair', { method: 'POST' });
      if (n === seq.current) {
        const at = performance.now();
        setNow(at);
        setPair({ code: r.code, deadline: at + r.ttlMs });
      }
    });
  };
  useEffect(() => void generate(), []);
  const left = pair && !pair.gone ? Math.max(0, pair.deadline - now) : 0;
  const expired = !!pair && left === 0;
  const live = !!pair && !expired;
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(id);
  }, [live]);
  const connected = useEffectEvent(onConnected);
  const code = live ? pair.code : undefined;
  useEffect(() => {
    if (!code) return;
    let stop = false;
    const id = setInterval(() => {
      api<PairStatus>('/api/sync/pair/status', { method: 'POST', body: JSON.stringify({ code }) }).then(
        (v) => {
          if (stop) return;
          if (v.status === 'connected') {
            stop = true;
            connected(v.device);
          } else if (v.status !== 'pending') setPair((p) => (p?.code === code ? { ...p, gone: true } : p));
        },
        () => undefined,
      );
    }, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [code]);
  const secs = Math.ceil(left / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  const url = pair ? `calends://connect?server=${encodeURIComponent(server)}&code=${encodeURIComponent(pair.code)}` : '';
  return (
    <Sheet
      narrow
      title={t('settings.security.apps.pair')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={generate}>
            {t('settings.security.apps.regenerate')}
          </button>
          <span className="grow" />
          <button className="btn primary" onClick={onClose}>
            {t('settings.security.apps.done')}
          </button>
        </>
      }
    >
      <div className="stack">
        {insecureOrigin() && (
          <p className="pair-warn" role="alert">
            {t('settings.security.apps.httpsWarn')}
          </p>
        )}
        <div className="pair-box">
          <div className="pair-hint-slot">
            <p className={`pair-hint${manual ? ' is-hidden' : ''}`} aria-hidden={manual || undefined}>
              {t('settings.security.apps.scan')}
            </p>
            <p className={`pair-hint${manual ? '' : ' is-hidden'}`} aria-hidden={!manual || undefined}>
              {t('settings.security.apps.manualHint')}
            </p>
          </div>
          <div className="pair-stage">
            {manual ? (
              <div className="pair-manual">
                <div className="group-body">
                  <PairCopyRow label={t('settings.security.apps.server')} value={server} copied={copied === 'server'} onCopy={() => copy('server', server)} />
                  <PairCopyRow
                    label={t('settings.security.apps.code')}
                    value={pair?.code ?? ''}
                    mono
                    dim={expired}
                    disabled={!pair || expired}
                    copied={copied === 'code'}
                    onCopy={() => pair && copy('code', pair.code)}
                  />
                </div>
              </div>
            ) : pair ? (
              <QrCode text={url} dim={expired} />
            ) : (
              <div className="pair-qr" />
            )}
          </div>
          <p className="pair-hint" aria-live="polite" style={expired ? { color: 'var(--red)' } : undefined}>
            {!pair ? '\u00a0' : expired ? t('settings.security.apps.expired') : t('settings.security.apps.expiresIn', { time: clock })}
          </p>
          <button type="button" className="btn tinted pair-mode-btn" onClick={() => setManual((m) => !m)}>
            {manual ? t('settings.security.apps.backToQr') : t('settings.security.apps.manual')}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

function ConnectAppSheet({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState(deviceName());
  // 明文令牌只留在这个弹层里，关闭即丢弃
  const [token, setToken] = useState<string>();
  const server = serverUrl();
  const create = () =>
    run(async () => {
      const r = await api<{ token: string }>('/api/sync/tokens', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
      setToken(r.token);
      onCreated();
    });
  return (
    <Sheet
      narrow
      title={t('settings.security.apps.advanced')}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          {token ? (
            <button className="btn primary" onClick={onClose}>
              {t('settings.security.apps.done')}
            </button>
          ) : (
            <>
              <button className="btn" onClick={onClose}>
                {t('settings.security.apps.cancel')}
              </button>
              <button className="btn primary" disabled={!name.trim()} onClick={create}>
                {t('settings.security.apps.generate')}
              </button>
            </>
          )}
        </>
      }
    >
      <div className="stack">
        {token ? (
          <Group foot={t('settings.security.apps.tokenOnce')}>
            <Cell label={t('settings.security.apps.server')} sub={server} onClick={() => copyText(server, t('settings.security.apps.copied'))} />
            <Cell label={t('settings.security.apps.token')} sub={token} onClick={() => copyText(token, t('settings.security.apps.copied'))} />
          </Group>
        ) : (
          <Group foot={t('settings.security.apps.nameFoot')}>
            <Cell label={t('settings.security.apps.name')}>
              <input value={name} maxLength={60} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
            </Cell>
          </Group>
        )}
      </div>
    </Sheet>
  );
}
