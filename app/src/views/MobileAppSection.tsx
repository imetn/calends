import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { encode } from 'uqr';
import { addDays, diffDays, effectiveStatus, runwayFor } from '../../../shared/billing.ts';
import { flow, localTime, monthLabel, nearDate } from '../../../shared/format.ts';
import { chargesTotal, formatTotal } from '../../../shared/fx-total.ts';
import { t } from '../../../shared/i18n.ts';
import { BALANCE_KINDS, type AppState } from '../../../shared/types.ts';
import { base, storageKey } from '../base.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Icon } from '../components/icons.tsx';
import { SubIcon } from '../components/marks.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { allCharges, catColor } from '../derive.ts';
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

/** 根据当前账本真实数据渲染一组微缩 iOS 原生桌面小组件预览；空账本时回退到精致示例，缺失汇率不伪造 0 */
function IosWidgetsPreview({ state, today }: { state: AppState; today: string }) {
  const ym = today.slice(0, 7);
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  const daysInMonth = new Date(year, month, 0).getDate();
  const todayDay = Number(today.slice(8, 10));
  const weekStart = state.settings.weekStart ?? 1;
  const firstDow = new Date(year, month - 1, 1).getDay();
  const leadBlanks = (firstDow - weekStart + 7) % 7;

  const data = useMemo(() => {
    const monthStart = `${ym}-01`;
    const monthEnd = `${ym}-${String(daysInMonth).padStart(2, '0')}`;
    const hasSubs = state.subscriptions.length > 0;
    const monthCharges = allCharges(state, monthStart, monthEnd, today).filter((c) => c.kind !== 'failed');
    const paidCharges = monthCharges.filter((c) => c.date <= today);
    const dueCharges = monthCharges.filter((c) => c.date > today);
    const paidTot = chargesTotal(state, paidCharges);
    const dueTot = chargesTotal(state, dueCharges);
    const baseCcy = state.settings.baseCurrency;

    // 只有当月已扣与待扣均无缺汇率时才展示真实撕纸进度条，避免把缺失汇率算成 0
    let tear: { paid: string; due: string; pct: number } | undefined;
    if (!hasSubs) {
      tear = { paid: '$42', due: '$58', pct: 42 };
    } else if (!Number.isNaN(paidTot.value) && !Number.isNaN(dueTot.value) && paidTot.value + dueTot.value > 0) {
      const pct = Math.min(82, Math.max(18, Math.round((paidTot.value / (paidTot.value + dueTot.value)) * 100)));
      tear = {
        paid: formatTotal(paidTot, baseCcy, { direction: 1, compact: true }),
        due: formatTotal(dueTot, baseCcy, { direction: 1, compact: true }),
        pct,
      };
    }

    const upcoming = allCharges(state, today, addDays(today, 90), today)
      .filter((c) => c.kind !== 'failed')
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 2);

    const dayColor = new Map<number, string>();
    if (hasSubs) {
      for (const c of monthCharges) {
        const d = Number(c.date.slice(8, 10));
        if (!dayColor.has(d)) dayColor.set(d, catColor(c.sub.category));
      }
    } else {
      dayColor.set(Math.min(daysInMonth, 4), 'var(--c1)');
      dayColor.set(Math.min(daysInMonth, 12), 'var(--c4)');
      dayColor.set(Math.min(daysInMonth, 19), 'var(--c5)');
      dayColor.set(Math.min(daysInMonth, 26), 'var(--c2)');
    }

    const activeCount = hasSubs ? state.subscriptions.filter((s) => effectiveStatus(s, today) === 'active').length : 8;
    const balanceRunway = state.methods
      .filter((m) => BALANCE_KINDS.includes(m.kind) && state.subscriptions.some((s) => s.methodId === m.id))
      .map((m) => ({ m, r: runwayFor(m, state, today) }))
      .find((x) => x.r && x.r.monthlyDrain > 0);

    return { hasSubs, tear, upcoming, dayColor, activeCount, balanceRunway };
  }, [state, today, ym, daysInMonth]);

  const runwayDays = data.balanceRunway?.r?.runsOutOn ? Math.max(0, diffDays(today, data.balanceRunway.r.runsOutOn)) : undefined;
  const runwayFilled = runwayDays == null ? 5 : Math.min(6, Math.max(1, Math.round(Math.min(180, runwayDays) / 30)));

  return (
    <div className="app-hero-stage" aria-hidden="true">
      {/* 中号桌面小组件：本月撕纸进度 + 即将扣款 */}
      <div className="ios-w ios-w-med">
        <div className="ios-w-head">
          <span className="ios-w-title">{t('settings.security.apps.previewUpcoming')}</span>
          <span className="ios-w-meta">{monthLabel(ym)}</span>
        </div>
        {data.tear && (
          <div className="ios-tear">
            <span className="ios-tear-paid" style={{ width: `${data.tear.pct}%` }}>
              <span className="ios-tear-lbl">{t('settings.security.apps.previewPaid')}</span>
              <span className="ios-tear-val tnum">{data.tear.paid}</span>
            </span>
            <span className="ios-tear-due">
              <span className="ios-tear-lbl">{t('settings.security.apps.previewDue')}</span>
              <span className="ios-tear-val tnum">{data.tear.due}</span>
            </span>
          </div>
        )}
        <div className="ios-up-list">
          {data.upcoming.length > 0 ? (
            data.upcoming.map((c, i) => {
              const d = diffDays(today, c.date);
              return (
                <div className="ios-up-row" key={`${c.sub.id}-${c.date}-${i}`}>
                  <SubIcon sub={c.sub} size={22} />
                  <span className="ios-up-name">{c.sub.name}</span>
                  <span className={`ios-up-when${d <= 3 ? ' hot' : ''}`}>{nearDate(c.date, today)}</span>
                  <span className="ios-up-amt tnum">{flow(-c.amount, c.currency)}</span>
                </div>
              );
            })
          ) : (
            <>
              <div className="ios-up-row">
                <span className="ios-sample-dot" style={{ background: 'var(--c2)' }} />
                <span className="ios-up-name">YouTube Premium</span>
                <span className="ios-up-when hot">{nearDate(addDays(today, 1), today)}</span>
                <span className="ios-up-amt tnum">$13.99</span>
              </div>
              <div className="ios-up-row">
                <span className="ios-sample-dot" style={{ background: 'var(--c5)' }} />
                <span className="ios-up-name">Claude Pro</span>
                <span className="ios-up-when">{nearDate(addDays(today, 5), today)}</span>
                <span className="ios-up-amt tnum">$20.00</span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 下排双小号组件：订阅日历 + 钱包续航 / 实时同步状态 */}
      <div className="ios-w-pair">
        <div className="ios-w ios-w-sm">
          <div className="ios-w-head">
            <span className="ios-w-title">{t('settings.security.apps.previewCalendar')}</span>
            <span className="ios-w-meta tnum">{month}</span>
          </div>
          <div className="ios-cal-grid">
            {Array.from({ length: leadBlanks }, (_, i) => (
              <span key={`b-${i}`} className="ios-cal-d empty" />
            ))}
            {Array.from({ length: daysInMonth }, (_, i) => {
              const d = i + 1;
              const isToday = d === todayDay;
              const color = data.dayColor.get(d);
              return (
                <span
                  key={d}
                  className={`ios-cal-d${isToday ? ' today' : ''}${color ? ' has' : ''}`}
                  style={!isToday && color ? { background: color } : undefined}
                />
              );
            })}
          </div>
        </div>

        <div className="ios-w ios-w-sm ios-w-stat">
          {data.balanceRunway && runwayDays != null ? (
            <>
              <div className="ios-w-head">
                <span className="ios-w-title">{t('settings.security.apps.previewRunway')}</span>
              </div>
              <div className="ios-stat-big tnum">{t('settings.days', { count: runwayDays })}</div>
              <div className="ios-stat-sub">{data.balanceRunway.m.name}</div>
              <div className="ios-runway-bars">
                {Array.from({ length: 6 }, (_, i) => (
                  <span key={i} className={`ios-runway-seg${i < runwayFilled ? ' on' : ''}`} />
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="ios-w-head">
                <span className="ios-w-title">{t('settings.security.apps.previewActive')}</span>
              </div>
              <div className="ios-stat-big tnum">{data.activeCount}</div>
              <div className="ios-sync-pill">
                <span className="ios-sync-dot" />
                <span>{t('settings.security.apps.previewSynced')}</span>
              </div>
            </>
          )}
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
      <div className="app-hero-top">
        <div className="app-hero-brand">
          <CalendsAppIcon size={44} />
          <div className="app-hero-heading">
            <h2>{t('settings.security.apps.title')}</h2>
            <span className="app-hero-plat">{t('settings.security.apps.platforms')}</span>
          </div>
        </div>
        <button type="button" className="app-hero-dismiss" onClick={onMoveToBottom}>
          {t('settings.security.apps.moveToBottom')}
        </button>
      </div>

      <div className="app-hero-grid">
        <div className="app-hero-copy">
          <p className="app-hero-desc">{t('settings.security.apps.heroDesc')}</p>
          <div className="app-hero-feats">
            <span className="app-hero-feat">
              <Icon name="home" size={14} />
              <span>{t('settings.security.apps.featWidgets')}</span>
            </span>
            <span className="app-hero-feat">
              <Icon name="cal" size={14} />
              <span>{t('settings.security.apps.featCalendar')}</span>
            </span>
            <span className="app-hero-feat">
              <Icon name="swap" size={14} />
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
        <IosWidgetsPreview state={state} today={today} />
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
