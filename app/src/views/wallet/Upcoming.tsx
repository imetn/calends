import type { ReactNode } from 'react';
import { liveExpiry, type Runway } from '../../../../shared/billing.ts';
import { cnDateAuto, money } from '../../../../shared/format.ts';
import { formatTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { methodLabel, unbreakable } from '../../../../shared/payment-chain.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { Panel } from '../../components/DetailKit.tsx';
import { SubIcon } from '../../components/marks.tsx';
import { methodName } from '../../derive.ts';

/** 余额减到负的才算不够；$29.97 连扣三次 $9.99 剩下的零头（−0.000…）不算 */
const isShort = (c: Runway['upcoming'][number]) => c.balanceAfter < -0.005;

/** 只列到余额第一次不够扣的那一期，之后都不够扣，没必要再列 */
function rowsOf(r: Runway) {
  const first = r.upcoming.findIndex(isShort);
  return first < 0 ? r.upcoming.slice(0, 10) : r.upcoming.slice(0, Math.min(first + 1, 10));
}

/** 这一笔从谁那里来、差额由谁补 */
function noteOf(c: Runway['upcoming'][number], r: Runway, methods: PaymentMethod[]) {
  const m = r.method;
  const via = (c.viaChain?.length ? c.viaChain : c.fromChannelId ? [c.fromChannelId] : [])
    .map((id) => methods.find((x) => x.id === id))
    .filter((x): x is PaymentMethod => !!x && x.id !== m.parentId)
    .map((x) => unbreakable(methodName(x)))
    .join(' › ');
  if (via) {
    const from = t('wallet.runway.viaTag', { name: via });
    if (!c.channelCovered) return from;
    return `${from} (${t('wallet.runway.splitNote', { covered: money(c.channelCovered.amount, c.channelCovered.currency, { compact: true }) })})`;
  }
  const next = c.spilledTo && methods.find((x) => x.id === c.spilledTo!.methodId);
  return next && t('wallet.runway.spillToNote', { amount: money(c.spilledTo!.amount, m.currency, { compact: true }), card: methodLabel(methods, next) });
}

/**
 * 接下来的扣款：一笔一行，右边的细条是付完之后余额还剩多少，一行比一行短，看得出到哪一笔撑不住
 */
export function Upcoming({
  r,
  state,
  today,
  note,
  onOpen,
}: {
  r: Runway;
  state: AppState;
  today: string;
  /** 一句话：撑到哪天、要补多少 */
  note: ReactNode;
  onOpen: (s: Subscription) => void;
}) {
  const m = r.method;
  const rows = rowsOf(r);
  const expiry = liveExpiry(m, today);
  const full = Math.max(r.current, ...rows.map((c) => c.balanceAfter).filter(Number.isFinite), 0);
  return (
    <Panel title={t('wallet.sheet.projection')}>
      <p className="wm-say">{note}</p>
      {expiry && (
        <p className="wm-say">
          {t('wallet.editor.expires')} <b>{cnDateAuto(expiry, today)}</b>
          {r.expiring && (
            <span className="warn">
              {t('wallet.sheet.forfeit')} <b>{money(r.expiring.amount, m.currency, { compact: true })}</b>
            </span>
          )}
        </p>
      )}
      {rows.length > 0 && (
        <div className="wm-proj-list">
          {rows.map((c, i) => {
            const short = isShort(c);
            const sub = noteOf(c, r, state.methods);
            return (
              <button
                key={c.sub.id + c.date + i}
                type="button"
                className={`wm-proj-row ${short ? 'short' : ''}`}
                data-snapshot-keep
                onClick={() => onOpen(state.subscriptions.find((x) => x.id === c.sub.id) ?? c.sub)}
              >
                <SubIcon sub={c.sub} size={32} />
                <span className="wm-row-main">
                  <b>{c.sub.name}</b>
                  <span className="wm-row-meta">
                    <time dateTime={c.date}>{cnDateAuto(c.date, today)}</time>
                    {sub && <span>{sub}</span>}
                  </span>
                </span>
                <b className={`wm-proj-amt ${c.amountInMethod < 0 ? 'green' : ''}`}>{formatTotal(c.partial, m.currency, { direction: -1, compact: true })}</b>
                <span className="wm-proj-bal">
                  <span>
                    {short
                      ? t('detail.pay.lack', { amount: money(Math.min(c.amountInMethod, -c.balanceAfter), m.currency, { compact: true }) })
                      : t('detail.pay.balance', { amount: formatTotal(c.balancePartial, m.currency, { compact: true }) })}
                  </span>
                  {/* 缺汇率、算不出还剩多少时不画，空条会看成用光了 */}
                  {Number.isFinite(c.balanceAfter) && <i style={{ '--left': full > 0 ? Math.max(0, c.balanceAfter) / full : 0 } as Record<string, number>} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Panel>
  );
}
