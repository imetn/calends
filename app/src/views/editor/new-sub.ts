import { uid } from '../../../../shared/billing.ts';
import { resolveDefaultRoute } from '../../../../shared/payment-chain.ts';
import type { PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { presetCat } from '../../derive.ts';

export function newSub(today: string, methodId?: string, currency = 'USD', methods?: readonly PaymentMethod[]): Subscription {
  const route = methodId && methods ? resolveDefaultRoute(methods, methodId) : { methodId };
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
    methodId: route.methodId,
    ...(route.viaMethodId ? { viaMethodId: route.viaMethodId } : {}),
    ...(route.fundingMethodId ? { fundingMethodId: route.fundingMethodId } : {}),
  };
}
