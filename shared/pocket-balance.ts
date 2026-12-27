// 把钱包自己的余额搬进新建的子余额：账户、订阅路径和单笔付款一起改，纯函数，不读写存储。
import { addDays } from './billing.ts';
import { chargeOverride, paymentRouteAt, resolveChargeRoute, routeHops, sameRoute, type PaymentRoute } from './payment-chain.ts';
import { rerouteSubs } from './phases.ts';
import type { AppState, PaymentMethod, Phase } from './types.ts';

type Paid = Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory' | 'payments'>;

/**
 * 给钱包新建一项余额（微信支付的零钱）并把钱包原有的余额搬进去：钱包自己不再记余额，
 * 从校准日次日起由钱包出钱的扣款改由这项余额出，连同已经记下的单笔付款——余额是从校准日往后推的，
 * 归属不跟着走，已扣的钱会凭空回来、以后的扣款也不再占用余额。
 * 返回要一起保存的账户与订阅；钱包没有余额可搬时只有新余额自己。
 */
export function moveBalanceToPocket(st: Pick<AppState, 'methods' | 'subscriptions'>, pocket: PaymentMethod, today: string) {
  const wallet = st.methods.find((m) => m.id === pocket.parentId);
  if (!wallet || wallet.balance == null || pocket.balance == null) return { methods: [pocket], subscriptions: [] };
  const asOf = wallet.balanceAsOf && wallet.balanceAsOf < today ? wallet.balanceAsOf : today;
  const from = addDays(asOf, 1);
  // 钱包排在中间、后面还有卡时，原来也是先用钱包的余额、不够再走那张卡
  const next = (route: PaymentRoute): PaymentRoute | undefined => {
    const hops = routeHops(route);
    const at = hops.indexOf(wallet.id);
    if (at < 0) return undefined;
    const behind = hops[at + 1];
    if (behind && behind !== pocket.defaultFundingId) return undefined;
    return at === 0
      ? { methodId: wallet.id, fundingMethodId: pocket.id }
      : at === 1
        ? { methodId: hops[0], viaMethodId: wallet.id, fundingMethodId: pocket.id }
        : undefined;
  };
  const movePays = <T extends Paid>(before: T, after: T): T => {
    let touched = false;
    const payments = after.payments?.map((x) => {
      if (x.date < from) return x;
      if (x.funding?.some((f) => f.methodId === wallet.id)) {
        touched = true;
        return { ...x, funding: x.funding.map((f) => (f.methodId === wallet.id ? { ...f, methodId: pocket.id } : f)) };
      }
      if (x.funding?.length || (!x.methodId && !x.viaMethodId && !x.fundingMethodId)) return x;
      const was = resolveChargeRoute(before, x.date, x);
      const want = next(was) ?? was;
      if (sameRoute(resolveChargeRoute(after, x.date, x), want)) return x;
      touched = true;
      return { ...x, methodId: undefined, viaMethodId: undefined, fundingMethodId: undefined, ...chargeOverride(paymentRouteAt(after, x.date), want) };
    });
    return touched ? { ...after, payments } : after;
  };
  const subscriptions = st.subscriptions.flatMap((s) => {
    const [routed = s] = rerouteSubs([s], new Set([s.id]), from, next);
    const moved = movePays(s, routed);
    const phases = moved.phases?.map((p) => movePays(s.phases?.find((x) => x.start === p.start) ?? p, p));
    const changed = moved !== s || phases?.some((p, i) => p !== moved.phases![i]);
    return changed ? [{ ...moved, ...(phases ? { phases } : {}) }] : [];
  });
  const emptied: PaymentMethod = { ...wallet, balance: undefined, balanceAsOf: undefined, balanceExpires: undefined };
  // 平时先用余额、不够再走的那张卡现在记在新余额上，钱包平时的来源就是这项余额
  if (!wallet.defaultFundingId || wallet.defaultFundingId === pocket.defaultFundingId) {
    emptied.defaultFundingId = pocket.id;
    delete emptied.balanceShortfallMode;
  }
  return { methods: [pocket, emptied], subscriptions };
}
