import './ui.css';
import type { ReactNode } from 'react';
import { unbreakable } from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { MethodMark } from './marks.tsx';

/** 卡插在别的卡后面时露出的卡头：标志、名字、一句说明，右边是金额。钱包页、账户弹窗和订阅弹窗都用它 */
export function StackHead({ m, name = m.name, note, right }: { m: PaymentMethod; name?: string; note?: ReactNode; right?: ReactNode }) {
  return (
    <span className="sk-head">
      <MethodMark m={m} size={30} />
      <span className="sk-name">
        <b>{unbreakable(name)}</b>
        {note && <small>{note}</small>}
      </span>
      {right && <span className="sk-right">{right}</span>}
    </span>
  );
}
