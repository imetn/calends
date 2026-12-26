import { lazy, Suspense } from 'react';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';

// 按需复用钱包页的账户详情与充值弹窗，不把钱包页和拖拽库打进主包
const LazyMethodSheetHost = lazy(() => import('../Wallet.tsx').then((m) => ({ default: m.MethodSheetHost })));

export function MethodHost({
  initialMethodId,
  initialTopup,
  state,
  today,
  onOpenSub,
  onClose,
}: {
  initialMethodId?: string;
  initialTopup?: { m: PaymentMethod; current: number };
  state: AppState;
  today: string;
  onOpenSub?: (s: Subscription) => void;
  onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <LazyMethodSheetHost initialMethodId={initialMethodId} initialTopup={initialTopup} state={state} today={today} onOpenSub={onOpenSub} onClose={onClose} />
    </Suspense>
  );
}
