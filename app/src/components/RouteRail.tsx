import '../views/wallet.css';
import { t } from '../../../shared/i18n.ts';
import { layerOf, routeStops, stopLabel, type PaymentRoute } from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { ArrowRight } from './ui-icons.tsx';
import { MethodMark } from './marks.tsx';

/** 一条支付路径按层摆开，方向与资金去向图一致：资金账户 → 支付钱包 → 商城账户。只有一站时没什么可画，返回空 */
export function RouteRail({ methods, route }: { methods: PaymentMethod[]; route: PaymentRoute }) {
  const stops = routeStops(methods, route).reverse();
  if (stops.length < 2) return null;
  return (
    <ol className="route-rail" aria-label={t('wallet.flow.title')}>
      {stops.map((s, i) => (
        <li key={s.method.id}>
          <span className="route-rail-chip">
            <MethodMark m={s.method} size={22} />
            <span>
              <small>{t(`wallet.layer.${layerOf(s.method)}`)}</small>
              <b>{stopLabel(s)}</b>
            </span>
          </span>
          {i < stops.length - 1 && <ArrowRight size={14} className="route-rail-arrow" />}
        </li>
      ))}
    </ol>
  );
}
