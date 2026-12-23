import { ChevronRight } from '../../components/ui-icons.tsx';
import { amountTotal, formatTotal, sumTotals } from '../../../../shared/fx-total.ts';
import { currentPhase, currentPrice, effectiveStatus, perLabel } from '../../../../shared/billing.ts';
import { bundleSource, bundleView, childrenOf, displayCycle, followsParent, isFreeBundlePhase } from '../../../../shared/bundle.ts';
import { money } from '../../../../shared/format.ts';
import { t } from '../../../../shared/i18n.ts';
import { resalesForChild, resalesOf, resaleValue } from '../../../../shared/perks.ts';
import type { AppState, Subscription } from '../../../../shared/types.ts';
import { Panel } from '../../components/DetailKit.tsx';
import { SubIcon } from '../../components/marks.tsx';
import { TONE } from './shared.tsx';

/** 父订阅详情的「关联订阅」卡：仅在已有附赠/加购时出现，用于查看与跳转；新增与管理在编辑表单里完成 */
export function BundleCard({ sub, state, today, onOpen }: { sub: Subscription; state: AppState; today: string; onOpen?: (s: Subscription) => void }) {
  const items = childrenOf(sub.id, state.subscriptions, today);
  if (!items.length) return null;
  const base = state.settings.baseCurrency;

  return (
    <Panel title={t('detail.bundle.title', { count: items.length })} className="dt-bundle">
      <div className="dt-bundle-list">
        {items.map(({ sub: child, link, phase: cur, upcoming }) => {
          const view = bundleView(child, state.subscriptions);
          const st = effectiveStatus(view, today);
          const free = isFreeBundlePhase(cur);
          const cycle = displayCycle(cur, upcoming ? cur.start : today);
          const childSales = [...resalesOf(sub).filter((r) => r.subId === child.id), ...resalesOf(child)].filter((r) => r.date <= today);
          const recTotal = childSales.length ? sumTotals(childSales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))) : undefined;
          return (
            <button key={child.id} type="button" className="dt-bundle-row" onClick={() => onOpen?.(child)}>
              <SubIcon sub={child} size={28} proxied />
              <span className="dt-bundle-main">
                <span className="dt-bundle-name">
                  <b>{child.name}</b>
                  {st !== 'active' && st !== 'lifetime' && (
                    <span className={`dt-badge dot ${TONE[st]}`}>
                      <i />
                      {t(`list.status.${st}`)}
                    </span>
                  )}
                </span>
                <small className="muted">
                  {t(link.follow === false ? 'detail.bundle.modeIndependent' : 'detail.bundle.modeFollow')}
                  {upcoming ? ` (${t('detail.bundle.upcoming')})` : ''}
                </small>
              </span>
              <span className="dt-bundle-price">
                {recTotal && <span className="num gain dt-bundle-rec">{formatTotal(recTotal, base, { direction: 1, compact: true })}</span>}
                {free ? (
                  <span className="dt-badge acc">{t('list.badge.included')}</span>
                ) : (
                  <span className="num">
                    {money(currentPrice(cur, upcoming ? cur.start : today), cur.currency)}
                    <small>/{perLabel({ cycle })}</small>
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

/** 附属订阅详情顶部的「主订阅」卡：写明由谁附赠 / 是谁的加购、周期模式与主订阅当前状态，整行可跳到主订阅；免费附赠被转卖时亦反查展示父订阅记下的回血 */
export function ParentCard({ sub, state, today, onOpen }: { sub: Subscription; state: AppState; today: string; onOpen?: (s: Subscription) => void }) {
  const info = bundleSource(sub, state.subscriptions, today);
  if (!info) return null;
  const { parent } = info;
  const base = state.settings.baseCurrency;
  const cur = currentPhase(bundleView(sub, state.subscriptions), today);
  const st = effectiveStatus(bundleView(parent, state.subscriptions), today);
  const follow = followsParent(cur);
  const free = isFreeBundlePhase(cur);
  const childSales = resalesForChild(sub.id, state.subscriptions).filter((x) => x.resale.date <= today);
  const recTotal = childSales.length
    ? sumTotals(childSales.map((x) => amountTotal(x.resale.amount, x.resale.currency, resaleValue(state, x.resale, base))))
    : undefined;
  return (
    <Panel className="dt-bundle dt-parent">
      <div className="dt-bundle-list">
        <button type="button" className="dt-bundle-row" onClick={() => onOpen?.(parent)} disabled={!onOpen}>
          <SubIcon sub={parent} size={32} proxied />
          <span className="dt-bundle-main">
            <span className="dt-bundle-name">
              <b>{t(free ? 'detail.bundle.fromFree' : 'detail.bundle.fromAddon', { name: parent.name })}</b>
            </span>
            <small className="muted">
              {t(follow ? 'detail.bundle.modeFollow' : 'detail.bundle.modeIndependent')}
              {recTotal && ` — ${t('detail.resale.creditedTo', { amount: formatTotal(recTotal, base, { direction: 1, compact: true }), name: parent.name })}`}
            </small>
          </span>
          {st !== 'active' && st !== 'lifetime' && (
            <span className={`dt-badge dot ${TONE[st]}`}>
              <i />
              {t('detail.bundle.parentStatus', { status: t(`list.status.${st}`) })}
            </span>
          )}
          {onOpen && <ChevronRight size={16} className="dt-parent-go" />}
        </button>
      </div>
    </Panel>
  );
}
