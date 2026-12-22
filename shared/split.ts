// 一笔合价拆到几条订阅：按币种最小单位分，余数给小数部分最大的，各项之和一定等于总额。
// 插件操作（MCP / 助手）用这一份；官方合租套餐的网页代码跑在沙箱里不能 import，自带同样的算法，由测试随机对拍保证一致。
import { DAYS_PER_MONTH } from './billing.ts';
import { currencyDecimals } from './format.ts';

export interface SplitPart {
  subscriptionId: string;
  amount: number;
}
interface Priced {
  id: string;
  price: number;
  currency: string;
  cycle: { unit: string; every: number };
}
type Rates = { rates: Record<string, number> } | undefined;

/** 金额换成最小货币单位的整数 */
export const toUnits = (n: number, currency: string) => Math.round(n * 10 ** currencyDecimals(currency));

export const unitsToAmount = (units: number, currency: string) => units / 10 ** currencyDecimals(currency);
/** 金额正好落在这个币种的最小单位上（日元不许有小数，美元最多两位），且换算后仍是安全整数 */
export function fitsCurrency(n: number, currency: string): boolean {
  const scaled = n * 10 ** currencyDecimals(currency);
  return Number.isSafeInteger(Math.round(scaled)) && Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

export function splitByWeight(total: number, ids: readonly string[], weights: readonly number[], currency: string): SplitPart[] {
  const factor = 10 ** currencyDecimals(currency);
  const units = Math.round(total * factor);
  const w = weights.some((x) => !(x >= 0)) || !weights.some((x) => x > 0) ? ids.map(() => 1) : [...weights];
  const sum = w.reduce((a, b) => a + b, 0);
  const exact = w.map((x) => (units * x) / sum);
  const out = exact.map(Math.floor);
  const order = ids.map((_, i) => i).sort((a, b) => exact[b] - out[b] - (exact[a] - out[a]) || w[b] - w[a] || a - b);
  let rest = units - out.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0 && order.length; i++, rest--) out[order[i % order.length]] += 1;
  return ids.map((subscriptionId, i) => ({ subscriptionId, amount: out[i] / factor }));
}

function cycleMonths(c: Priced['cycle']): number | null {
  const every = c.every > 0 ? c.every : 1;
  if (c.unit === 'month') return every;
  if (c.unit === 'year') return every * 12;
  if (c.unit === 'week') return (every * 7) / DAYS_PER_MONTH;
  if (c.unit === 'day') return every / DAYS_PER_MONTH;
  return null;
}

function convert(amount: number, from: string, to: string, fx: Rates): number | null {
  if (!Number.isFinite(amount)) return null;
  if (!from || from === to) return amount;
  const a = fx?.rates[from];
  const b = fx?.rates[to];
  return a && b && a > 0 && b > 0 ? (amount / a) * b : null;
}

/** 按各订阅折成同一币种的月成本拆；任何一条缺汇率就平均拆，不拿缺的当 0 */
export function splitByCost(total: number, ids: readonly string[], subs: ReadonlyMap<string, Priced>, currency: string, fx: Rates): SplitPart[] {
  const costs = ids.map((id) => {
    const s = subs.get(id);
    const months = s ? cycleMonths(s.cycle) : null;
    return s && months ? convert(s.price / months, s.currency, currency, fx) : 0;
  });
  const even = costs.some((v) => v === null);
  return splitByWeight(
    total,
    ids,
    costs.map((v) => (even ? 1 : v!)),
    currency,
  );
}
