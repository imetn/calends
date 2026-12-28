import { chargeSources, liveExpiry, myShareFactor, runwayFor, type Charge } from './billing.ts';
import { chargeTotal, emptyTotal, scaleTotal, type FxTotal } from './fx-total.ts';
import type { AppState, PaymentMethod } from './types.ts';

export type FundingEvidence = 'recorded' | 'inferred' | 'projected';
export interface FundingAllocation {
  methodId: string | null;
  amount: number;
  currency: string;
  evidence: FundingEvidence;
  settled?: { amount: number; currency: string };
  total: FxTotal;
}
export interface BookBalance {
  current: number;
  partial: FxTotal;
  asOf: string;
  expires?: string;
}

export function resolveChargeFunding(
  state: AppState,
  charge: Charge,
  { currency, scope }: { currency: string; scope: 'gross' | 'mine' },
): readonly FundingAllocation[] {
  const factor = scope === 'mine' ? myShareFactor(charge.sub, charge.date) : 1;
  const pieces = charge.valuationParts?.length ? charge.valuationParts : [charge];
  return pieces.flatMap((part) => {
    const sources = chargeSources({ ...part, sub: charge.sub });
    const recorded = part.paidOn || part.funding?.length || part.methodId || part.settled || charge.sub.payments?.some((p) => p.date === part.date);
    const total = factor === 0 || charge.kind === 'failed' ? emptyTotal() : scaleTotal(chargeTotal(state, part, currency), factor);
    const lastFunded = sources.findLastIndex((x) => x.share !== 0);
    let allocated = 0;
    let allocatedSettled = 0;
    const allocatedUnconverted: Record<string, number> = {};
    return sources.map(({ methodId, share }, index): FundingAllocation => {
      const last = index === lastFunded;
      const split = scaleTotal(total, share);
      if (last) {
        split.value = total.value - allocated;
        split.unconverted = Object.fromEntries(Object.entries(total.unconverted).map(([c, v]) => [c, v - (allocatedUnconverted[c] ?? 0)]));
      } else {
        for (const [c, v] of Object.entries(split.unconverted)) allocatedUnconverted[c] = (allocatedUnconverted[c] ?? 0) + v;
      }
      allocated += split.value;
      const settledTotal = (part.settled?.amount ?? 0) * factor;
      const settledAmount = last ? settledTotal - allocatedSettled : settledTotal * share;
      allocatedSettled += settledAmount;
      return {
        methodId: methodId || null,
        amount: (part.funding?.[index]?.amount ?? part.amount) * factor,
        currency: part.currency,
        evidence: part.projected ? 'projected' : recorded ? 'recorded' : 'inferred',
        ...(part.settled && !part.projected ? { settled: { currency: part.settled.currency, amount: settledAmount } } : {}),
        total: split,
      };
    });
  });
}

export function bookBalance(state: AppState, method: PaymentMethod, today: string): BookBalance | undefined {
  const r = runwayFor(method, state, today);
  if (!r) return;
  return { current: r.current, partial: r.partial.current, asOf: today, expires: liveExpiry(method, today) };
}
