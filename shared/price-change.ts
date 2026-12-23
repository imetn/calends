// 即将调价（首期优惠到期、同阶段未来 priceHistory、upcomingPhase）的展示格式化：
// 供订阅卡片、列表行与详情页共用，保持百分比、年化差额与悬停提示文案一致。
import { perLabel, type UpcomingPriceChange } from './billing.ts';
import { cnDateFull, money } from './format.ts';
import { t } from './i18n.ts';

/** 格式化百分比（绝对值小于 10% 保留 1 位小数，其余保留 1 位除非整除，如 25.3%、20%） */
export function formatChangePct(pct: number): string {
  const abs = Math.abs(pct) * 100;
  const rounded = Math.round(abs * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

/** 格式化带正负号的简短百分比（如 +4.1%、-12.5%），年差额不足 0.005 或四舍五入为 0% 时返回 undefined */
export function priceChangePctText(ch: UpcomingPriceChange): string | undefined {
  if (!ch.sameCurrency || ch.annualDiff == null || !Number.isFinite(ch.annualDiff) || Math.abs(ch.annualDiff) < 0.005) return undefined;
  if (ch.pct == null || !Number.isFinite(ch.pct)) return undefined;
  const pct = formatChangePct(ch.pct);
  if (pct === '0%') return undefined;
  return `${ch.annualDiff > 0 ? '+' : '-'}${pct}`;
}

/** 格式化「百分比 + 年化差额」摘要，跨币种或无年化差额时返回 undefined */
export function priceChangeDeltaText(ch: UpcomingPriceChange): string | undefined {
  if (!ch.sameCurrency || ch.annualDiff == null || !Number.isFinite(ch.annualDiff) || Math.abs(ch.annualDiff) < 0.005) return undefined;
  const annual = money(Math.abs(ch.annualDiff), ch.nextCurrency);
  const up = ch.annualDiff > 0;
  if (ch.pct != null && Number.isFinite(ch.pct)) {
    const pct = formatChangePct(ch.pct);
    if (pct !== '0%') return t(up ? 'list.priceChange.diffUp' : 'list.priceChange.diffDown', { pct, annual });
  }
  return t(up ? 'list.priceChange.diffAnnualUp' : 'list.priceChange.diffAnnualDown', { annual });
}

/** 格式化简短价格标签（如 A$99/yr，compact 省略 .00 便于放进角标） */
export function priceWithCycle(price: number, currency: string, cycle: UpcomingPriceChange['nextCycle'], compact = false): string {
  const amt = money(price, currency, { compact });
  return cycle.unit === 'lifetime' ? amt : `${amt}/${perLabel({ cycle })}`;
}

/** 即将调价的完整多行悬停提示：当前价、下期续费价、生效日期、涨跌幅与年度差额 */
export function priceChangeTooltip(ch: UpcomingPriceChange): string {
  const current = priceWithCycle(ch.currentPrice, ch.currentCurrency, ch.currentCycle);
  const next = priceWithCycle(ch.nextPrice, ch.nextCurrency, ch.nextCycle);
  const delta = priceChangeDeltaText(ch);
  return [
    ch.planned ? t('list.change.planned').trim() : '',
    t('list.priceChange.currentLine', { price: current }),
    t('list.priceChange.nextLine', { price: next }),
    t('list.priceChange.effectiveLine', { date: cnDateFull(ch.date) }),
    delta ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}
