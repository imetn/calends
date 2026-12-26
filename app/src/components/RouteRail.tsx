import '../views/wallet.css';
import { t } from '../../../shared/i18n.ts';
import { routeStops, type PaymentRoute } from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { RouteLine } from './AccountStop.tsx';

/** 表单里选完支付方式后，把整条支付路径写出来核对。只有一站时没什么可画，返回空 */
export function RouteRail({ methods, route }: { methods: PaymentMethod[]; route: PaymentRoute }) {
  if (routeStops(methods, route).length < 2) return null;
  return (
    <div className="route-rail" role="group" aria-label={t('detail.pay.title')}>
      <RouteLine methods={methods} route={route} />
    </div>
  );
}
