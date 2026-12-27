import { currentPrice, perLabel } from '../../../../shared/billing.ts';
import { cnDateAuto, money } from '../../../../shared/format.ts';
import { t } from '../../../../shared/i18n.ts';
import { priceChangeTooltip, priceWithCycle } from '../../../../shared/price-change.ts';
import type { PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { Icon } from '../../components/icons.tsx';
import { MethodMark, SubIcon } from '../../components/marks.tsx';
import { CircleAlert, TrendingDown, TrendingUp } from '../../components/ui-icons.tsx';
import { IconButton } from '../../components/ui.tsx';
import type { StackEntry } from './stack-data.ts';

/** 名称下面一行：下次扣款日，以及余额不足、到期不续、即将调价 */
function Facts({ e, today }: { e: StackEntry; today: string }) {
  const { due, short, ending, change } = e;
  const until = ending != null && !due && ending;
  return (
    <>
      {due && (
        <span className={short ? 'short' : undefined}>
          {short && <CircleAlert size={12} />}
          {cnDateAuto(due, today)}
        </span>
      )}
      {short && <span className="short">{t('wallet.card.low')}</span>}
      {until && <span className="ending">{t('list.serviceUntil', { date: cnDateAuto(until, today) })}</span>}
      {ending != null && !until && <span className="ending">{t('list.status.ending')}</span>}
      {change && (
        <span className={change.direction > 0 ? 'rise' : change.direction < 0 ? 'fall' : undefined} title={priceChangeTooltip(change)}>
          {change.direction > 0 ? <TrendingUp size={12} /> : change.direction < 0 ? <TrendingDown size={12} /> : null}
          {priceWithCycle(change.nextPrice, change.nextCurrency, change.nextCycle, true)}
        </span>
      )}
    </>
  );
}

/** 一期多少钱；不是按月付的写明周期，免得和旁边的每月金额混在一起读 */
export function EntryPrice({ e, today }: { e: StackEntry; today: string }) {
  const { cycle, currency } = e.view;
  return (
    <span className="wk-price">
      {money(currentPrice(e.view, today), currency)}
      {!(cycle.unit === 'month' && cycle.every === 1) && <small>/{perLabel(e.view).trim()}</small>}
    </span>
  );
}

/** 小票上的一条订阅：点开看详情；各条的下一笔不是同一处付时，写明这一条由谁付 */
export function StackRow({
  e,
  today,
  payer,
  onOpen,
  onChange,
}: {
  e: StackEntry;
  today: string;
  /** 下一笔由谁付；都从同一处付时不写 */
  payer?: { m: PaymentMethod; name: string };
  onOpen: (s: Subscription) => void;
  onChange?: (s: Subscription) => void;
}) {
  return (
    <div className="wk-row" data-row={e.key}>
      <button type="button" className="wk-row-main" data-snapshot-keep onClick={() => onOpen(e.sub)}>
        <SubIcon sub={e.sub} size={32} />
        <span className="wk-row-name">
          <b>{e.sub.name}</b>
          <small>
            <Facts e={e} today={today} />
            {payer && (
              <span className="wk-payer">
                <MethodMark m={payer.m} size={14} flag={false} />
                <span>{payer.name}</span>
              </span>
            )}
          </small>
        </span>
        <EntryPrice e={e} today={today} />
      </button>
      {onChange && (
        <IconButton
          className="wk-change"
          data-snapshot-hide
          aria-label={`${t('detail.field.changeRoute')} ${e.sub.name}`}
          title={t('detail.field.changeRoute')}
          onClick={() => onChange(e.sub)}
        >
          <Icon name="swap" />
        </IconButton>
      )}
    </div>
  );
}
