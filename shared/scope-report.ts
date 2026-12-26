import { amountTotal, chargeTotal, convertedTotal, dueTotal, emptyTotal, scaleTotal, sumTotals, totalRatio, type FxTotal } from './fx-total.ts';
import { contributionTotal, mrrTotal } from './metrics.ts';
import { memberCashFlows, memberFlowValue } from './carpool.ts';
import {
  activePhases,
  addDays,
  addMonths,
  chargesBetween,
  collectCurrencyOf,
  currentPhase,
  memberDues,
  monthlyTotal,
  myShareFactor,
  phaseSubs,
  totals,
  type Charge,
  chargeEffectiveSources,
  chargeSources,
} from './billing.ts';
import { diffDays, effectiveStatus, isManual, isStopped, lastCharge, latestDay, servedTime, undatedStop } from './billing.ts';
import { chargeValue, toBaseOrNaN } from './fx.ts';
import {
  stopHistory,
  cashVsAccrual,
  contributionOn,
  events,
  monthEnd,
  movement,
  mrrChangeSinceLastMonth,
  mrrOn,
  stopLosses,
  type CashAccrual,
  type LedgerEvent,
  type Movement,
  type StopLoss,
} from './metrics.ts';
import { bundleView, resolveState } from './bundle.ts';
import { paymentRouteAt } from './payment-chain.ts';
import type { AppState, Subscription } from './types.ts';
import { transferRows } from './transfers.ts';
import { resaleRows, resalesOf } from './perks.ts';

export interface Comparison {
  amount: number;
  /** Undefined when the comparison period has zero or negative net cash. */
  percent?: number;
}

export interface ChargeRow {
  sub: Subscription;
  date: string;
  /** 分开记时账单日已到还没缴的部分：待扣款，不算已扣款（之后的账单与普通预测一样按日期算待扣款） */
  owed?: boolean;
  /** 分开记时已预缴的未来账单：算已扣款 */
  prepaid?: boolean;
  /** Base currency, my share; refunds are negative. */
  amount: number;
  original: Charge;
  partial?: FxTotal;
}

export interface CompositionRow {
  key: string;
  amount: number;
  share: number;
  other?: true;
  partial?: FxTotal;
}

export type MovementRow = Movement['items'][number] & {
  from: number;
  to: number;
  /** One event date, or the span of events contributing to this net change. */
  since: string;
  until: string;
};

export type ReportEvent = Pick<LedgerEvent, 'date' | 'sub' | 'delta' | 'partial'> & { kind: LedgerEvent['kind'] | 'trial' | 'cancel' };

export type Block = (
  | {
      type: 'headline';
      mode: 'scope';
      mrr: number;
      annual: number;
      activeCount: number;
      paid: number;
      /** 1/1–12/31: paid through today plus the remaining forecast, same charge basis as paid. */
      year: number;
      loss: number;
      change: Comparison;
    }
  | { type: 'headline'; mode: 'total'; total: number; count: number; average: number; yearPaid: number; since: string }
  | { type: 'headline'; mode: 'month'; month: string; total: number; paid: number; pending: number; count: number; previous: Comparison; yearly?: Comparison }
  | { type: 'trend'; mode: 'scope'; rows: CashAccrual[] }
  | { type: 'trend'; mode: 'month'; month: string; movement: Omit<Movement, 'items'> & { items: MovementRow[] } }
  | { type: 'composition'; categories: CompositionRow[]; methods: CompositionRow[] }
  | { type: 'top'; mode: 'scope' | 'total'; rows: Array<{ sub: Subscription; amount: number; partial?: FxTotal }> }
  | { type: 'top'; mode: 'month'; rows: ChargeRow[] }
  | { type: 'upcoming'; rows: ChargeRow[]; total: number }
  | { type: 'events'; rows: ReportEvent[] }
  | { type: 'losses'; rows: StopLoss[]; refunds: ChargeRow[]; loss: number; refunded: number; incomplete: boolean }
  | {
      type: 'sharing';
      rows: Array<{ sub: Subscription; received: number; owed: number; partial?: { received: FxTotal; owed: FxTotal } }>;
      received: number;
      owed: number;
    }
) & { partial?: Record<string, FxTotal> };

export interface ScopeLifecycle {
  spent: FxTotal;
  averageDays: number;
  activeCount: number;
  stoppedCount: number;
  /** Monthly cost of the stopped subscriptions on their last billed day; shown when nothing in the selection is still billing. */
  stoppedMonthly: FxTotal;
  terminatedCount: number;
  loss: FxTotal;
  terminationLoss: FxTotal;
  stops: StopLoss[];
  timeline: Subscription[];
  omitted: number;
  /** Net cash at my share, refunds included, apportioned to the historical charge phase/method. */
  spending: Array<{ sub: Subscription; methodId?: string; region: string; category: string; total: FxTotal }>;
}

export interface ScopeReport {
  blocks: Block[];
  /** Selection-only facts; calendar reports retain their existing block contract. */
  lifecycle?: ScopeLifecycle;
}

export interface CashSpan {
  total: number;
  paid: number;
  pending: number;
  partial: { total: FxTotal; paid: FxTotal; pending: FxTotal };
}

export interface MonthCash extends CashSpan {
  month: string;
}

const sum = (rows: Array<{ amount: number }>) => rows.reduce((a, r) => a + r.amount, 0);
const compare = (amount: number, previous: number): Comparison => ({
  amount: amount - previous,
  percent: previous > 0 ? (amount - previous) / previous : undefined,
});
const byAmount = (a: { sub: Subscription; amount: number }, b: { sub: Subscription; amount: number }) =>
  b.amount - a.amount || a.sub.id.localeCompare(b.sub.id);

function rowTotal(rows: Array<{ amount: number; partial?: FxTotal }>): FxTotal {
  return sumTotals(rows.map((r) => r.partial ?? amountTotal(r.amount, '', r.amount)));
}
function cashMonth(rows: Array<{ date: string; amount: number; partial?: FxTotal }>, month: string, today: string): MonthCash {
  return { month, ...cashSpan(rows, today) };
}
function cashSpan(rows: Array<{ date: string; amount: number; partial?: FxTotal; owed?: boolean; prepaid?: boolean }>, today: string): CashSpan {
  // 已扣款：今天及以前的，加上分开记时已预缴的未来账单；待扣款：没缴的（含逾期）与今天之后的预测
  const done = (r: { date: string; owed?: boolean; prepaid?: boolean }) => !r.owed && (r.date <= today || !!r.prepaid);
  const paid = rows.filter(done);
  const pending = rows.filter((r) => !done(r));
  return {
    total: sum(rows),
    paid: sum(paid),
    pending: sum(pending),
    partial: { total: rowTotal(rows), paid: rowTotal(paid), pending: rowTotal(pending) },
  };
}

type CashRow = { sub: Subscription; date: string; amount: number; partial?: FxTotal; owed?: boolean; prepaid?: boolean };
/** 净现金：扣款（我的份额、含退款）加转让收付与转卖收入；today 之后按当前计划预计。 */
function cashRows(state: AppState, from: string, to: string, today: string, list = charges(state, from, to, today, true)): CashRow[] {
  return [
    ...list,
    ...transferRows(state, from, to, today).map((r) => ({
      ...r,
      partial: amountTotal(r.transfer.amount * (r.transfer.kind === 'buy' ? 1 : -1), r.transfer.currency, r.amount),
    })),
    ...resaleRows(state, from, to, today),
  ];
}

/**
 * 扣款按账单归属：账单与缴费分开记时跨年合并缴的钱归各期账单所在年月，已缴的部分算已扣款；
 * 没缴的部分（含逾期）默认不算（花出去的钱），withOwed 时作待扣款（owed）留在其账单月。普通订阅不受影响。
 */
function charges(state: AppState, from: string, to: string, today: string, withOwed = false): ChargeRow[] {
  return state.subscriptions
    .flatMap((sub) =>
      chargesBetween(sub, from, to, today)
        .filter((c) => c.kind !== 'failed' && (withOwed || !c.unpaid || c.date > today))
        .map((c) => ({
          ...(c.unpaid && c.date <= today ? { owed: true } : {}),
          ...(c.paidOn && c.date > today ? { prepaid: true } : {}),
          sub,
          date: c.date,
          amount: chargeValue(state, c) * myShareFactor(c.sub, c.date),
          original: c,
          partial: scaleTotal(chargeTotal(state, c), myShareFactor(c.sub, c.date)),
        })),
    )
    .sort((a, b) => a.date.localeCompare(b.date) || a.sub.id.localeCompare(b.sub.id));
}

/** Ranked composition: at most six rows, with the tail sharing one explicit Other row. */
export function compactComposition(rows: readonly CompositionRow[]): CompositionRow[] {
  if (rows.length <= 6) return [...rows];
  const rest = rows.slice(5);
  return [
    ...rows.slice(0, 5),
    {
      key: '',
      other: true,
      amount: sum(rest),
      share: rest.reduce((a, r) => a + r.share, 0),
      ...(rest.some((r) => r.partial) ? { partial: rowTotal(rest) } : {}),
    },
  ];
}

function composition(rows: Array<{ key: string; amount: number; partial?: FxTotal }>): CompositionRow[] {
  const groups = new Map<string, typeof rows>();
  for (const r of rows) groups.set(r.key, [...(groups.get(r.key) ?? []), r]);
  const total = rowTotal(rows);
  return compactComposition(
    [...groups]
      .map(([key, list]) => {
        const partial = rowTotal(list);
        return { key, amount: partial.value, share: totalRatio(partial, total), partial };
      })
      .filter((r) => r.amount > 0 || r.partial.incomplete)
      .sort((a, b) => b.amount - a.amount || a.key.localeCompare(b.key)),
  );
}

function addComposition(blocks: Block[], cat: CompositionRow[], pay: CompositionRow[], scope: boolean) {
  const categories = scope && cat.length === 1 ? [] : cat;
  const methods = pay.length > 1 ? pay : [];
  if (categories.length || methods.length) blocks.push({ type: 'composition', categories, methods });
}

function details(
  state: AppState,
  today: string,
  from: string,
  to: string,
  lossRange: { from: string; to: string } | undefined,
  sharingFrom: string,
  sharingTo: string,
): Block[] {
  const blocks: Block[] = [];
  const roots = new Map(state.subscriptions.map((s) => [s.id, s]));
  // events() emits end-of-service on the following day and only after it has passed.
  const rows: ReportEvent[] = events(state, addDays(to, 1))
    .filter((e) => e.date >= from && e.date <= to && e.kind !== 'buy' && e.kind !== 'pause')
    .map((e) => ({ date: e.date, delta: e.delta, partial: e.partial, kind: e.kind === 'end' && e.sub.stop ? 'cancel' : e.kind, sub: roots.get(e.sub.id)! }));
  for (const sub of state.subscriptions) {
    if (
      sub.trialEnd &&
      sub.trialEnd >= from &&
      sub.trialEnd <= to &&
      !undatedStop(sub) &&
      (!sub.end || sub.end >= sub.trialEnd) &&
      (!sub.stop || sub.stop.date >= sub.trialEnd)
    )
      rows.push({ sub, date: sub.trialEnd, kind: 'trial', delta: 0 });
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.sub.id.localeCompare(b.sub.id) || a.kind.localeCompare(b.kind));
  if (rows.length) blocks.push({ type: 'events', rows });

  const losses = stopLosses(state, today, lossRange);
  // Fully refunded stops are deliberately absent from stopLosses(); use cash records for refunds.
  const refunds = charges(state, lossRange?.from ?? '0001-01-01', lossRange?.to && lossRange.to < today ? lossRange.to : today, today).filter(
    (r) => r.original.kind === 'refund' && (r.original.amount < 0 || (r.original.settled?.amount ?? 0) < 0),
  );
  if (losses.items.length || refunds.length)
    blocks.push({
      type: 'losses',
      rows: losses.items,
      refunds,
      loss: losses.total,
      refunded: -sum(refunds),
      incomplete: losses.incomplete,
      partial: { loss: losses.partial, refunded: scaleTotal(rowTotal(refunds), -1) },
    });

  const sharing = state.subscriptions
    .filter((s) => s.share?.role === 'owner')
    .map((sub) => {
      const received = sub
        .share!.members.flatMap(memberCashFlows)
        .filter((p) => p.date >= sharingFrom && p.date <= sharingTo && p.date <= today)
        .reduce((a, p) => a + memberFlowValue(state, p), 0);
      // Only still-unpaid periods originating in this window, not older arrears.
      const before = new Map(memberDues(sub, addDays(sharingFrom, -1), collectCurrencyOf(state.settings), state).map((d) => [d.member.id, d]));
      const owed = memberDues(sub, sharingTo, collectCurrencyOf(state.settings), state).reduce(
        (a, d) =>
          a +
          (Number.isFinite(d.owed) && Number.isFinite(before.get(d.member.id)?.owed ?? 0)
            ? toBaseOrNaN(state, Math.max(0, d.owed - (before.get(d.member.id)?.owed ?? 0)), d.currency, sharingTo > today ? undefined : sharingTo)
            : NaN),
        0,
      );
      const partial = {
        received: sumTotals(
          sub
            .share!.members.flatMap(memberCashFlows)
            .filter((p) => p.date >= sharingFrom && p.date <= sharingTo && p.date <= today)
            .map((p) => convertedTotal(state, p.amount, p.currency, p.date)),
        ),
        owed: sumTotals(
          memberDues(sub, sharingTo, collectCurrencyOf(state.settings), state).map((d) => {
            const prior = before.get(d.member.id);
            const date = sharingTo > today ? undefined : sharingTo;
            if (Number.isFinite(d.owed) && (!prior || Number.isFinite(prior.owed)))
              return convertedTotal(state, Math.max(0, d.owed - (prior?.owed ?? 0)), d.currency, date);
            const change = sumTotals([
              dueTotal(state, d, undefined, state.settings.baseCurrency, date),
              scaleTotal(prior ? dueTotal(state, prior, undefined, state.settings.baseCurrency, date) : emptyTotal(), -1),
            ]);
            return {
              ...change,
              value: Math.max(0, change.value),
              unconverted: Object.fromEntries(Object.entries(change.unconverted).map(([ccy, value]) => [ccy, Math.max(0, value)])),
            };
          }),
        ),
      };
      return { sub, received, owed, partial };
    })
    .filter((r) => r.received !== 0 || r.owed > 0 || !Number.isFinite(r.owed));
  if (sharing.length)
    blocks.push({
      type: 'sharing',
      rows: sharing,
      received: sharing.reduce((a, r) => a + r.received, 0),
      owed: sharing.reduce((a, r) => a + r.owed, 0),
      partial: { received: sumTotals(sharing.map((r) => r.partial.received)), owed: sumTotals(sharing.map((r) => r.partial.owed)) },
    });
  return blocks;
}

function selectionCash(state: AppState, today: string): CashAccrual[] {
  return cashVsAccrual(state, today, 11, 0).map((row) => {
    if (row.month !== today.slice(0, 7)) return row;
    const paid: CashRow[] = [...charges(state, `${row.month}-01`, today, today), ...resaleRows(state, `${row.month}-01`, today, today)];
    return { ...row, cash: sum(paid), partial: { ...row.partial, cash: rowTotal(paid) } };
  });
}

function earliestLedgerDay(subs: readonly Subscription[], today: string): string {
  return subs.reduce((m, s) => {
    let best = s.start < m ? s.start : m;
    const firstResale = resalesOf(s)[0]?.date;
    if (firstResale && firstResale < best) best = firstResale;
    return best;
  }, today);
}

/** Selection lifecycle, while retaining legacy block fields for external clients. */
export function scopeReport(state: AppState, subs: readonly Subscription[], today: string): ScopeReport {
  // 关联订阅必须在完整账本上先解析，再按筛选子集聚合，避免父订阅不在子集里导致状态回退
  const full = resolveState(state);
  const byId = new Map(full.subscriptions.map((s) => [s.id, s]));
  const resolvedSubs = subs.filter((s) => !s.proxy).map((s) => byId.get(s.id) ?? bundleView(s, full.subscriptions));
  const scoped = { ...full, subscriptions: resolvedSubs };
  const first = earliestLedgerDay(scoped.subscriptions, today);
  const rows = charges(scoped, first, today, today);
  const resales = resaleRows(scoped, first, today, today);
  const allRows: CashRow[] = [...rows, ...resales];
  const stops = stopHistory(scoped, today);
  const spentBySub = scoped.subscriptions.map((sub) => ({ sub, total: rowTotal(allRows.filter((r) => r.sub.id === sub.id)) }));
  spentBySub.sort((a, b) => b.total.value - a.total.value || a.sub.id.localeCompare(b.sub.id));
  const stopped = scoped.subscriptions.filter((s) => isStopped(effectiveStatus(s, today)));
  const stoppedCount = stopped.length;
  const stoppedMonthly = sumTotals(
    stopped.map((s) => {
      const last = phaseSubs(s)
        .filter((p) => p.start <= today)
        .at(-1);
      const availEnd = last?.bundleAvail && !last.bundleAvail.spans.some((sp) => !sp.to) ? last.bundleAvail.spans.at(-1)?.to : undefined;
      const ownEnd = last?.stop ? addDays(last.stop.date, -1) : last?.end;
      const until = [ownEnd, availEnd].filter((d): d is string => !!d).sort()[0] ?? today;
      return contributionTotal(scoped, s, until < today ? until : today);
    }),
  );
  const lifecycle: ScopeLifecycle = {
    spent: rowTotal(allRows),
    averageDays: scoped.subscriptions.length
      ? scoped.subscriptions.reduce((n, s) => {
          const last = phaseSubs(s)
            .filter((p) => p.start <= today)
            .at(-1);
          if (last?.bundleAvail || (last && !last.end && !last.stop && isManual(last))) return n + servedTime(s, today).days;
          const end = last?.stop?.date ?? last?.end ?? today;
          return n + Math.max(0, diffDays(s.start, end < today ? end : today));
        }, 0) / scoped.subscriptions.length
      : 0,
    activeCount: totals(scoped, today).activeCount,
    stoppedCount,
    stoppedMonthly,
    terminatedCount: stops.filter((s) => s.kind === 'terminate').length,
    loss: stopLosses(scoped, today).partial,
    terminationLoss: sumTotals(stops.filter((s) => s.kind === 'terminate').map((s) => amountTotal(s.loss, s.currency, s.lossBase))),
    stops,
    timeline: spentBySub
      .slice(0, 12)
      .map((s) => s.sub)
      .sort((a, b) => b.start.localeCompare(a.start) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    omitted: Math.max(0, scoped.subscriptions.length - 12),
    spending: rows.flatMap((r) =>
      chargeSources(r.original).map((source) => ({
        sub: r.sub,
        methodId: source.methodId,
        region: r.original.sub.region ?? '',
        category: r.original.sub.category,
        total: scaleTotal(r.partial!, source.share),
      })),
    ),
  };
  return { ...legacyScopeReport(full, resolvedSubs, today), lifecycle };
}

function legacyScopeReport(state: AppState, subs: readonly Subscription[], today: string): ScopeReport {
  const scoped = { ...state, subscriptions: subs.filter((s) => !s.proxy) };
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const yearEnd = `${today.slice(0, 4)}-12-31`;
  const mrr = mrrOn(scoped, today);
  // 没有任何持续计费（全是买断，或都已停止）时，月成本恒为 0，改看累计花了多少
  if (mrr === 0 && scoped.subscriptions.length) return totalReport(scoped, today, yearStart);
  const blocks: Block[] = [
    {
      type: 'headline',
      mode: 'scope',
      mrr,
      partial: {
        mrr: mrrTotal(scoped, today),
        annual: scaleTotal(mrrTotal(scoped, today), 12),
        paid: rowTotal(charges(scoped, yearStart, today, today)),
        year: rowTotal(charges(scoped, yearStart, yearEnd, today)),
        loss: stopLosses(scoped, today, { from: yearStart, to: today }).partial,
      },
      annual: mrr * 12,
      activeCount: totals(scoped, today).activeCount,
      paid: sum(charges(scoped, yearStart, today, today)),
      year: sum(charges(scoped, yearStart, yearEnd, today)),
      loss: stopLosses(scoped, today, { from: yearStart, to: today }).total,
      change: { amount: mrrChangeSinceLastMonth(scoped, today) },
    },
  ];
  const cash = selectionCash(scoped, today);
  if (cash.some((r) => r.cash !== 0)) blocks.push({ type: 'trend', mode: 'scope', rows: cash });
  const live = scoped.subscriptions
    .map((sub) => ({ sub, amount: contributionOn(scoped, sub, today), partial: contributionTotal(scoped, sub, today) }))
    .filter((r) => r.amount > 0 || r.partial.incomplete);
  addComposition(
    blocks,
    composition(live.map((r) => ({ key: r.sub.category, amount: r.amount, partial: r.partial }))),
    composition(
      scoped.subscriptions.flatMap((s) =>
        phaseSubs(s).map((p) => ({
          key: paymentRouteAt(p, today).methodId ?? '',
          amount: contributionOn(scoped, p, today),
          partial: contributionTotal(scoped, p, today),
        })),
      ),
    ),
    true,
  );
  if (live.length) blocks.push({ type: 'top', mode: 'scope', rows: live.sort(byAmount).slice(0, 5) });
  // 即将扣款只列账单：记在未来的退款、补差都不是要扣的钱
  const upcoming = charges(scoped, addDays(today, 1), addDays(today, 30), today).filter((r) => !r.original.kind && (r.amount > 0 || !!r.partial?.incomplete));
  if (upcoming.length) blocks.push({ type: 'upcoming', rows: upcoming, total: sum(upcoming), partial: { total: rowTotal(upcoming) } });
  blocks.push(
    ...details(
      scoped,
      today,
      scoped.subscriptions.reduce((m, s) => (s.start < m ? s.start : m), today),
      today,
      undefined,
      yearStart,
      today,
    ),
  );
  return { blocks };
}

/** 累计视角：从第一笔到今天按我的份额、扣除退款与转卖收入的实际支出（不含二手转让以保持既有选区契约）。 */
function totalReport(scoped: AppState, today: string, yearStart: string): ScopeReport {
  const first = earliestLedgerDay(scoped.subscriptions, today);
  const rows = charges(scoped, first, today, today);
  const resales = resaleRows(scoped, first, today, today);
  const allRows: CashRow[] = [...rows, ...resales].sort((a, b) => a.date.localeCompare(b.date) || a.sub.id.localeCompare(b.sub.id));
  const total = sum(allRows);
  const bySub = new Map<string, { sub: Subscription; amount: number; partial: FxTotal }>();
  for (const r of allRows) {
    const e = bySub.get(r.sub.id) ?? { sub: r.sub, amount: 0, partial: emptyTotal() };
    e.amount += r.amount;
    e.partial = sumTotals([e.partial, r.partial!]);
    bySub.set(r.sub.id, e);
  }
  const spent = [...bySub.values()].filter((r) => r.amount > 0 || r.partial.incomplete);
  const blocks: Block[] = [
    {
      type: 'headline',
      mode: 'total',
      partial: {
        total: rowTotal(allRows),
        average: scaleTotal(rowTotal(allRows), 1 / Math.max(1, scoped.subscriptions.length)),
        yearPaid: rowTotal(allRows.filter((r) => r.date >= yearStart)),
      },
      total,
      count: scoped.subscriptions.length,
      average: scoped.subscriptions.length ? total / scoped.subscriptions.length : 0,
      yearPaid: sum(allRows.filter((r) => r.date >= yearStart)),
      since: allRows[0]?.date ?? first,
    },
  ];
  const cash = selectionCash(scoped, today);
  if (cash.some((r) => r.cash !== 0)) blocks.push({ type: 'trend', mode: 'scope', rows: cash });
  const methodRows = resales.length
    ? spendPieces(allRows).map((p) => ({ key: p.methodId, amount: p.amount, partial: p.partial }))
    : rows.flatMap((r) =>
        chargeSources(r.original).map((x) => ({ key: x.methodId ?? '', amount: r.amount * x.share, partial: scaleTotal(r.partial!, x.share) })),
      );
  addComposition(blocks, composition(spent.map((r) => ({ key: r.sub.category, amount: r.amount, partial: r.partial }))), composition(methodRows), true);
  if (spent.length > 1) blocks.push({ type: 'top', mode: 'total', rows: spent.sort(byAmount).slice(0, 10) });
  blocks.push(
    ...details(
      scoped,
      today,
      scoped.subscriptions.reduce((m, s) => (s.start < m ? s.start : m), today),
      today,
      undefined,
      yearStart,
      today,
    ),
  );
  return { blocks };
}

/** Monthly cash uses the same net, my-share cash basis as cashVsAccrual, including refunds. */
export function monthReport(state: AppState, month: string, today: string): ScopeReport & { months: MonthCash[]; next: MonthCash } {
  const full = resolveState(state);
  const scoped = { ...full, subscriptions: full.subscriptions.filter((s) => !s.proxy) };
  const from = `${month}-01`;
  const to = monthEnd(month);
  const rows = charges(scoped, from, to, today, true);
  // 转让收付只进现金合计与月度走势，不进笔数、构成、排行和即将扣款
  const cashOf = (m: string, list = charges(scoped, `${m}-01`, monthEnd(m), today, true)) => cashRows(scoped, `${m}-01`, monthEnd(m), today, list);
  const cash = cashOf(month, rows);
  const previousMonth = addMonths(from, -1).slice(0, 7);
  const previous = cashOf(previousMonth);
  const lastYear = addMonths(from, -12).slice(0, 7);
  const yearlyCharges = charges(scoped, `${lastYear}-01`, monthEnd(lastYear), today, true);
  const yearly = cashOf(lastYear, yearlyCharges);
  // 没缴的账单只进头部的待扣款，不算扣款笔数，也不进构成与排行
  const debits = rows.filter((r) => !r.owed && r.original.kind !== 'refund' && (r.amount > 0 || !!r.partial?.incomplete));
  const blocks: Block[] = [
    {
      type: 'headline',
      mode: 'month',
      ...cashMonth(cash, month, today),
      count: rows.filter((r) => !r.owed && r.original.kind !== 'refund').length,
      previous: rowTotal(cash).incomplete || rowTotal(previous).incomplete ? { amount: NaN, percent: NaN } : compare(sum(cash), sum(previous)),
      yearly: yearlyCharges.some((r) => r.original.kind !== 'refund')
        ? rowTotal(cash).incomplete || rowTotal(yearly).incomplete
          ? { amount: NaN, percent: NaN }
          : compare(sum(cash), sum(yearly))
        : undefined,
    },
  ];
  if (from <= today) {
    const end = to < today ? to : today;
    const start = addDays(from, -1);
    const endFx = end === today ? undefined : end;
    const mv = movement(scoped, start, end, endFx);
    if (mv.items.length || Math.abs(mv.fx) >= 0.005) {
      const changes = events(scoped, end).filter((e) => e.date >= from && e.kind !== 'buy');
      const items = mv.items.map((r): MovementRow => {
        const dates = changes
          .filter((e) => e.sub.id === r.sub.id)
          .map((e) => e.date)
          .sort();
        return {
          ...r,
          from: contributionOn(scoped, r.sub, start, endFx),
          to: contributionOn(scoped, r.sub, end, endFx),
          since: dates[0] ?? from,
          until: dates.at(-1) ?? end,
        };
      });
      blocks.push({ type: 'trend', mode: 'month', month, movement: { ...mv, items } });
    }
  }
  addComposition(
    blocks,
    composition(debits.map((r) => ({ key: r.sub.category, amount: r.amount, partial: r.partial }))),
    composition(
      debits.flatMap((r) =>
        chargeSources(r.original).map((x) => ({ key: x.methodId ?? '', amount: r.amount * x.share, partial: scaleTotal(r.partial!, x.share) })),
      ),
    ),
    false,
  );
  if (debits.length) blocks.push({ type: 'top', mode: 'month', rows: [...debits].sort(byAmount).slice(0, 5) });
  const upcoming = debits.filter((r) => r.date > today);
  if (to >= today && upcoming.length) blocks.push({ type: 'upcoming', rows: upcoming, total: sum(upcoming), partial: { total: rowTotal(upcoming) } });
  blocks.push(...details(scoped, today, from, to, { from, to }, from, to < today ? to : from > today ? to : today));
  const months = Array.from({ length: 6 }, (_, i) => {
    const m = addMonths(from, i - 5).slice(0, 7);
    return cashMonth(m === month ? cash : cashOf(m), m, today);
  });
  const nextMonth = addMonths(from, 1).slice(0, 7);
  return { blocks, months, next: cashMonth(cashOf(nextMonth), nextMonth, today) };
}

export interface YearDriver {
  sub: Subscription;
  /** added: started after last year's comparison date; stopped: no cash this year and no longer billing. */
  kind: 'added' | 'stopped' | 'up' | 'down';
  current: number;
  previous: number;
  delta: number;
}

export interface YearOutlook {
  year: string;
  /** Jan 1 – Dec 31: paid through today, the rest forecast from current plans. */
  current: CashSpan;
  /** `current` split into January – December on the same basis; the months add up to it. */
  months: MonthCash[];
  /** Same period: Jan 1 – today against Jan 1 – the same day last year (Feb 29 maps to Feb 28). */
  samePeriod: {
    through: string;
    previousThrough: string;
    amount: number;
    previous: number;
    /** Undefined when last year's period has no cash, like the calendar's same-month comparison. */
    change?: Comparison;
    partial: { amount: FxTotal; previous: FxTotal };
  };
  /** Per-subscription cash differences behind the same-period change, largest first; empty without a comparison. */
  drivers: YearDriver[];
  /** `change` compares with the same month last year; undefined when that month has no cash. */
  nextMonth: CashSpan & { month: string; change?: Comparison };
  /** `change` compares with this year's paid plus forecast total. */
  nextYear: CashSpan & { year: string; change?: Comparison };
}

/**
 * 年度走势：第 i 点是截至第 i 月月末的累计。今年另给今天这一点（`at` 为小数下标，按当月天数折算），
 * 之前已发生、之后为预计；明年 `at` 为 -1，全是预计；往年不给，全已发生。
 */
export function cumulativeTrend(months: MonthCash[], today: string): { values: number[]; now?: { at: number; value: number } } {
  const fin = (v: number) => (Number.isFinite(v) ? v : 0);
  const values = months.reduce<number[]>((acc, m) => [...acc, (acc[acc.length - 1] ?? 0) + fin(m.total)], []);
  const k = months.findIndex((m) => m.month === today.slice(0, 7));
  if (k < 0) return months[0] && months[0].month > today ? { values, now: { at: -1, value: 0 } } : { values };
  const day = Number(today.slice(8, 10));
  const days = Number(monthEnd(today.slice(0, 7)).slice(8, 10));
  // 一月里今天落在首点之前，贴在首点上
  return { values, now: { at: Math.max(0, k - 1 + day / days), value: (values[k - 1] ?? 0) + fin(months[k].paid) } };
}

/**
 * Year-level net cash on the monthReport basis: my share, refunds and transfer cash, proxies excluded.
 * `year` defaults to today's year; for another year the same period is the whole year against the whole year before.
 */
export function yearOutlook(state: AppState, today: string, year = Number(today.slice(0, 4))): YearOutlook {
  const full = resolveState(state);
  const scoped = { ...full, subscriptions: full.subscriptions.filter((s) => !s.proxy) };
  const y = year;
  const through = y === Number(today.slice(0, 4)) ? today : `${y}-12-31`;
  const lastFrom = `${y - 1}-01-01`;
  const md = through.slice(5) === '02-29' ? '02-28' : through.slice(5);
  const lastThrough = `${y - 1}-${md}`;
  const ytd = cashRows(scoped, `${y}-01-01`, through, today);
  const last = cashRows(scoped, lastFrom, lastThrough, today);
  const amount = rowTotal(ytd);
  const previous = rowTotal(last);
  const bySub = new Map<string, { sub: Subscription; current: number; previous: number }>();
  for (const [list, key] of [
    [ytd, 'current'],
    [last, 'previous'],
  ] as const) {
    for (const r of list) {
      const e = bySub.get(r.sub.id) ?? { sub: r.sub, current: 0, previous: 0 };
      e[key] += r.amount;
      bySub.set(r.sub.id, e);
    }
  }
  const drivers = [...bySub.values()]
    .map((e): YearDriver => {
      const delta = e.current - e.previous;
      const kind =
        Math.abs(e.previous) < 0.005 && e.sub.start > lastThrough
          ? 'added'
          : Math.abs(e.current) < 0.005 && isStopped(effectiveStatus(e.sub, today))
            ? 'stopped'
            : delta > 0
              ? 'up'
              : 'down';
      return { ...e, kind, delta };
    })
    .filter((d) => Number.isFinite(d.delta) && Math.abs(d.delta) >= 0.005)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.sub.id.localeCompare(b.sub.id));
  const nextMonth = addMonths(today.slice(0, 8) + '01', 1).slice(0, 7);
  const monthAgo = `${Number(nextMonth.slice(0, 4)) - 1}${nextMonth.slice(4)}`;
  const versus = (rows: CashRow[], before: CashRow[]): Comparison | undefined =>
    !before.length ? undefined : rowTotal(rows).incomplete || rowTotal(before).incomplete ? { amount: NaN, percent: NaN } : compare(sum(rows), sum(before));
  // 年度各数同一口径：没缴的账单（含逾期）留在其账单月，算该年待扣款（cashRows 默认带上）
  const owedRows = (from: string, to: string) => cashRows(scoped, from, to, today);
  const yearRows = owedRows(`${y}-01-01`, `${y}-12-31`);
  const nextMonthRows = owedRows(`${nextMonth}-01`, monthEnd(nextMonth));
  const nextYearRows = owedRows(`${y + 1}-01-01`, `${y + 1}-12-31`);
  return {
    year: String(y),
    current: cashSpan(yearRows, today),
    months: Array.from({ length: 12 }, (_, i) => {
      const m = `${y}-${String(i + 1).padStart(2, '0')}`;
      return cashMonth(
        yearRows.filter((r) => r.date.startsWith(m)),
        m,
        today,
      );
    }),
    samePeriod: {
      through,
      previousThrough: lastThrough,
      amount: sum(ytd),
      previous: sum(last),
      change: versus(ytd, last),
      partial: { amount, previous },
    },
    drivers: last.length ? drivers : [],
    nextMonth: {
      month: nextMonth,
      ...cashSpan(nextMonthRows, today),
      change: versus(nextMonthRows, cashRows(scoped, `${monthAgo}-01`, monthEnd(monthAgo), today)),
    },
    nextYear: { year: String(y + 1), ...cashSpan(nextYearRows, today), change: versus(nextYearRows, yearRows) },
  };
}

export interface AllOutlook {
  /** First day with cash; today when the ledger has none. */
  since: string;
  /** Everything paid from `since` through today. */
  total: FxTotal;
  /** `since`'s month through today's month; the months add up to `total`. */
  months: MonthCash[];
  /** `months` grouped by calendar year: paid through today, no forecast. */
  years: Array<CashSpan & { year: string }>;
  /** Net cash per subscription, largest first; zero and net-refund rows dropped unless FX is missing. */
  bySub: SpendRank[];
  /** Net cash per subscription, payment method (split charges by source share) and charge currency; refunds on another method or currency folded into the main piece; sums to `total`. */
  pieces: SpendPiece[];
}

export interface SpendPiece {
  sub: Subscription;
  /** Direct payment channel/method id; '' when unassigned or a transfer. */
  methodId: string;
  /** Middle intermediary wallet/channel id in a 3-hop chain (e.g. App Store -> WeChat -> Bank Card). */
  viaMethodId?: string;
  /** Underlying terminal funding card/pool id when paid via intermediate channel(s); '' when direct or unassigned. */
  fundingMethodId?: string;
  currency: string;
  /** Region recorded on the charged phase (or subscription); '' when none. */
  region: string;
  amount: number;
  partial: FxTotal;
}

/** Resolve a spend piece's grouping method id by perspective: 'funding' attributes to the underlying card, 'channel' keeps the payment channel. */
export function pieceMethodId(p: Pick<SpendPiece, 'methodId' | 'fundingMethodId'>, basis: 'funding' | 'channel' = 'channel'): string {
  if (basis === 'funding') return p.fundingMethodId || p.methodId;
  return p.methodId;
}

export interface SpendRank {
  sub: Subscription;
  amount: number;
  partial: FxTotal;
}

export interface DayCash extends CashSpan {
  date: string;
  /** Subscriptions with cash that day, largest absolute amount first. */
  subs: Subscription[];
}

/** One calendar year day by day on the yearOutlook basis: 365 or 366 entries, January 1 first; the days add up to `yearOutlook().current`. */
export function yearDays(state: AppState, today: string, year: number): DayCash[] {
  const full = resolveState(state);
  const scoped = { ...full, subscriptions: full.subscriptions.filter((s) => !s.proxy) };
  const byDay = new Map<string, CashRow[]>();
  for (const r of cashRows(scoped, `${year}-01-01`, `${year}-12-31`, today)) byDay.set(r.date, [...(byDay.get(r.date) ?? []), r]);
  const out: DayCash[] = [];
  for (let d = `${year}-01-01`; d.startsWith(String(year)); d = addDays(d, 1)) {
    const rows = byDay.get(d) ?? [];
    const bySub = new Map<Subscription, number>();
    for (const r of rows) bySub.set(r.sub, (bySub.get(r.sub) ?? 0) + Math.abs(r.amount));
    out.push({ date: d, ...cashSpan(rows, today), subs: [...bySub].sort((a, b) => b[1] - a[1]).map(([s]) => s) });
  }
  return out;
}

/** All-time net cash on the yearOutlook basis (my share, refunds, transfers and resales, proxies excluded), through today. */
export function allOutlook(state: AppState, today: string): AllOutlook {
  const full = resolveState(state);
  const scoped = { ...full, subscriptions: full.subscriptions.filter((s) => !s.proxy) };
  const first = earliestLedgerDay(scoped.subscriptions, today);
  const rows = cashRows(scoped, first, today, today, charges(scoped, first, today, today));
  const since = rows.reduce((m, r) => (r.date < m ? r.date : m), today);
  const months: MonthCash[] = [];
  for (let m = since.slice(0, 7); m <= today.slice(0, 7); m = addMonths(`${m}-01`, 1).slice(0, 7)) {
    months.push(
      cashMonth(
        rows.filter((r) => r.date.startsWith(m)),
        m,
        today,
      ),
    );
  }
  const years = [...new Set(months.map((m) => m.month.slice(0, 4)))].map((year) => ({
    year,
    ...cashSpan(
      rows.filter((r) => r.date.startsWith(`${year}-`)),
      today,
    ),
  }));
  return {
    since,
    total: rowTotal(rows),
    months,
    years,
    bySub: rankBySub(rows),
    pieces: spendPieces(rows),
  };
}

/** Composition pieces for a date range on the yearOutlook basis (proxies excluded; dates after today are forecast; unpaid bills stay in their bill month unless owed is false). */
export function spendPiecesBetween(state: AppState, from: string, to: string, today: string, owed = true): SpendPiece[] {
  const full = resolveState(state);
  const scoped = { ...full, subscriptions: full.subscriptions.filter((s) => !s.proxy) };
  return spendPieces(cashRows(scoped, from, to, today, charges(scoped, from, to, today, owed)));
}

function spendPieces(rows: CashRow[]): SpendPiece[] {
  // 1. 先按 (sub, method, viaMethod, fundingMethod, currency, region) 聚合有符号扣款，让同卡同币种的原路退款先在本块内部抵消
  const chargeBuckets = new Map<string, SpendPiece>();
  const keyOf = (p: { sub: Subscription; methodId: string; viaMethodId?: string; fundingMethodId?: string; currency: string; region: string }) =>
    `${p.sub.id}|${p.methodId}|${p.viaMethodId ?? ''}|${p.fundingMethodId ?? ''}|${p.currency}|${p.region}`;
  const subOrder: Subscription[] = [];
  const subSeen = new Set<string>();
  const trackSub = (s: Subscription) => {
    if (subSeen.has(s.id)) return;
    subSeen.add(s.id);
    subOrder.push(s);
  };
  const charged = rows.filter((r): r is ChargeRow => 'original' in r);
  for (const r of charged) {
    trackSub(r.sub);
    for (const src of chargeEffectiveSources(r.original, 'channel')) {
      const methodId = src.channelId ?? '';
      const viaMethodId = src.viaMethodId ?? '';
      const fundingMethodId = src.fundingMethodId ?? '';
      const currency = r.original.currency;
      const region = r.original.sub.region || '';
      const k = keyOf({ sub: r.sub, methodId, viaMethodId, fundingMethodId, currency, region });
      const e = chargeBuckets.get(k) ?? {
        sub: r.sub,
        methodId,
        ...(viaMethodId ? { viaMethodId } : {}),
        ...(fundingMethodId ? { fundingMethodId } : {}),
        currency,
        region,
        amount: 0,
        partial: emptyTotal(),
      };
      e.amount += r.amount * src.share;
      e.partial = sumTotals([e.partial, scaleTotal(rowTotal([r]), src.share)]);
      chargeBuckets.set(k, e);
    }
  }

  // 2. 收集转让与转卖等旁路现金行（无原卡扣款来源）
  const sideBySub = new Map<string, CashRow[]>();
  for (const r of rows.filter((x) => !('original' in x))) {
    trackSub(r.sub);
    sideBySub.set(r.sub.id, [...(sideBySub.get(r.sub.id) ?? []), r]);
  }

  // 3. 按订阅归集：
  //    - 缺汇率（incomplete）不做比例缩放，避免 NaN 污染已知块；
  //    - 完整且净额 <= 0.005（如单订阅净赚）整体不进入正支出构成，杜绝多卡残留虚假正块；
  //    - 完整且净额 > 0.005：按各正余额扣款块权重等比分配（零权重如纯二手买入回落到订阅自身维度）
  const result: SpendPiece[] = [];
  for (const sub of subOrder) {
    const buckets = [...chargeBuckets.values()].filter((b) => b.sub.id === sub.id);
    const sides = sideBySub.get(sub.id) ?? [];
    const hasResale = sides.some((r) => 'resale' in r);

    // 零侵入红线：无转卖记录的订阅严格沿用既有构成算法（转让与异卡退款并入最大块），确保旧账本 0 漂移
    if (!hasResale) {
      const local = new Map(buckets.map((b) => [keyOf(b), { ...b }]));
      for (const r of sides) {
        const main = [...local.values()].sort((a, b) => b.amount - a.amount)[0];
        const methodId = main?.methodId ?? sub.methodId ?? '';
        const viaMethodId = main ? main.viaMethodId : sub.viaMethodId;
        const fundingMethodId = main ? main.fundingMethodId : sub.fundingMethodId;
        const currency = main?.currency ?? sub.currency;
        const region = main?.region ?? sub.region ?? '';
        const k = keyOf({ sub, methodId, viaMethodId, fundingMethodId, currency, region });
        const e = local.get(k) ?? {
          sub,
          methodId,
          ...(viaMethodId ? { viaMethodId } : {}),
          ...(fundingMethodId ? { fundingMethodId } : {}),
          currency,
          region,
          amount: 0,
          partial: emptyTotal(),
        };
        e.amount += r.amount;
        e.partial = sumTotals([e.partial, rowTotal([r])]);
        local.set(k, e);
      }
      for (const neg of [...local.values()].filter((p) => p.amount < 0)) {
        const main = [...local.values()].filter((p) => p.amount > 0).sort((a, b) => b.amount - a.amount)[0];
        if (!main) continue;
        main.amount += neg.amount;
        main.partial = sumTotals([main.partial, neg.partial]);
        local.delete(keyOf(neg));
      }
      for (const p of local.values()) {
        if (p.partial.incomplete || Math.abs(p.amount) > 1e-9) result.push(p);
      }
      continue;
    }

    const subPartial = sumTotals([...buckets.map((b) => b.partial), ...sides.map((r) => rowTotal([r]))]);
    const subNet = buckets.reduce((a, b) => a + b.amount, 0) + sides.reduce((a, r) => a + r.amount, 0);

    if (subPartial.incomplete || !Number.isFinite(subNet)) {
      // 不完整订阅不缩放：保留各扣款块，将旁路现金并入最大已知块（或回落块），保持与历史不完整展示一致
      const local = new Map(buckets.map((b) => [keyOf(b), { ...b }]));
      for (const r of sides) {
        const main = [...local.values()].sort(
          (a, b) => (Number.isFinite(b.amount) ? b.amount : -Infinity) - (Number.isFinite(a.amount) ? a.amount : -Infinity),
        )[0];
        const methodId = main?.methodId ?? sub.methodId ?? '';
        const viaMethodId = main ? main.viaMethodId : sub.viaMethodId;
        const fundingMethodId = main ? main.fundingMethodId : sub.fundingMethodId;
        const currency = main?.currency ?? sub.currency;
        const region = main?.region ?? sub.region ?? '';
        const k = keyOf({ sub, methodId, viaMethodId, fundingMethodId, currency, region });
        const e = local.get(k) ?? {
          sub,
          methodId,
          ...(viaMethodId ? { viaMethodId } : {}),
          ...(fundingMethodId ? { fundingMethodId } : {}),
          currency,
          region,
          amount: 0,
          partial: emptyTotal(),
        };
        e.amount += r.amount;
        e.partial = sumTotals([e.partial, rowTotal([r])]);
        local.set(k, e);
      }
      for (const b of local.values()) {
        if (b.partial.incomplete || b.amount > 0.005) result.push(b);
      }
      continue;
    }

    if (subNet <= 0.005) continue;

    const posBuckets = buckets.filter((b) => b.amount > 0.005);
    const posSum = posBuckets.reduce((a, b) => a + b.amount, 0);
    if (posSum > 0.005) {
      if (Math.abs(subNet - posSum) <= 1e-9) {
        result.push(...posBuckets);
      } else {
        const factor = subNet / posSum;
        for (const b of posBuckets) {
          result.push({
            ...b,
            amount: b.amount * factor,
            partial: scaleTotal(b.partial, factor),
          });
        }
      }
    } else {
      result.push({
        sub,
        methodId: sub.methodId ?? '',
        ...(sub.viaMethodId ? { viaMethodId: sub.viaMethodId } : {}),
        ...(sub.fundingMethodId ? { fundingMethodId: sub.fundingMethodId } : {}),
        currency: sub.currency,
        region: sub.region ?? '',
        amount: subNet,
        partial: subPartial,
      });
    }
  }
  return result;
}

/** Net cash per subscription, largest first; zero and net-refund rows dropped unless FX is missing. */
function rankBySub(rows: CashRow[]): SpendRank[] {
  const bySub = new Map<string, SpendRank>();
  for (const r of rows) {
    const e = bySub.get(r.sub.id) ?? { sub: r.sub, amount: 0, partial: emptyTotal() };
    e.amount += r.amount;
    e.partial = sumTotals([e.partial, rowTotal([r])]);
    bySub.set(r.sub.id, e);
  }
  return [...bySub.values()]
    .filter((r) => r.amount > 0.005 || r.partial.incomplete)
    .sort((a, b) => b.partial.value - a.partial.value || a.sub.id.localeCompare(b.sub.id));
}

export interface Tenure {
  /** Served days (gaps excluded, same as the detail page) averaged over current and stopped subscriptions. */
  active: { count: number; avgDays: number };
  stopped: { count: number; avgDays: number };
  /** Stopped after at most 31 served days. */
  quick: Subscription[];
  /** Current subscriptions by served days, longest first. */
  longest: Array<{ sub: Subscription; since: string; days: number }>;
  /** Current subscriptions on each month's last day (today for this month), from the first start month. */
  byMonth: Array<{ month: string; count: number }>;
}

const firstDay = (s: Subscription) => phaseSubs(s).reduce((m, v) => (v.start < m ? v.start : m), s.start);
const current = (s: Subscription, day: string) => !['upcoming', 'paused', 'ended', 'terminated'].includes(effectiveStatus(s, day));
/**
 * 暂停与「已退订但没写结束日」的状态没有日期，按今天的状态回推会让过去每一天都不在订。
 * 换成有结束日的订阅：暂停到暂停日前一天，退订到最后一次扣款（与成员应收同一约定）。
 */
function asDated(s: Subscription, today: string): Subscription {
  const until = s.status === 'paused' ? addDays(s.pausedAt ?? today, -1) : undatedStop(s) && !s.stop ? latestDay(lastCharge(s, today), s.start) : undefined;
  if (!until) return s;
  return { ...s, status: 'active', pausedAt: undefined, end: s.end && s.end < until ? s.end : until };
}

/** How long subscriptions last: averages, quick stops, longest held and the count of current subscriptions over time. Proxies excluded. */
export function subscriptionTenure(state: AppState, today: string): Tenure {
  state = resolveState(state);
  const subs = state.subscriptions.filter((s) => !s.proxy && firstDay(s) <= today);
  const dated = new Map(subs.map((s) => [s.id, asDated(s, today)]));
  const rows = subs.map((sub) => ({
    sub,
    since: firstDay(sub),
    days: servedTime(dated.get(sub.id)!, today).days,
    stopped: isStopped(effectiveStatus(sub, today)),
  }));
  const avg = (xs: typeof rows) => (xs.length ? xs.reduce((a, x) => a + x.days, 0) / xs.length : 0);
  const live = rows.filter((x) => !x.stopped && current(dated.get(x.sub.id)!, today));
  const stopped = rows.filter((x) => x.stopped);
  const byMonth: Tenure['byMonth'] = [];
  const start = rows.reduce((m, x) => (x.since < m ? x.since : m), today);
  for (let m = start.slice(0, 7); m <= today.slice(0, 7); m = addMonths(`${m}-01`, 1).slice(0, 7)) {
    const end = addDays(addMonths(`${m}-01`, 1), -1);
    const day = end < today ? end : today;
    byMonth.push({ month: m, count: subs.filter((s) => current(dated.get(s.id)!, day)).length });
  }
  return {
    active: { count: live.length, avgDays: avg(live) },
    stopped: { count: stopped.length, avgDays: avg(stopped) },
    quick: stopped.filter((x) => x.days <= 31).map((x) => x.sub),
    longest: live.sort((a, b) => b.days - a.days || a.sub.id.localeCompare(b.sub.id)).map(({ sub, since, days }) => ({ sub, since, days })),
    byMonth,
  };
}

export interface RegionSpend {
  cc: string;
  subs: Subscription[];
  /** 所选期间我的净现金，与构成卡同口径 */
  total: FxTotal;
}

/**
 * 所选期间的支出按地区汇总：同一订阅在同一地区先算净额，净额不为正的丢掉（缺汇率的保留，不当成 0）。
 * 地区由调用方按每块支出的订阅与实际扣款的支付方式推断。
 */
export function regionSpend(pieces: readonly SpendPiece[], regionOf: (p: SpendPiece) => string | undefined): RegionSpend[] {
  const bySub = new Map<string, { cc: string; sub: Subscription; totals: FxTotal[] }>();
  for (const p of pieces) {
    const cc = regionOf(p)?.toUpperCase();
    if (!cc) continue;
    const k = `${p.sub.id}|${cc}`;
    const e = bySub.get(k) ?? { cc, sub: p.sub, totals: [] };
    e.totals.push(p.partial);
    bySub.set(k, e);
  }
  const map = new Map<string, { subs: Subscription[]; totals: FxTotal[] }>();
  for (const e of bySub.values()) {
    const total = sumTotals(e.totals);
    if (!total.incomplete && !(total.value > 0.005)) continue;
    const row = map.get(e.cc) ?? { subs: [], totals: [] };
    row.subs.push(e.sub);
    row.totals.push(total);
    map.set(e.cc, row);
  }
  return [...map]
    .map(([cc, r]) => ({ cc, subs: r.subs, total: sumTotals(r.totals) }))
    .sort((a, b) => (b.total.known ? b.total.value : -1) - (a.total.known ? a.total.value : -1) || b.subs.length - a.subs.length || a.cc.localeCompare(b.cc));
}

export interface RegionRow {
  cc: string;
  /** 在这个地区计费的订阅（同一订阅换区后新旧两段并行时两边各算一次） */
  subs: Subscription[];
  /** 每月折算到本位币、我承担的部分 */
  monthly: FxTotal;
}

/**
 * 在用订阅按地区汇总。口径与「订阅中」一致：不含代付和试用期；每个计费中的阶段按自己的地区归类，
 * 金额用 monthlyTotal（缺汇率时保留原币，不当成 0）。地区由调用方推断（阶段/订阅填的优先，没填用支付方式），推断不出的不计入。
 * 按每月金额从高到低，金额相同（或都折算不了）按订阅数
 */
export function regionSpread(state: AppState, today: string, regionOf: (v: Subscription) => string | undefined): RegionRow[] {
  state = resolveState(state);
  const map = new Map<string, { subs: Subscription[]; totals: FxTotal[] }>();
  for (const s of state.subscriptions) {
    if (s.proxy || !['active', 'ending'].includes(effectiveStatus(s, today))) continue;
    const live = activePhases(s, today).filter((v) => ['active', 'ending'].includes(effectiveStatus(v, today)));
    for (const v of live.length ? live : [currentPhase(s, today)]) {
      const cc = regionOf(v)?.toUpperCase();
      if (!cc) continue;
      const row = map.get(cc) ?? { subs: [], totals: [] };
      if (!row.subs.includes(s)) row.subs.push(s);
      row.totals.push(monthlyTotal(state, v, today));
      map.set(cc, row);
    }
  }
  return [...map]
    .map(([cc, r]) => ({ cc, subs: r.subs, monthly: sumTotals(r.totals) }))
    .sort(
      (a, b) =>
        (b.monthly.known ? b.monthly.value : -1) - (a.monthly.known ? a.monthly.value : -1) || b.subs.length - a.subs.length || a.cc.localeCompare(b.cc),
    );
}
