import '../wallet.css';
import { Fragment, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { shortWithin, type Runway } from '../../../../shared/billing.ts';
import { cnDateAuto, money } from '../../../../shared/format.ts';
import { formatTotal, sumTotals } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { methodLabel } from '../../../../shared/payment-chain.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { pathUses, stackMap, type StackLane } from '../../../../shared/wallet-stack.ts';
import { Icon } from '../../components/icons.tsx';
import { MethodMark, SubIcon } from '../../components/marks.tsx';
import { faceClass, surface } from '../../components/PayCardFace.tsx';
import { StackHead } from '../../components/StackHead.tsx';
import { accountIds, NEED_DAYS, shortSoon, type StackEntry, type StackLedger } from './stack-data.ts';
import { markLit, playSpread, type CardFlight } from './stack-motion.ts';
import { EntryPrice } from './StackRow.tsx';

/**
 * 总览：全部订阅和卡的关系铺在一页上。每个出钱的账户一组，它付的订阅挂在下面，
 * 途经的钱包和商城写成一行；每条订阅只出现一次。点任意一张卡回到单张，看它的上下游。
 */
export function WalletMap({
  state,
  today,
  ledger,
  runways,
  onSelect,
  onOpenSub,
  flight,
}: {
  state: AppState;
  today: string;
  ledger: StackLedger;
  runways: Map<string, Runway>;
  onSelect: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  /** 从单张切过来时，从各张卡刚才的位置飞过来 */
  flight?: CardFlight;
}) {
  const host = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(state.methods.map((m) => [m.id, m])), [state.methods]);
  const { lanes, idle } = useMemo(() => stackMap(state.methods, ledger.paths), [state.methods, ledger]);
  useLayoutEffect(() => {
    const from = flight?.take();
    if (host.current && from) playSpread(host.current, from);
  }, [flight]);

  /** 指着一条订阅，只亮它走过的那几处；指着一张卡，亮出它在各组里经手的全部订阅 */
  const light = (target: EventTarget | null) => {
    const el = host.current;
    if (!el) return;
    const at = (target as Element | null)?.closest<HTMLElement>('[data-row], [data-acct]');
    const { row, acct } = at?.dataset ?? {};
    markLit(
      el,
      ledger.paths.filter((p) => (row ? p.key === row : !!acct && pathUses(p, acct))),
    );
    if (!row) return;
    const lane = at!.closest('.wk-lane')!;
    const chain = at!.closest('.wk-chain');
    el.querySelectorAll('[data-acct][data-hit]').forEach((x) => {
      const near = x.closest('.wk-chain');
      x.toggleAttribute('data-hit', near ? near === chain : lane.contains(x));
    });
  };

  const base = state.settings.baseCurrency;
  const sumOf = (keys: readonly string[]) => {
    const total = sumTotals(keys.map((k) => ledger.entries.get(k)!.base));
    return total.incomplete || total.value > 0 ? `${formatTotal(total, base, { direction: -1, compact: true })}/${t('report.per.month')}` : '';
  };
  /** 快不够时写要补多少，有余额的写余额，其余写几个订阅 */
  const noteOf = (lane: StackLane, m: PaymentMethod): ReactNode => {
    const low = [...accountIds(state.methods, m)].map((id) => runways.get(id)).find((r) => shortSoon(r, today));
    const need = low ? shortWithin(low, today, NEED_DAYS) : 0;
    const r = runways.get(lane.id);
    if (low) {
      const text =
        need > 0
          ? t('wallet.flow.need', { amount: money(need, low.method.currency, { compact: true }) })
          : t('wallet.flow.short', { date: cnDateAuto(low.shortfall!.date, today) });
      return <b title={text}>{text}</b>;
    }
    if (r) return `${t('wallet.card.balance')} ${formatTotal(r.partial.current, m.currency, { compact: true })}`;
    return t('wallet.card.subs', { count: new Set(lane.keys.map((k) => ledger.entries.get(k)!.sub.id)).size });
  };
  /** 下一笔不是直接由这一组的卡付时写明：钱包里的哪项余额，或先用前面账户的余额 */
  const payerOf = (e: StackEntry, lane: string) => {
    const list = e.payers.flatMap((id) => byId.get(id) ?? []);
    if (!list.length || (list.length === 1 && list[0].id === lane)) return undefined;
    const own = list.every((m) => m.parentId === lane);
    const name = list.map((m) => (m.parentId && m.parentId !== lane ? methodLabel(state.methods, m) : m.name)).join(' + ');
    return own ? name : t('wallet.card.from', { name });
  };
  const line = (k: string, lane: string) => {
    const e = ledger.entries.get(k)!;
    const payer = payerOf(e, lane);
    return (
      <button key={k} type="button" className="wk-row wk-line" data-row={k} data-snapshot-keep onClick={() => onOpenSub(e.sub)}>
        <SubIcon sub={e.sub} size={24} />
        <span className="wk-line-name">
          <b>{e.sub.name}</b>
          {e.short && <small className="short">{t('wallet.card.low')}</small>}
          {payer && <small>{payer}</small>}
        </span>
        <EntryPrice e={e} today={today} />
      </button>
    );
  };
  return (
    <div
      className="wk-map"
      ref={host}
      role="group"
      aria-label={t('wallet.view.all')}
      onPointerOver={(e) => e.pointerType === 'mouse' && light(e.target)}
      onPointerLeave={() => light(null)}
      onFocus={(e) => e.target.matches(':focus-visible') && light(e.target)}
      onBlur={() => light(null)}
    >
      {lanes.map((lane) => {
        const m = byId.get(lane.id)!;
        return (
          <section key={lane.id} className="wk-lane">
            <button
              type="button"
              className={`sk-card paycard ${faceClass(m)}`}
              style={surface(m)}
              data-acct={lane.id}
              data-snapshot-keep
              onClick={() => onSelect(lane.id)}
            >
              <StackHead m={m} note={noteOf(lane, m)} right={sumOf(lane.keys)} />
            </button>
            <div className="wk-paper">
              {lane.chains.map(({ via, keys }) => (
                <div key={via.join(' ')} className="wk-chain">
                  {via.length > 0 && (
                    <div className="wk-via">
                      {via.map((id, i) => (
                        <Fragment key={id}>
                          {i > 0 && <Icon name="right" size={10} />}
                          <button type="button" data-acct={id} data-snapshot-keep onClick={() => onSelect(id)}>
                            <MethodMark m={byId.get(id)!} size={18} flag={false} />
                            <span>{byId.get(id)!.name}</span>
                          </button>
                        </Fragment>
                      ))}
                    </div>
                  )}
                  {keys.map((k) => line(k, lane.id))}
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {idle.length > 0 && (
        <section className="wk-lane wk-idle">
          <p>{t('wallet.view.idle')}</p>
          {idle.map((id) => {
            const m = byId.get(id)!;
            return (
              <button key={id} type="button" data-acct={id} data-snapshot-keep onClick={() => onSelect(id)}>
                <MethodMark m={m} size={28} />
                <span>{m.name}</span>
              </button>
            );
          })}
        </section>
      )}
    </div>
  );
}
