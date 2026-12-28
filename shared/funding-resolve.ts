import { currencyDecimals } from './format.ts';
import {
  walletWaterfall,
  recordedCharge,
  sourceTotal,
  withProxySettlement,
  fallbackTarget,
  walletShare,
  estimateMethodSettlement,
  addDays,
  liveExpiry,
  myShareFactor,
  runwayFor,
  type Charge,
} from './billing.ts';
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
  { currency, scope, today, waterfall }: { currency: string; scope: 'gross' | 'mine'; today?: string; waterfall?: ReturnType<typeof walletWaterfall> },
): readonly FundingAllocation[] {
  const factor = scope === 'mine' ? myShareFactor(charge.sub, charge.date) : 1;
  const pieces = charge.valuationParts?.length ? charge.valuationParts : [charge];
  const plan = waterfall ?? walletWaterfall(state, today ?? (charge.projected ? addDays(charge.date, -1) : charge.date), charge.date);
  return pieces.flatMap((piece) => {
    const part = withProxySettlement({ ...piece, kind: charge.kind, sub: charge.sub });
    const sources = plan.sources(part);
    const recorded = recordedCharge(part);
    const total =
      factor === 0 || charge.kind === 'failed'
        ? emptyTotal()
        : scaleTotal(chargeTotal(state, part.settled ? { ...part, projected: false } : part, currency), factor);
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
      const method = state.methods.find((m) => m.id === methodId);
      const estimate = method?.fee && !part.settled && factor !== 0 && (part.projected || !recorded);
      return {
        methodId: methodId || null,
        amount: (part.funding?.[index]?.amount ?? part.amount * share) * factor,
        currency: part.currency,
        evidence: part.projected ? 'projected' : recorded ? 'recorded' : 'inferred',
        ...(part.settled ? { settled: { currency: part.settled.currency, amount: settledAmount } } : {}),
        total: estimate || !Number.isFinite(share) ? scaleTotal(sourceTotal(state, part, method, share, currency), factor) : split,
      };
    });
  });
}

// Preview only. Never supply these fields to the payment writer.
export function paymentEstimate(state: AppState, m: PaymentMethod, amount: number, currency: string, day: string, today: string, subscriptionId?: string) {
  if (amount <= 0 || !Number.isFinite(amount)) return {};
  const target = fallbackTarget(m, state.methods);
  let own = amount;
  if (target) {
    if (m.balanceAsOf && day < m.balanceAsOf) return {};
    const expires = liveExpiry(m, today);
    const available = m.balance == null || (expires && expires < day) ? 0 : walletWaterfall(state, today, day, undefined, m.id, subscriptionId).available;
    if (available == null || !Number.isFinite(available)) return {};
    const share = walletShare(state, m, available, amount, currency, day);
    if (!Number.isFinite(share)) return {};
    const scale = 10 ** currencyDecimals(currency);
    own = share === 1 ? amount : Math.floor(amount * share * scale + 1e-9) / scale;
  }
  const rest = Number((amount - own).toFixed(10));
  const other = target && rest > 0 ? target : undefined;
  const method = other ?? m;
  const estimated = estimateMethodSettlement(state, method, other ? rest : own, currency, day);
  return {
    ...(Number.isFinite(estimated)
      ? { estimated_settled: { amount: Number(estimated.toFixed(currencyDecimals(method.currency))), currency: method.currency, method_id: method.id } }
      : {}),
    ...(other && own > 0
      ? {
          suggested_funding: [
            { method: m.id, amount: own },
            { method: other.id, amount: rest },
          ],
        }
      : {}),
  };
}

export function bookBalance(state: AppState, method: PaymentMethod, today: string): BookBalance | undefined {
  const r = runwayFor(method, state, today);
  if (!r) return;
  return { current: r.current, partial: r.partial.current, asOf: today, expires: liveExpiry(method, today) };
}
