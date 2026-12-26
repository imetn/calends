import { uid } from '../../../../shared/billing.ts';
import { isChannelMethod } from '../../../../shared/payment-chain.ts';
import type { PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { presetCat } from '../../derive.ts';

export function newSub(today: string, methodId?: string, currency = 'USD', methods?: readonly PaymentMethod[]): Subscription {
  const def = methodId && methods ? methods.find((m) => m.id === methodId) : undefined;
  const fundingMethodId =
    def && isChannelMethod(def) && def.defaultFundingId && methods?.some((x) => x.id === def.defaultFundingId && x.id !== def.id)
      ? def.defaultFundingId
      : undefined;
  return {
    id: uid(),
    name: '',
    category: presetCat('tools'),
    tags: [],
    price: 0,
    currency,
    cycle: { unit: 'month', every: 1 },
    start: today,
    status: 'active',
    methodId,
    ...(fundingMethodId ? { fundingMethodId } : {}),
  };
}
