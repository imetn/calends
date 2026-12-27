import type { CSSProperties, ReactNode } from 'react';
import type { Runway } from '../../../shared/billing.ts';
import { formatTotal } from '../../../shared/fx-total.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { flyName } from '../trail.ts';
import { FxAmount } from './FxAmount.tsx';
import { CardFace, faceClass, surface } from './PayCardFace.tsx';
import { StackHead } from './StackHead.tsx';

export interface PileCard {
  /** 点开哪个账户；可以是钱包里的一项余额 */
  id: string;
  m: PaymentMethod;
  note?: ReactNode;
  right?: ReactNode;
  /** 这一笔轮不到它：退到后面去 */
  dim?: boolean;
}

/** 卡面上的余额；有几笔缺汇率、算不全时把没折算的原币也写出来，不当成 0 */
export const balanceOf = ({ partial: { current }, method }: Runway): ReactNode =>
  current.incomplete ? formatTotal(current, method.currency, { compact: true }) : <FxAmount plain total={current} ccy={method.currency} />;

/**
 * 首屏左边的一摞卡：最前面一张是完整的卡面，给它出钱的插在后面露出卡头，和钱包页同一种画法。
 * back 按从远到近排，源头在最上面；slot 是后面还空着的位置（去绑定来源）
 */
export function CardPile({
  label,
  back,
  front,
  face,
  slot,
  onOpen,
  still,
}: {
  label: string;
  back: PileCard[];
  front: { id: string; m: PaymentMethod };
  face: { label: string; value: ReactNode; right: string; rightSub: string };
  slot?: ReactNode;
  onOpen?: (id: string) => void;
  /** 最前面那张就是正在看的账户，只有后面的能点 */
  still?: boolean;
}) {
  const depth = back.length + (slot ? 1 : 0);
  const at = (i: number) => ({ '--up': depth - i }) as CSSProperties;
  const props = (id: string, m: PaymentMethod, cls: string) => ({
    className: `paycard ${cls} ${faceClass(m)}`,
    style: surface(m),
    'data-fly': flyName('method', id),
  });
  const full = <CardFace m={front.m} label={face.label} value={face.value} right={face.right} rightSub={face.rightSub} />;
  return (
    <ol className="dt-pile" aria-label={label}>
      {slot && <li style={at(0)}>{slot}</li>}
      {back.map((c, i) => (
        <li key={c.id} style={at(i + (slot ? 1 : 0))}>
          <button type="button" {...props(c.id, c.m, `sk-card ${c.dim ? 'dim' : ''}`)} data-snapshot-keep disabled={!onOpen} onClick={() => onOpen?.(c.id)}>
            <StackHead m={c.m} note={c.note} right={c.right} />
          </button>
        </li>
      ))}
      <li style={at(depth)}>
        {onOpen && !still ? (
          <button type="button" {...props(front.id, front.m, 'dt-front')} data-snapshot-keep onClick={() => onOpen(front.id)}>
            {full}
          </button>
        ) : (
          <div {...props(front.id, front.m, 'dt-front')}>{full}</div>
        )}
      </li>
    </ol>
  );
}
