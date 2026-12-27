import '../wallet.css';
import { useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { sumTotals } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { stackSpending, type StackNode } from '../../../../shared/wallet-stack.ts';
import { Panel } from '../../components/DetailKit.tsx';
import { Icon } from '../../components/icons.tsx';
import { faceClass, surface } from '../../components/PayCardFace.tsx';
import { StackHead } from '../../components/StackHead.tsx';
import { flyName } from '../../trail.ts';
import { payerFinder, perMonth, slotNote, type StackLedger } from './stack-data.ts';
import { StackRow } from './StackRow.tsx';

/** 一组最多先列几条 */
const FIRST = 5;

/** 一组太长时先列几条，剩下的点一下再展开 */
function Rows({ children }: { children: ReactNode[] }) {
  const [all, setAll] = useState(false);
  const cut = all || children.length <= FIRST + 1 ? children.length : FIRST;
  const box = useRef<HTMLDivElement>(null);
  /** 「再看几条」点完就没了：键盘焦点接到新露出来的第一条上 */
  const expand = () => {
    flushSync(() => setAll(true));
    box.current?.children[FIRST]?.querySelector('button')?.focus({ preventScroll: true });
  };
  return (
    <div className="wk-rows" ref={box}>
      {children.slice(0, cut)}
      {cut < children.length && (
        <button type="button" className="wk-more" onClick={expand}>
          {t('wallet.stack.more', { count: children.length - cut })}
          <Icon name="down" size={12} />
        </button>
      )}
    </div>
  );
}

/** 从这个账户付的订阅：直接扣的在前；经过别的钱包、商城的按那个账户分组，点卡头去看它 */
export function Spending({
  m,
  state,
  today,
  ledger,
  onOpen,
  onOpenMethod,
  onChange,
}: {
  m: PaymentMethod;
  state: AppState;
  today: string;
  ledger: StackLedger;
  onOpen: (s: Subscription) => void;
  onOpenMethod: (id: string) => void;
  /** 更换单个订阅的支付方式；只读时不给 */
  onChange?: (s: Subscription) => void;
}) {
  const base = state.settings.baseCurrency;
  const spending = stackSpending(state.methods, ledger.paths, m.id);
  const payerOf = payerFinder(state, ledger, spending.keys, m.id);
  const total = (keys: readonly string[]) => perMonth(sumTotals(keys.map((k) => ledger.entries.get(k)!.base)), base);
  const rows = (keys: readonly string[]) => (
    <Rows key={keys[0]}>
      {keys.map((k) => {
        const e = ledger.entries.get(k)!;
        return <StackRow key={k} e={e} today={today} payer={payerOf(e)} onOpen={onOpen} onChange={onChange} />;
      })}
    </Rows>
  );
  const group = (n: StackNode): ReactNode => {
    const via = state.methods.find((x) => x.id === n.id)!;
    return (
      <section key={n.id} className="wm-via">
        <button
          type="button"
          className={`sk-card paycard ${faceClass(via)}`}
          style={surface(via)}
          data-fly={flyName('method', via.id)}
          data-snapshot-keep
          onClick={() => onOpenMethod(via.id)}
        >
          <StackHead m={via} note={slotNote(n)} right={n.rel ? <span className="sk-tag">{t(`wallet.stack.${n.rel}`)}</span> : total(n.keys)} />
        </button>
        {n.own.length > 0 && rows(n.own)}
        {n.kids.map(group)}
      </section>
    );
  };
  if (!spending.own.length && !spending.kids.length) return null;
  const count = new Set(spending.keys.map((k) => ledger.entries.get(k)!.sub.id)).size;
  return (
    <Panel title={t('wallet.flow.subs')} aside={[t('wallet.card.subs', { count }), total(spending.keys)].filter(Boolean).join('\n')} className="wm-spend">
      {spending.own.length > 0 && rows(spending.own)}
      {spending.kids.map(group)}
    </Panel>
  );
}
