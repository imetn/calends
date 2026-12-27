import { useRef, useState } from 'react';
import { shortWithin, type Runway } from '../../../../shared/billing.ts';
import { cnDateAuto, money } from '../../../../shared/format.ts';
import { t } from '../../../../shared/i18n.ts';
import { methodLabel, parentWalletOf } from '../../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../../shared/types.ts';
import { copyParts } from '../../components/copy.tsx';
import { Icon } from '../../components/icons.tsx';
import { MethodMark } from '../../components/marks.tsx';
import { Pop } from '../../components/Pop.tsx';
import { CircleAlert } from '../../components/ui-icons.tsx';
import { NEED_DAYS } from './stack-data.ts';

/** 快不够的余额：顶栏只写有几个，点开列出全部，先扣不出来的排前面；点一条就去看那张卡 */
export function LowBalances({
  rows,
  methods,
  today,
  onSelect,
  exporting,
}: {
  rows: readonly Runway[];
  methods: readonly PaymentMethod[];
  today: string;
  onSelect: (id: string) => void;
  exporting?: boolean;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = t('wallet.flow.low', { count: rows.length });
  if (exporting)
    return (
      <span className="wk-low">
        <CircleAlert size={13} />
        {label}
      </span>
    );
  return (
    <>
      <button ref={btn} type="button" className="wk-low" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <CircleAlert size={13} />
        {label}
        <Icon name="down" />
      </button>
      {open && (
        <Pop triggerRef={btn} onClose={() => setOpen(false)} label={label} className="mp-pop wk-low-pop" placement="bottom start">
          <div className="mp-list">
            {rows.map((r) => {
              const need = shortWithin(r, today, NEED_DAYS);
              const { date, sub } = r.shortfall!;
              return (
                <button
                  key={r.method.id}
                  type="button"
                  className="mp-opt"
                  onClick={() => {
                    setOpen(false);
                    onSelect((parentWalletOf(methods, r.method) ?? r.method).id);
                  }}
                >
                  <MethodMark m={r.method} size={28} />
                  <span className="mp-name">
                    <span>{methodLabel(methods, r.method)}</span>
                    <small>{need > 0 ? copyParts(`${cnDateAuto(date, today)}\n${sub.name}`) : sub.name}</small>
                  </span>
                  <span className="wk-low-need">
                    {need > 0
                      ? t('wallet.flow.need', { amount: money(need, r.method.currency, { compact: true }) })
                      : t('wallet.flow.short', { date: cnDateAuto(date, today) })}
                  </span>
                </button>
              );
            })}
          </div>
        </Pop>
      )}
    </>
  );
}
