import { Fragment, type ReactNode } from 'react';
import {
  addDays,
  addMonths,
  chargeFundingMethodId,
  chargeMethodId,
  chargeServicePeriod,
  chargeViaMethodId,
  diffDays,
  isPostpaid,
  refundsOf,
  type Charge,
} from '../../../../shared/billing.ts';
import { cnDateAuto, cnDateFull, flow, money, monthLabel, weekdayOf, wholeOpts } from '../../../../shared/format.ts';
import { intlLocale, t } from '../../../../shared/i18n.ts';
import { numberFormat } from '../../../../shared/intl.ts';
import { usageWithin, type MeterRow } from '../../../../shared/meters.ts';
import type { AppState, Meter } from '../../../../shared/types.ts';
import { PayBadge } from '../../components/marks.tsx';
import { methodOf } from './shared.tsx';

export const qty = (n: number) => numberFormat(intlLocale(), { maximumFractionDigits: 3 }).format(n);
/** 固定小数位的数量：同一指标按 meterDecimals() 的位数写，一列里不出现 24 与 12.67 混排 */
export const fixedQty = (d: number) => (n: number) => numberFormat(intlLocale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
export const withUnit = (n: number, unit: string, f = qty) => (unit ? `${f(n)} ${unit}` : f(n));

/** 单价常是零点几（每度电、每 GB），多留一位小数 */
export const unitMoney = (p: number, currency: string, unit: string) => {
  const s = money(p, currency, Math.abs(p) < 1 ? { decimals: 3 } : {});
  return unit ? `${s}/${unit}` : s;
};

/** 起止日：今年内省略年份；跨年或不在今年时两头都写年份，不出现「4月10日 – 4月9日」 */
export function rangeLabel(from: string, last: string, today: string) {
  const f = from.slice(0, 4) === last.slice(0, 4) ? (d: string) => cnDateAuto(d, today) : cnDateFull;
  return `${f(from)} – ${f(last)}`;
}

/** 计费周期的写法：正好是一个自然月时写「2026年8月」，否则写起止日 */
export function periodLabel(p: { from: string; until: string }, today: string) {
  return p.from.endsWith('-01') && p.until === addMonths(p.from, 1) ? monthLabel(p.from.slice(0, 7)) : rangeLabel(p.from, addDays(p.until, -1), today);
}

/** 这一笔结算的那段时间里记下的用量；退款等非周期扣款没有 */
export function chargeUsage(readings: MeterRow[] | undefined, c: Charge) {
  if (!readings || c.kind) return undefined;
  const p = chargeServicePeriod(c.sub, c.date, c.serviceDate);
  return usageWithin(readings, p.from, p.until);
}

/** 几笔扣款结算的那些时间里记下的用量：并行方案的服务期重叠时同一条记录只算一次，不累加每笔的用量 */
export function chargesUsage(readings: MeterRow[] | undefined, charges: Charge[]) {
  if (!readings) return undefined;
  const periods = charges.filter((c) => !c.kind).map((c) => chargeServicePeriod(c.sub, c.date, c.serviceDate));
  const hit = readings.filter((r) => periods.some((p) => usageWithin([r], p.from, p.until) != null));
  return usageWithin(hit, '', '9999-99-99');
}

/**
 * 这一笔的服务期没被记录覆盖完（年付车险才记到 3 月，或累计读数从半途才开始记），或这期还有退款、补差：
 * 整笔 ÷ 已记用量不是单价，提示框不写。尾部差的天数不超过这期记录的间隔算记完了（每月 15 日记一次的月付）
 */
export function chargeOpen(readings: MeterRow[] | undefined, c: Charge) {
  const p = chargeServicePeriod(c.sub, c.date, c.serviceDate);
  if (c.sub.payments?.some((x) => (x.kind === 'refund' || x.kind === 'adjust') && x.date >= p.from && x.date < p.until)) return true;
  const used = readings?.filter((r) => r.usage != null) ?? [];
  const within = used.filter((r) => r.reading.date >= p.from && r.reading.date < p.until);
  const head = within[0]?.since;
  if (!head || head > p.from) return true;
  const tail = diffDays(within.at(-1)!.reading.date, addDays(p.until, -1));
  if (tail <= 0) return false;
  if (!used.some((r) => r.reading.date >= p.until)) return true;
  return tail > Math.max(...within.map((r) => diffDays(r.since ?? r.reading.date, r.reading.date)));
}

/**
 * 单笔扣款的提示框，费用走势与用量走势共用：标题行扣款日，下面左字段右内容——
 * 计费周期、金额（原币）、与图表货币不同时的折合、首期优惠原价、用量与平均单价、支付方式。
 * 后付费的周期账单按所属周期归：标题写周期，扣款日另起一行。
 */
export function ChargeTip({
  c,
  state,
  today,
  whole,
  future,
  convert,
  full,
  usage,
  open,
  meter,
  decimals,
  extra,
  note,
  owed,
}: {
  c: Charge;
  state: AppState;
  today: string;
  /** 金额全是整数的币种（wholeCurrencies），与扣款记录同一写法 */
  whole?: Set<string>;
  future?: boolean;
  /** 原币与图表货币不同时，把几笔折成图表货币并格式化（按各自日期的汇率）；同币种不传 */
  convert?: (list: Charge[]) => ReactNode;
  /** 首期优惠期间的原价（已格式化） */
  full?: ReactNode;
  usage?: number;
  /** 服务期还没记完（chargeOpen）：只写用量，不写平均单价 */
  open?: boolean;
  meter?: Meter;
  /** 用量的小数位（meterDecimals），与用量卡、扣款记录一致 */
  decimals?: number;
  /** 用量下面再加一行（同期的关联指标） */
  extra?: ReactNode;
  note?: string;
  /** 分开记时这一期还没缴的部分：本笔写成已缴部分，下面再写待缴或逾期 */
  owed?: Charge;
}) {
  // 后来退回的钱，按退款日期折算；refundsOf 已保证同币种
  const refunds: Charge[] = refundsOf(c).map((r) => ({
    ...c,
    date: r.date,
    amount: r.amount,
    kind: 'refund',
    settled: r.settled,
    projected: false,
    paidOn: undefined,
    serviceDate: undefined,
    funding: undefined,
    valuationParts: undefined,
  }));
  const net = Math.round((c.amount + refunds.reduce((a, r) => a + r.amount, 0)) * 100) / 100;
  // 终身买断没有计费周期
  const p = c.kind || c.sub.cycle.unit === 'lifetime' ? undefined : chargeServicePeriod(c.sub, c.date, c.serviceDate);
  const post = p && isPostpaid(c.sub);
  const row = (label: string, value: ReactNode) => (
    <div className="cc-tip-r">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
  // 外币金额后面跟折合，同一行写完（是否带约等于由调用方按是否汇率估算决定）
  const withFx = (value: ReactNode, list: Charge[]) => (
    <>
      {value}
      {convert && <em className="cc-tip-x">{convert(list)}</em>}
    </>
  );
  return (
    <>
      {post ? (
        <div className="cc-tip-h">
          <b>{periodLabel(p, today)}</b>
        </div>
      ) : (
        <div className="cc-tip-h">
          <b>{cnDateFull(c.date)}</b>
          <span>{weekdayOf(c.date)}</span>
        </div>
      )}
      {p && !post && row(t('detail.chart.period'), rangeLabel(p.from, addDays(p.until, -1), today))}
      {/* 账单与缴费分开记：账单日与实际缴费日不同时写缴费日 */}
      {(post || (c.paidOn && c.paidOn !== c.date)) && !c.unpaid && row(t('detail.chart.paidOn'), cnDateFull(c.paidOn ?? c.date))}
      {row(
        c.unpaid
          ? t(`detail.settlement.${c.unpaid}`)
          : owed
            ? t('detail.settlement.partial')
            : c.kind
              ? t(`core.paymentKind.${c.kind}`)
              : future
                ? t('detail.timeline.planned')
                : t('detail.field.amount'),
        withFx(flow(-c.amount, c.currency, wholeOpts(c.amount, c.currency, whole)), [c]),
      )}
      {owed?.unpaid && row(t(`detail.settlement.${owed.unpaid}`), flow(-owed.amount, owed.currency, wholeOpts(owed.amount, owed.currency, whole)))}
      {/* 这一笔后来退了钱：逐笔写哪天退、退多少，最后是扣除退款后的实际花费；外币都在同一行带折合 */}
      {refunds.map((r, i) => (
        <Fragment key={`refund-${i}`}>
          {row(
            t('core.paymentKind.refund'),
            withFx(`${cnDateAuto(r.date, today)} ${flow(-r.amount, c.currency, wholeOpts(r.amount, c.currency, whole))}`, [r]),
          )}
        </Fragment>
      ))}
      {refunds.length > 0 && row(t('detail.chart.net'), withFx(flow(-net, c.currency, wholeOpts(net, c.currency, whole)), [c, ...refunds]))}
      {full != null && row(t('detail.chart.regular'), full)}
      {usage != null && meter && row(t('detail.meters.head.usage'), withUnit(usage, meter.unit, decimals != null ? fixedQty(decimals) : qty))}
      {extra}
      {usage != null && !open && meter && usage > 0 && c.amount > 0 && row(t('detail.chart.average'), unitMoney(c.amount / usage, c.currency, meter.unit))}
      {row(
        t('detail.chart.method'),
        <PayBadge m={methodOf(state, chargeMethodId(c))} via={methodOf(state, chargeViaMethodId(c))} funding={methodOf(state, chargeFundingMethodId(c))} />,
      )}
      {note && <div className="cc-tip-f">{note}</div>}
    </>
  );
}
