import type { ReactNode } from 'react';
import type { Runway } from '../../../../shared/billing.ts';
import type { ChargeStep } from '../../../../shared/charge-steps.ts';
import { flow, money } from '../../../../shared/format.ts';
import { formatTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import type { PaymentMethod } from '../../../../shared/types.ts';
import { balanceOf, CardPile } from '../../components/CardPile.tsx';
import { Amount } from '../../components/inputs.tsx';

const targetOf = (s: ChargeStep): PaymentMethod => s.stop.pocket ?? s.stop.method;
/** 余额名里已带钱包名（PayPal 余额）时，卡上写过的不再重复 */
const pocketName = ({ stop: { method, pocket } }: ChargeStep) => (pocket ? pocket.name.replace(method.name, '').trim() || pocket.name : '');
const paidBy = (s: ChargeStep) => (s.role === 'pays' && s.amount != null ? flow(-s.amount, s.currency, { compact: true }) : '');
const afterOf = (s: ChargeStep) => (s.after != null ? t('detail.pay.after', { amount: money(s.after, targetOf(s).currency, { compact: true }) }) : '');

/** 插在后面的卡，名字下面那行：哪项余额或尾号、现在或付完还剩多少、返现 */
function Note({ step, runway }: { step: ChargeStep; runway?: Runway }) {
  const { method, pocket } = step.stop;
  const target = targetOf(step);
  const cashback = target.cashback ?? method.cashback;
  const parts: ReactNode[] = [];
  if (pocket) parts.push(pocketName(step));
  else if (method.last4) parts.push(`••••\u00a0${method.last4}`);
  if (step.after != null) parts.push(afterOf(step));
  else if (runway && !runway.incomplete)
    parts.push(t('detail.pay.balance', { amount: formatTotal(runway.partial.current, target.currency, { compact: true }) }));
  if (cashback) parts.push(t('wallet.card.cashback', { pct: cashback }));
  return parts.length ? parts.map((p, i) => <span key={i}>{p}</span>) : null;
}

function Right({ step }: { step: ChargeStep }) {
  const tag = (text: string, bad?: boolean) => <span className={`sk-tag ${bad ? 'bad' : ''}`}>{text}</span>;
  switch (step.role) {
    case 'pays':
      return paidBy(step) || tag(t('wallet.stack.pays'));
    case 'short':
      return tag(t('detail.pay.lack', { amount: money(step.lack!, step.currency, { compact: true }) }), true);
    case 'skipped':
      return tag(t('wallet.card.low'), true);
    case 'idle':
      return tag(t('detail.pay.idle'));
    case 'passes':
      return tag(t('wallet.stack.passes'));
    case 'none':
      return null;
  }
}

/**
 * 最前面那张卡：记了余额的大字写余额，右下写这一笔付多少、付完剩多少；没记余额的大字就是这一笔付多少
 */
function faceOf(step: ChargeStep, runway?: Runway) {
  const last4 = step.stop.method.last4 ? `••••\u00a0${step.stop.method.last4}` : '';
  const paid = paidBy(step);
  const says =
    step.role === 'short'
      ? t('detail.pay.lack', { amount: money(step.lack!, step.currency, { compact: true }) })
      : step.role === 'skipped'
        ? t('wallet.card.low')
        : step.role === 'idle'
          ? t('detail.pay.idle')
          : '';
  if (runway)
    return {
      label: pocketName(step) || t('wallet.card.balance'),
      value: balanceOf(runway),
      // 今天校准过余额时，这一笔已经从余额里扣掉，不再写一遍一样的数
      right: (step.after !== runway.current && afterOf(step)) || last4,
      rightSub: paid || says,
    };
  return {
    label: step.role === 'none' ? pocketName(step) : t(step.role === 'passes' ? 'wallet.stack.passes' : 'wallet.stack.pays'),
    value: paid && <Amount value={-step.amount!} ccy={step.currency} />,
    right: step.role === 'none' ? '' : pocketName(step),
    rightSub: says || last4,
  };
}

/** 这一笔扣款从哪张卡一路付到商家：源头在最后面，商家直接找的那张在最前面 */
export function ChargeStack({
  steps,
  runways,
  onOpenMethod,
}: {
  /** 按扣款顺序，商家先找的排第一 */
  steps: ChargeStep[];
  runways?: Map<string, Runway>;
  onOpenMethod?: (id: string) => void;
}) {
  const [front, ...rest] = steps;
  return (
    <CardPile
      label={t('detail.field.method')}
      back={rest.reverse().map((step) => ({
        id: targetOf(step).id,
        m: step.stop.method,
        note: <Note step={step} runway={runways?.get(targetOf(step).id)} />,
        right: <Right step={step} />,
        dim: step.role === 'idle',
      }))}
      front={{ id: targetOf(front).id, m: front.stop.method }}
      face={faceOf(front, runways?.get(targetOf(front).id))}
      onOpen={onOpenMethod}
    />
  );
}
