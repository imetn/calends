// 一条订阅的下一笔扣款，在支付路径的每个账户上各发生什么：谁付、付多少、付完还剩多少、谁用不到。
// 只读余额推算（runwaysFor）已有的结果，不另算一遍余额，订阅弹窗与余额续航的口径因此一致。
import { convert, type Runway } from './billing.ts';
import { parentWalletOf, type PathStop } from './payment-chain.ts';
import type { FxTable, PaymentMethod } from './types.ts';

export type ChargeRole =
  /** 从这里付钱；amount 算不出时不写 */
  | 'pays'
  /** 该它付，但余额不够，后面也没有别的来源；lack 是差多少 */
  | 'short'
  /** 余额不够，这一笔整笔转给下一个账户 */
  | 'skipped'
  /** 前面的账户已经付清，轮不到它 */
  | 'idle'
  /** 没有记余额，钱只从这里经过 */
  | 'passes'
  /** 没有要扣的下一笔，或者推算不出 */
  | 'none';

export interface ChargeStep {
  stop: PathStop<PaymentMethod>;
  role: ChargeRole;
  amount?: number;
  currency: string;
  /** 付完这一笔还剩多少（账户币种） */
  after?: number;
  lack?: number;
  /** 路径里没写、前面余额不够才接手的账户 */
  backup?: boolean;
}

interface NextCharge {
  subId: string;
  /** 没有下一笔时不给 */
  due?: string;
  price: number;
  currency: string;
}

const EPS = 0.005;

/** stops 按扣款顺序：商家先找谁，谁就排第一 */
export function chargeSteps(
  methods: readonly PaymentMethod[],
  stops: readonly PathStop<PaymentMethod>[],
  runways: ReadonlyMap<string, Runway>,
  { subId, due, price, currency }: NextCharge,
  today: string,
  fx: FxTable,
): ChargeStep[] {
  const idOf = (s: PathStop<PaymentMethod>) => (s.pocket ?? s.method).id;
  if (!due || !(price > 0)) return stops.map((stop) => ({ stop, role: 'none', currency }));

  const queue = stops.map((stop) => ({ stop, backup: false }));
  const steps: ChargeStep[] = [];
  /** 还没付的部分占整笔的比例；NaN 表示缺汇率，说不清 */
  let left = 1;
  for (let i = 0; i < queue.length; i++) {
    const { stop, backup } = queue[i];
    const m = stop.pocket ?? stop.method;
    const r = runways.get(m.id);
    const push = (role: ChargeRole, extra: Partial<ChargeStep> = {}) =>
      steps.push({ stop, role, currency: m.currency, ...(backup ? { backup } : {}), ...extra });

    if (left <= 1e-9) {
      push('idle');
      continue;
    }
    if (!r) {
      if (i < queue.length - 1) push('passes');
      else push('pays', { currency, ...(Number.isFinite(left) ? { amount: price * left } : {}) });
      continue;
    }

    const planned = r.forecast.find((c) => c.sub.id === subId && c.date === due && !(c.amountInMethod <= 0));
    const now = due === today ? r.dueToday.find((c) => c.sub.id === subId) : undefined;
    const settled = due === today ? r.settledToday?.find((c) => c.subId === subId) : undefined;
    const spilled = r.spilled?.find((c) => c.subId === subId && c.date === due);
    // 余额不够时接手的账户可能没写在路径里（零钱平时不够就用零钱通）：接到队尾
    for (const id of spilled?.rest ?? (settled && r.current <= 0 ? settled.rest : [])) {
      if (queue.some((q) => idOf(q.stop) === id)) continue;
      const next = methods.find((x) => x.id === id);
      const wallet = next && parentWalletOf(methods, next);
      if (next) queue.push({ stop: wallet ? { method: wallet, pocket: next } : { method: next }, backup: true });
    }

    const paid = (planned ?? now)?.amountInMethod;
    if (paid != null) {
      if (!Number.isFinite(paid)) {
        left = NaN;
        push('pays');
        continue;
      }
      const after = planned ? planned.balanceAfter : r.current;
      const known = Number.isFinite(after) ? { after } : {};
      if (spilled || planned?.spilledTo) {
        const whole = planned?.spilledTo ? paid + planned.spilledTo.amount : convert(price, currency, m.currency, fx) * left;
        push('pays', { amount: paid, ...known });
        left = left * Math.max(0, 1 - paid / whole);
        continue;
      }
      const lack = planned
        ? Math.min(paid, -planned.balanceAfter)
        : r.shortfall?.sub.id === subId && r.shortfall.date === today
          ? (r.shortfallAmount ?? paid) - Math.max(0, r.beforeShortfall ?? 0)
          : 0;
      if (lack > EPS) push('short', { amount: paid, lack });
      else push('pays', { amount: paid, ...known });
      left = 0;
      continue;
    }
    if (spilled) {
      push('skipped');
      continue;
    }
    if (settled) {
      // 今天校准过余额：这一笔算已经扣掉，付没付从余额上看不出金额
      if (r.current <= 0 && settled.toMethodId) push('skipped');
      else {
        push('pays', { currency, amount: price * left, after: r.current });
        left = 0;
      }
      continue;
    }
    push('none');
    left = NaN;
  }
  return steps;
}
