import './ui.css';
import type { CSSProperties, ReactNode } from 'react';
import type { Runway } from '../../../shared/billing.ts';
import { formatTotal } from '../../../shared/fx-total.ts';
import { t } from '../../../shared/i18n.ts';
import { layerOf, routeStops, stopLabel, unbreakable, type PathStop, type PaymentRoute } from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { bankOf, KIND_BG, methodLogo } from '../derive.ts';
import { MethodMark, NetworkMark } from './marks.tsx';
import { faceClass } from './PayCardFace.tsx';
import { ArrowRight } from './ui-icons.tsx';

/*
 * 详情弹窗里的一站账户。订阅详情的支付链路、账户详情的上下游、更换记录和表单里的路径都用它，
 * 图标、称呼和余额的写法只有这一份
 */

/** 账户缩影：资金账户是货架上那张卡的迷你版，同一个卡面色；钱包和商城用各自的方形标志 */
export function AccountMark({ m, size = 28 }: { m: PaymentMethod; size?: number }) {
  if (layerOf(m) !== 'fund') return <MethodMark m={m} size={size} flag={false} />;
  const tiny = size < 24;
  const logo = bankOf(m) || methodLogo(m);
  return (
    <span
      className={`acct-card ${faceClass(m)} ${tiny ? 'tiny' : ''}`}
      style={{ '--s': `${size}px`, '--card-bg': m.color || KIND_BG[m.kind] } as CSSProperties}
      aria-hidden="true"
    >
      {logo ? <MethodMark m={m} size={Math.round(size * (tiny ? 0.6 : 0.5))} flag={false} /> : <i className="acct-chip" />}
      {!tiny && <NetworkMark network={m.network} height={Math.round(size * 0.32)} />}
    </span>
  );
}

/** 还没有账户时的空卡位，和真卡一样大 */
export function AccountSlot({ children }: { children: ReactNode }) {
  return <span className="acct-card empty">{children}</span>;
}

/** 名字一行，下面只写一条认得出它的信息（尾号、哪项余额或所在层级）和还剩多少；note 接在最后 */
export function AccountText({
  stop,
  runway,
  short,
  warn,
  note,
}: {
  stop: PathStop<PaymentMethod>;
  runway?: Runway;
  short?: boolean;
  warn?: boolean;
  note?: ReactNode;
}) {
  const { method, pocket } = stop;
  const target = pocket ?? method;
  return (
    <span className="acct-text">
      <b className="acct-name">{unbreakable(method.name)}</b>
      <span className="acct-meta">
        {pocket ? (
          // 余额名里已带钱包名（PayPal 余额）时，上一行写过的不再重复
          <span className="acct-pocket">{pocket.name.replace(method.name, '').trim() || pocket.name}</span>
        ) : (
          <span>{method.last4 ? `••••\u00a0${method.last4}` : t(`wallet.layer.${layerOf(method)}`)}</span>
        )}
        {runway && (
          <b className={`acct-bal ${short ? 'short' : warn ? 'warn' : ''}`}>
            {formatTotal(runway.partial.current, target.currency, { compact: true })}
            {short && <span className="acct-sr"> ({t('wallet.card.low')})</span>}
          </b>
        )}
        {note}
      </span>
    </span>
  );
}

/** 整条路径写成一行小字，方向与资金去向图一致：资金账户 → 支付钱包 → 商城账户 */
export function RouteLine({ methods, route }: { methods: PaymentMethod[]; route: PaymentRoute }) {
  const stops = routeStops(methods, route).reverse();
  if (!stops.length) return <span className="muted">{t('ui.method.none')}</span>;
  return (
    <span className="route-line">
      {stops.map((s, i) => (
        <span key={s.method.id} className="route-line-stop">
          {i > 0 && <ArrowRight size={12} />}
          <AccountMark m={s.method} size={16} />
          <span>{unbreakable(stopLabel(s)).replace('•••• ', '••••\u00a0')}</span>
        </span>
      ))}
    </span>
  );
}
