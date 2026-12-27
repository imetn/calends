import {
  activePhases,
  chargeShort,
  currentPhase,
  diffDays,
  effectiveStatus,
  monthlyTotal,
  monthlyTotalByBasis,
  nextCharge,
  priceAt,
  upcomingPriceChange,
  type Runway,
  type UpcomingPriceChange,
} from '../../../../shared/billing.ts';
import { bundleView } from '../../../../shared/bundle.ts';
import { chargeSteps } from '../../../../shared/charge-steps.ts';
import { cnDateAuto } from '../../../../shared/format.ts';
import { formatTotal, sumTotals, totalNote, type FxTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import {
  layerOf,
  methodLabel,
  parentWalletOf,
  paymentRouteAt,
  routeHops,
  routeStops,
  subPocketsOf,
  terminalFundingId,
  type PaymentRoute,
} from '../../../../shared/payment-chain.ts';
import { BALANCE_KINDS, type AppState, type PaymentMethod, type Subscription } from '../../../../shared/types.ts';
import { stackOrigin, stackPaths, type StackNode, type StackPath } from '../../../../shared/wallet-stack.ts';

/** 多少天内的缺口要提示 */
export const NEED_DAYS = 30;

/** 正在付的各段（同时有几段在付时都算）；代付是替别人付的，不计入 */
export function payingViews(s: Subscription, state: AppState, today: string): Subscription[] {
  if (s.proxy) return [];
  const v = bundleView(s, state.subscriptions);
  return [...new Map([currentPhase(v, today), ...activePhases(v, today)].map((p) => [p.start, p])).values()];
}

/** 账户连同它里面的各项余额 */
export const accountIds = (methods: readonly PaymentMethod[], m: PaymentMethod) => new Set([m.id, ...subPocketsOf(methods, m.id).map((p) => p.id)]);

/** 这条路径的钱由这个账户出：最终从它（或它里面的余额）扣，或者先扣它自己的余额、不够再往下 */
export const paysFrom = (route: PaymentRoute, ids: ReadonlySet<string>, runways: ReadonlyMap<string, Runway>) =>
  ids.has(terminalFundingId(route) ?? '') || routeHops(route).some((id) => ids.has(id) && runways.has(id));

/** 路径经过这个账户（或它里面的余额） */
export const touches = (route: PaymentRoute, ids: ReadonlySet<string>) => routeHops(route).some((id) => ids.has(id));

/** 卡面右下角的小字：设了余额的说还够扣几期，没设的显示卡号尾号 */
export function cardHint(m: PaymentMethod, r: Runway | undefined, day: string): string {
  if (r) {
    if (r.incomplete) return totalNote(r.partial.current.incomplete ? r.partial.current : r.partial.topUp12m);
    if (r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn) return t('wallet.card.noCharges');
    if (r.depletesOn && r.depletesToMethodId) {
      return r.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.flow.short', { date: cnDateAuto(r.depletesOn, day) });
    }
    if (!r.shortfall) return t('wallet.card.enough');
    return r.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.card.low');
  }
  if (m.last4) return `•••• ${m.last4}`;
  return BALANCE_KINDS.includes(m.kind) ? t('wallet.card.noBalance') : '';
}

/** 余额快不够了：最近一次扣不动的日子在提醒期内 */
export const shortSoon = (r: Runway | undefined, today: string) =>
  r?.shortfall && diffDays(today, r.shortfall.date) <= Math.max(NEED_DAYS, r.method.lowRunwayDays ?? 0) ? r.shortfall : undefined;

/** 一条正在付的订阅和它今天走的路径 */
export interface StackEntry {
  key: string;
  /** 账本里的订阅，点开详情用 */
  sub: Subscription;
  /** 正在付的那一段 */
  view: Subscription;
  route: PaymentRoute;
  path: StackPath;
  /** 折成账本货币的每月金额 */
  base: FxTotal;
  due?: string;
  /** 下一笔实际由谁付（账户或余额的 id，按扣款先后）：前面的余额够用时，最后那张卡用不到；没有下一笔时是路径上的出钱方 */
  payers: string[];
  /** 轮到这一笔时余额已经是负的 */
  short: boolean;
  /** 到期不续：服务到哪天为止 */
  ending?: string;
  change?: UpcomingPriceChange;
}
export interface StackLedger {
  paths: StackPath[];
  entries: Map<string, StackEntry>;
  total: FxTotal;
}

/** 钱包页和账户弹窗共用的一份：谁在付、走哪条路、每月多少 */
export function stackLedger(state: AppState, live: readonly Subscription[], today: string, runways: ReadonlyMap<string, Runway>): StackLedger {
  const rows = live.flatMap((sub) =>
    payingViews(sub, state, today).map((view) => ({
      key: `${sub.id} ${view.start}`,
      sub,
      view,
      route: paymentRouteAt(view, today),
      base: monthlyTotal(state, view, today),
    })),
  );
  const paths = stackPaths(
    state.methods,
    rows.map((r) => ({ key: r.key, route: r.route, value: r.base.incomplete && !r.base.known ? NaN : r.base.value })),
  );
  const byKey = new Map(paths.map((p) => [p.key, p]));
  const entries = new Map<string, StackEntry>();
  for (const r of rows) {
    const path = byKey.get(r.key);
    if (!path) continue;
    // 状态与订阅列表同一口径；同时有几段在付时只标在当前这一段上
    const whole = bundleView(r.sub, state.subscriptions);
    const current = currentPhase(whole, today).start === r.view.start;
    const due = nextCharge(r.view, today);
    const payers = chargeSteps(
      state.methods,
      routeStops(state.methods, r.route),
      runways,
      { subId: r.sub.id, due, price: due ? priceAt(r.view, due) : 0, currency: r.view.currency },
      today,
      state.fx,
    )
      .filter((x) => x.role === 'pays' || x.role === 'short')
      .map((x) => (x.stop.pocket ?? x.stop.method).id);
    entries.set(r.key, {
      ...r,
      path,
      due,
      payers: payers.length ? payers : [stackOrigin(path)],
      short: path.hops.some((h) => [h.pocket, h.id].some((id) => id && chargeShort(runways.get(id), r.sub.id, due))),
      ending: current && effectiveStatus(whole, today) === 'ending' ? (whole.end ?? '') : undefined,
      change: current ? upcomingPriceChange(whole, today) : undefined,
    });
  }
  return { paths, entries, total: sumTotals([...entries.values()].map((e) => e.base)) };
}

/** 每月多少；一分钱没有时不写 */
export const perMonth = (total: FxTotal, base: string) =>
  total.incomplete || total.value > 0 ? `${formatTotal(total, base, { direction: -1, compact: true })}/${t('report.per.month')}` : '';

/** 插在后面的来源，卡头那行小字：从哪项余额出钱、只是经过，还是不够时才用 */
export function sourceNote(n: StackNode, ledger: StackLedger, methods: readonly PaymentMethod[]): string {
  if (n.rel) return t(n.rel === 'usual' ? 'wallet.flow.idle' : 'wallet.stack.whenShort');
  const byId = (id: string) => methods.find((m) => m.id === id);
  const used = [...new Set(n.keys.flatMap((k) => ledger.entries.get(k)!.payers))].filter((id) => id === n.id || byId(id)?.parentId === n.id);
  if (used.length) return used.flatMap((id) => (id === n.id ? [] : [byId(id)!.name])).join(' / ') || t('wallet.stack.pays');
  // 排在路径尽头、但前面的余额还够付下一笔
  const last = n.keys.some((k) => ledger.entries.get(k)!.path.hops[0].id === n.id);
  return t(last ? 'wallet.stack.whenShort' : 'wallet.stack.passes');
}

/** 收在下面的账户，卡头那行小字 */
export const slotNote = (n: StackNode) =>
  n.rel ? t(n.rel === 'usual' ? 'wallet.flow.idle' : 'wallet.stack.whenShort') : t('wallet.card.subs', { count: n.keys.length });

/** 这几条的下一笔不是同一处付时，写明每条由谁付；都从同一处付就不写 */
export function payerFinder(state: AppState, ledger: StackLedger, keys: readonly string[], selected: string) {
  const mixed = new Set(keys.map((k) => ledger.entries.get(k)!.payers.join(' '))).size > 1;
  return (e: StackEntry): { m: PaymentMethod; name: string } | undefined => {
    const list = mixed ? e.payers.flatMap((id) => state.methods.find((m) => m.id === id) ?? []) : [];
    if (!list.length) return undefined;
    const nameOf = (m: PaymentMethod) => (m.parentId && m.parentId !== selected ? methodLabel(state.methods, m) : m.name);
    return { m: parentWalletOf(state.methods, list[0]) ?? list[0], name: list.map(nameOf).join(' + ') };
  };
}

export const monthlyOf = (state: AppState, ledger: StackLedger, keys: readonly string[], today: string, ccy: string): FxTotal =>
  sumTotals(keys.map((k) => monthlyTotal(state, ledger.entries.get(k)!.view, today, undefined, false, ccy)));

/** 卡面上的数：余额、每月从这里出去（或只是经过）多少、几个订阅 */
export interface AccountFace {
  /** 每月从这里出去或经过这里的钱，按账户自己的币种 */
  monthly: FxTotal;
  count: number;
  /** 钱全是从它自己出的；否则只是经手 */
  pays: boolean;
}
export function accountFace(
  state: AppState,
  ledger: StackLedger,
  live: readonly Subscription[],
  today: string,
  m: PaymentMethod,
  runways: ReadonlyMap<string, Runway>,
): AccountFace {
  const ids = accountIds(state.methods, m);
  const used = [...ledger.entries.values()].filter((e) => touches(e.route, ids));
  // 资金账户只数真从它出的钱，一期由几张卡合付时按各自的份额；钱包和商城数流过的全部
  if (layerOf(m) === 'fund')
    return {
      monthly: sumTotals(live.filter((s) => !s.proxy).map((s) => monthlyTotalByBasis(state, s, today, m.id, 'funding', false, m.currency))),
      count: new Set(used.filter((e) => paysFrom(e.route, ids, runways)).map((e) => e.sub.id)).size,
      pays: true,
    };
  return {
    monthly: sumTotals(used.map((e) => monthlyTotal(state, e.view, today, undefined, false, m.currency))),
    count: new Set(used.map((e) => e.sub.id)).size,
    pays: used.every((e) => ids.has(stackOrigin(e.path))),
  };
}
