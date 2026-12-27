import { lazy, Suspense, type ComponentProps } from 'react';
import type { TopupSheet } from '../Wallet.tsx';

// 按需复用钱包页的充值弹窗，不把钱包页打进主包
const LazyTopupSheet = lazy(() => import('../Wallet.tsx').then((m) => ({ default: m.TopupSheet })));

export function TopupHost(props: ComponentProps<typeof TopupSheet>) {
  return (
    <Suspense fallback={null}>
      <LazyTopupSheet {...props} />
    </Suspense>
  );
}
