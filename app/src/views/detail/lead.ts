import {
  chargesBetween,
  currentPhase,
  DAYS_PER_MONTH,
  diffDays,
  effectiveStatus,
  isPaidOnDay,
  isPostpaid,
  isStopped,
  manualDue,
  nextCharge,
  overdueBills,
  phaseSubs,
  priceAt,
  servedTime,
  type Charge,
} from '../../../../shared/billing.ts';
import { hasFinancialHistory, isFreeBundlePhase } from '../../../../shared/bundle.ts';
import { cnDateAuto, cnDateFull, flow, relDays } from '../../../../shared/format.ts';
import { chargeBaseOrNaN } from '../../../../shared/fx.ts';
import { chargesTotal, formatTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { netCost, transfersOf } from '../../../../shared/transfers.ts';
import type { AppState, Subscription } from '../../../../shared/types.ts';
import { toBase } from '../../derive.ts';
import { detailForecast, detailHistoryEnd } from '../detail-data.ts';

/** 订了（买断是买了、有转让是持有）多久 */
export function heldTime(sub: Subscription, state: AppState, today: string) {
  const cost = netCost(state, sub, today, state.settings.baseCurrency);
  const transfers = transfersOf(sub);
  const transferred = transfers.some((tr) => tr.date <= today);
  const end = detailHistoryEnd(sub, today);
  // 停用日不详时时长与均价算不准；卖出日已知则持有期到卖出为止，照常计算
  const undated = end.unknown && !transfers.some((tr) => tr.kind === 'sell' && tr.date <= today);
  // 实际在订的天数：各段到今天（或结束日）为止，不算断档，并行的不重复计
  const served = servedTime(sub, today);
  // 有转让时按持有期：最早买入起，卖出那天止
  const active = transferred ? cost.days : served.days;
  // 按平均月长取整：11-24 到次年 10-24 是 11 个月，不能因为差几天算成 10 个月
  const span = active < 30 ? 0 : Math.round(active / DAYS_PER_MONTH);
  const years = Math.floor(span / 12);
  const months = span % 12;
  const lifetime = sub.cycle.unit === 'lifetime' && phaseSubs(sub).length === 1;
  // 还没到开始日：没有已订时长，写「—」；顶部已标未开始、下方已写生效日，这里不重复
  const upcoming = effectiveStatus(sub, today) === 'upcoming';
  const duration = upcoming
    ? '—'
    : active < 1
      ? t('detail.kpi.startedToday')
      : years
        ? months
          ? t('detail.stats.yearsMonths', { years, months })
          : t('detail.stats.years', { count: years })
        : months
          ? t('detail.stats.months', { count: months })
          : t('detail.stats.days', { count: active });
  const gaps = served.gaps.length;
  return {
    cost,
    transferred,
    undated,
    active,
    end,
    lifetime,
    label: transferred ? t('detail.transfer.held') : lifetime ? t('detail.stats.owned') : t('detail.stats.subscribed'),
    value: undated ? '—' : duration,
    since: undated
      ? t('detail.field.endedUnknown')
      : upcoming
        ? ''
        : gaps > 0
          ? t('detail.stats.gaps', { count: gaps })
          : t('detail.period.since', { date: cnDateFull(transferred ? cost.from : sub.start) }),
  };
}

/**
 * 下一笔扣款。换区、换套餐时旧的一段可能还没到期，几段同时在付：取最早的那笔，不只看最新一段。
 * 今天要扣、还没记付款的就是下一笔，和钱包、侧栏一致；预测从明天算起，不含今天
 */
export function nextUp(sub: Subscription, today: string): Charge | undefined {
  const cur = currentPhase(sub, today);
  const st = effectiveStatus(sub, today);
  // 后付费停止、暂停后仍有最后一张账单
  if (st === 'lifetime' || (!isPostpaid(cur) && ['ended', 'terminated', 'paused'].includes(st))) return undefined;
  const now = chargesBetween(sub, today, today, today).find((c) => !c.kind && !c.paidOn && !isPaidOnDay(c, today));
  return now ?? detailForecast(sub, today).charges[0];
}

export interface LeadFact {
  label: string;
  value: string;
  tone?: 'warn';
  /** 原币金额；几笔欠缴合在一起时是写好的合计 */
  amount?: { value: number; currency: string } | string;
  alt?: string;
  notes: string[];
  /** 没有更要紧的日子，写的是订了多久：下面的指标不再重复 */
  held?: boolean;
}

/**
 * 首屏最大的那个数，跟着状态走：欠缴的最早一期、手动续费的到期日、下次扣款、服务到哪天、结束于哪天；
 * 都没有（买断、暂停）时写订了多久。金额写原币，折算成账本货币的放在小字
 */
export function leadFact(sub: Subscription, state: AppState, today: string, history: Charge[]): LeadFact {
  const base = state.settings.baseCurrency;
  const st = effectiveStatus(sub, today);
  const cur = currentPhase(sub, today);
  const freePerk = isFreeBundlePhase(cur) && !hasFinancialHistory(sub, history);
  const approx = (value: number, currency: string) => (currency !== base && Number.isFinite(value) ? `≈ ${flow(-value, base)}` : undefined);
  const inDays = (date: string) => relDays(diffDays(today, date));
  const held = (): LeadFact => {
    const h = heldTime(sub, state, today);
    const count = freePerk && !history.length ? '' : t('detail.stats.count', { count: history.length });
    return { label: h.label, value: h.value, notes: [h.since, count].filter(Boolean), held: true };
  };
  if (freePerk) return held();

  // 账单与缴费分开记且有欠缴时，先说最早未缴的那期：欠几期、共欠多少
  const owed = overdueBills(sub, today);
  if (owed.length) {
    const bill = nextUp(sub, today);
    return {
      label: t('detail.settlement.earliest'),
      value: cnDateAuto(owed[0].date, today),
      tone: 'warn',
      amount: formatTotal(chargesTotal(state, owed), base, { direction: -1, compact: true }),
      notes: [t('detail.settlement.owed', { count: owed.length }), bill ? `${t('detail.billing.nextBill')} ${cnDateAuto(bill.date, today)}` : ''].filter(
        Boolean,
      ),
    };
  }
  const md = manualDue(sub, today);
  if (md) {
    const late = !state.readonly && md.state !== 'active';
    const price = priceAt(cur, md.date);
    return {
      label: t(late ? (md.state === 'overdue' ? 'detail.renewal.overdue' : 'detail.renewal.dueToday') : 'detail.renewal.expires'),
      value: cnDateAuto(md.date, today),
      tone: late ? 'warn' : undefined,
      amount: { value: -price, currency: cur.currency },
      alt: approx(toBase(state, price, cur.currency), cur.currency),
      notes: md.state === 'active' ? [inDays(md.date)] : [],
    };
  }
  const next = nextUp(sub, today);
  if (next)
    return {
      label: t(st === 'trial' ? 'detail.renewal.afterTrial' : isPostpaid(next.sub) ? 'detail.billing.nextBill' : 'detail.ev.next'),
      value: cnDateAuto(next.date, today),
      amount: { value: -next.amount, currency: next.currency },
      alt: approx(chargeBaseOrNaN(state, next, base), next.currency),
      notes: [inDays(next.date)],
    };
  // 还没到开始日的买断：那天付一次
  const buyOn = st === 'upcoming' && cur.cycle.unit === 'lifetime' ? nextCharge(cur, today) : undefined;
  if (buyOn) {
    const price = priceAt(cur, buyOn);
    return {
      label: t('detail.ev.next'),
      value: cnDateAuto(buyOn, today),
      amount: { value: -price, currency: cur.currency },
      alt: approx(toBase(state, price, cur.currency), cur.currency),
      notes: [inDays(buyOn)],
    };
  }
  // 试用后要手动续费、还没排下一笔
  if (st === 'trial' && sub.trialEnd) return { label: t('detail.field.trialEnd'), value: cnDateAuto(sub.trialEnd, today), notes: [inDays(sub.trialEnd)] };
  if (st === 'ending' && sub.end) return { label: t('list.status.ending'), value: cnDateAuto(sub.end, today), notes: [inDays(sub.end)] };
  // 停止的订阅由下方停止卡片写停止日，这里不再重复
  const end = detailHistoryEnd(sub, today);
  const endedOn = sub.end ?? (end.unknown ? undefined : end.date);
  if (isStopped(st) && endedOn && !phaseSubs(sub).some((p) => p.stop))
    return { label: t('detail.field.endedOn'), value: cnDateAuto(endedOn, today), notes: [inDays(endedOn)] };
  return held();
}
