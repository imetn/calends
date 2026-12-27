import {
  addDays,
  cashChargesBetween,
  chargesBetween,
  diffDays,
  effectiveStatus,
  isManual,
  isPaidOnDay,
  isPostpaid,
  isSeparate,
  isStopped,
  maxChargeLead,
  nextChargeHorizon,
  phaseSubs,
  undatedStop,
} from './billing.ts';
import { bundleView, isFreeBundlePhase } from './bundle.ts';
import { paymentRoutePoints } from './payment-chain.ts';
import type { AppState, PaymentMethod, Subscription } from './types.ts';

/** An old reference to a removed method is also unassigned. Never rewrite the stored reference on read. */
export function methodForFilter(id: string | undefined, methods?: readonly Pick<PaymentMethod, 'id'>[]): string {
  return id && (!methods || methods.some((m) => m.id === id)) ? id : 'none';
}

export interface MissingMethodPhase {
  start: string;
  end?: string;
  date: string;
  amount: number;
  currency: string;
}

/** Search again at future price and availability boundaries, even after a multi-year free period.
 * The schedule remains authoritative for prepayments, early renewals, pauses and final bills. */
function nextPaidCharge(phase: Subscription, today: string) {
  const from = phase.start > today ? phase.start : today;
  const changes = [
    from,
    phase.trialEnd,
    phase.intro?.until,
    phase.bonus?.until,
    phase.nextDue,
    phase.estimateFrom,
    phase.billingStart,
    phase.payments?.reduce((last, p) => (!p.kind && p.date > last ? p.date : last), ''),
    ...(phase.priceHistory ?? []).map((h) => h.from),
    ...(phase.pauses ?? []).map((p) => p.to),
    ...(phase.bundleAvail?.spans ?? []).map((p) => p.from),
    ...(phase.bundleAvail?.pauses ?? []).map((p) => p.to),
  ]
    .filter((d): d is string => !!d && d >= from)
    .sort();
  const lead = maxChargeLead(phase);
  let searched = '';
  for (const day of changes) {
    const until = nextChargeHorizon(phase, day, 0);
    if (until <= searched) continue;
    const start = lead ? addDays(day, -Math.min(lead, diffDays(from, day))) : day;
    const charge = chargesBetween(phase, start, until, today).find(
      (c) => !c.kind && !c.paidOn && !c.methodId && !c.funding?.length && c.amount > 0 && !isPaidOnDay(c, c.date),
    );
    if (charge) return charge;
    searched = until;
  }
}

/** Pass the bundle-resolved view. Only confirmed phases with an outstanding automatic charge need a method. */
export function missingMethodPhases(view: Subscription, today: string, methods: AppState['methods']): MissingMethodPhase[] {
  if (view.proxy || undatedStop(view)) return [];
  const missing: MissingMethodPhase[] = [];
  for (const phase of phaseSubs(view)) {
    if (phase.planned || isFreeBundlePhase(phase) || isManual(phase) || isSeparate(phase) || methodForFilter(phase.methodId, methods) !== 'none') continue;
    if (phase.cycle.unit === 'lifetime' && phase.start <= today) continue;
    if (!isPostpaid(phase) && isStopped(effectiveStatus(phase, today))) continue;
    if (!phase.price && !phase.intro?.price && !phase.priceHistory?.some((p) => p.amount > 0)) continue;
    const c = nextPaidCharge(phase, today);
    if (c) missing.push({ start: phase.start, end: phase.end, date: c.date, amount: c.amount, currency: c.currency });
  }
  return missing.sort((a, b) => a.date.localeCompare(b.date));
}

/** One row per subscription. Keep the original record for edits, never persist derived bundle availability. */
export function missingMethods(state: Pick<AppState, 'subscriptions' | 'methods'>, today: string) {
  return state.subscriptions.flatMap((sub) => {
    const phases = missingMethodPhases(bundleView(sub, state.subscriptions), today, state.methods);
    return phases.length ? [{ sub, phases }] : [];
  });
}

/** Only called when opening the preview. Split funding and single-payment overrides keep their own sources.
 * A reassignment replaces the route in effect today, so charges from before that route started keep theirs. */
export function hasMethodHistory(phase: Subscription, today: string) {
  const routeFrom = paymentRoutePoints(phase)
    .slice(1)
    .findLast((p) => p.from <= today)?.from;
  // Wallet balances include recorded cash payments even when they predate the first cycle.
  const from = routeFrom ?? (phase.payments ?? []).reduce((day, p) => (p.date < day ? p.date : day), phase.start);
  // Separate billing dates cannot reveal prepayments or mixed-source receipts.
  return cashChargesBetween(phase, from, today, today).some(
    (c) => (c.date < today || isPaidOnDay(c, today) || !!c.kind) && c.amount !== 0 && !c.funding?.length && !c.methodId,
  );
}
