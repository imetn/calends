import { Tag } from '../../components/ui-icons.tsx';
import { amountTotal, formatTotal, sumTotals } from '../../../../shared/fx-total.ts';
import { cycleLabel } from '../../../../shared/billing.ts';
import { childrenOf } from '../../../../shared/bundle.ts';
import { cnDateFull } from '../../../../shared/format.ts';
import { t } from '../../../../shared/i18n.ts';
import { perksOf, perkStatus, resalesForPerk, resaleValue, type PerkStatus } from '../../../../shared/perks.ts';
import type { AppState, Subscription } from '../../../../shared/types.ts';
import { Panel } from '../../components/DetailKit.tsx';

const ORDER: Record<PerkStatus, number> = { active: 0, paused: 0, used: 1, expired: 2, ended: 2 };

/**
 * 订阅详情的「附带权益」独立区块（与「关联订阅」视觉同构）：
 * - 零侵入红线：没有任何可展示权益时完全不渲染；
 * - 已开通并出现在上方「关联订阅」中的权益不在此重复展示（原始数据在编辑器里完整保留）；
 * - 已使用 / 已过期 / 已失效自动沉底并弱化划线，右侧回血额保持清晰。
 */
export function PerksCard({ sub, state, today, onEdit }: { sub: Subscription; state: AppState; today: string; onEdit?: (perkId: string) => void }) {
  const list = perksOf(sub);
  if (!list.length) return null;
  const linkedIds = new Set(childrenOf(sub.id, state.subscriptions, today).map((c) => c.sub.id));
  const items = list
    .map((pk, index) => ({ pk, index, st: perkStatus(sub, pk, today) }))
    .filter(({ pk }) => !pk.linkedSubId || !linkedIds.has(pk.linkedSubId))
    .sort((a, b) => ORDER[a.st] - ORDER[b.st] || a.index - b.index);
  if (!items.length) return null;
  const base = state.settings.baseCurrency;

  return (
    <Panel title={t('detail.perk.title', { count: items.length })} className="dt-bundle dt-perks">
      <div className="dt-bundle-list">
        {items.map(({ pk, st }) => {
          const done = st === 'used' || st === 'expired' || st === 'ended';
          const sales = resalesForPerk(sub, pk.id).filter((r) => r.date <= today);
          const recTotal = sales.length ? sumTotals(sales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))) : undefined;
          const meta = [
            pk.cycle ? cycleLabel(pk.cycle) : undefined,
            pk.from && pk.until
              ? `${cnDateFull(pk.from)} – ${cnDateFull(pk.until)}`
              : pk.until
                ? t('detail.perk.untilShort', { date: cnDateFull(pk.until) })
                : pk.from
                  ? t('detail.perk.fromShort', { date: cnDateFull(pk.from) })
                  : undefined,
            pk.note,
          ]
            .filter(Boolean)
            .join(' / ');

          return (
            <button key={pk.id} type="button" className={`dt-bundle-row ${done ? 'dt-perk-done' : ''}`} onClick={() => onEdit?.(pk.id)} disabled={!onEdit}>
              <span className="dt-perk-ico" aria-hidden="true">
                <Tag size={14} />
              </span>
              <span className="dt-bundle-main">
                <span className="dt-bundle-name">
                  <b>{pk.name}</b>
                </span>
                {meta && <small className="muted">{meta}</small>}
              </span>
              {(recTotal || st !== 'active') && (
                <span className="dt-bundle-price">
                  {recTotal && <span className="num gain dt-perk-rec">{formatTotal(recTotal, base, { direction: 1, compact: true })}</span>}
                  {st !== 'active' && (
                    <span className={`dt-badge ${st === 'used' ? 'ok' : st === 'paused' ? 'warn' : ''}`}>{t(`detail.perk.status.${st}`)}</span>
                  )}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </Panel>
  );
}
