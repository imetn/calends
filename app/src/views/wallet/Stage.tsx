import '../wallet.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { shortWithin, type Runway } from '../../../../shared/billing.ts';
import { cnDateAuto, money, moneyTick } from '../../../../shared/format.ts';
import { formatTotal, sumTotals, totalNote } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { layerOf, subPocketsOf } from '../../../../shared/payment-chain.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import {
  pathUses,
  STACK_TUCK,
  stackCrowded,
  stackLayout,
  stackOrder,
  stackOrigin,
  stackSources,
  stackSpending,
  type StackBox,
  type StackNode,
} from '../../../../shared/wallet-stack.ts';
import { FxAmount } from '../../components/FxAmount.tsx';
import { Icon } from '../../components/icons.tsx';
import { useWidth } from '../../components/inputs.tsx';
import { MethodMark } from '../../components/marks.tsx';
import { CardFace, faceClass, surface } from '../../components/PayCardFace.tsx';
import { StackHead } from '../../components/StackHead.tsx';
import { flyName } from '../../trail.ts';
import { accountFace, cardHint, monthlyOf, NEED_DAYS, payerFinder, perMonth, shortSoon, slotNote, sourceNote, type StackLedger } from './stack-data.ts';
import { calm, markLit, offsetWithin, playTray, StackMotion, WheelSteps, type CardFlight, type CardSpots, type StackTarget } from './stack-motion.ts';
import { StackRow } from './StackRow.tsx';

/** 光照亮哪一条：一条订阅、一个账户，或钱包里的一项余额 */
type Focus = { row: string } | { acct: string } | { pocket: string };

/** 横着拖这么远换一张 */
const DRAG_STEP = 120;

const flatten = (n: StackNode): StackNode[] => n.kids.flatMap((k) => [k, ...flatten(k)]);

/** 光泽跟着鼠标走，卡片朝鼠标方向轻微倾斜（最多 4°），像拿在手里转一下 */
function tilt(e: PointerEvent<HTMLElement>) {
  if (e.pointerType !== 'mouse') return;
  const el = e.currentTarget;
  const b = el.getBoundingClientRect();
  const px = Math.max(-0.5, Math.min(0.5, (e.clientX - b.left) / b.width - 0.5));
  const py = Math.max(-0.5, Math.min(0.5, (e.clientY - b.top) / b.height - 0.5));
  el.style.setProperty('--mx', `${e.clientX - b.left}px`);
  el.style.setProperty('--my', `${e.clientY - b.top}px`);
  el.style.setProperty('--ry', `${(px * 8).toFixed(2)}deg`);
  el.style.setProperty('--rx', `${(-py * 8).toFixed(2)}deg`);
}
function untilt(e: PointerEvent<HTMLElement>) {
  e.currentTarget.style.setProperty('--rx', '0deg');
  e.currentTarget.style.setProperty('--ry', '0deg');
}

/**
 * 选中一个账户，看它上面和下面都有什么：给它出钱的卡插在后面露出卡头，它付出去的收在下面的托盘里，
 * 其余的卡站在两侧，点一下、滚滚轮或左右拖动换一张。没有连线，关系全靠谁插着谁、谁装着谁。
 * 结构与几何见 shared/wallet-stack.ts，移动见 stack-motion.ts。
 */
export function Stage({
  state,
  today,
  ledger,
  live,
  runways,
  selected,
  onSelect,
  onOpenMethod,
  onOpenSub,
  onChange,
  onBind,
  onTopup,
  exporting,
  flight,
}: {
  state: AppState;
  today: string;
  ledger: StackLedger;
  live: Subscription[];
  runways: Map<string, Runway>;
  selected: string;
  onSelect: (id: string) => void;
  /** 打开账户详情 */
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  /** 更换单个订阅的支付方式；只读时不给 */
  onChange?: (s: Subscription) => void;
  /** 去绑定扣款来源；只读时不给 */
  onBind?: (m: PaymentMethod) => void;
  onTopup?: (m: PaymentMethod, current: number) => void;
  /** 复制成图片时直接摆好，不带操作 */
  exporting?: boolean;
  /** 从总览收回来时，从各张卡刚才的位置飞过来 */
  flight?: CardFlight;
}) {
  const base = state.settings.baseCurrency;
  const [host, W] = useWidth();
  const [motion] = useState(() => new StackMotion());
  const byId = useMemo(() => new Map(state.methods.map((m) => [m.id, m])), [state.methods]);
  const accounts = useMemo(() => stackOrder(state.methods), [state.methods]);
  const sources = useMemo(() => stackSources(state.methods, ledger.paths, selected), [state.methods, ledger, selected]);
  const spending = useMemo(() => stackSpending(state.methods, ledger.paths, selected), [state.methods, ledger, selected]);
  const self = byId.get(selected)!;
  const pockets = subPocketsOf(state.methods, selected);
  const unbound = !sources.kids.length && layerOf(self) !== 'fund' && !runways.has(selected) && !pockets.length;
  const layout = useMemo(
    () =>
      W
        ? stackLayout({
            width: W,
            order: accounts.map((m) => m.id),
            selected,
            sources,
            below: new Set(flatten(spending).map((n) => n.id)),
            slot: unbound,
          })
        : null,
    [W, accounts, selected, sources, spending, unbound],
  );
  // 刚离开中间的那张卡还留着完整卡面，淡出时不会突然变空
  const [recent, setRecent] = useState([selected, selected]);
  if (recent[0] !== selected) setRecent([selected, recent[0]]);

  /* ---------- 摆位 ---------- */
  const drawn = useRef<{ selected?: string; width?: number; tray: number }>({ tray: 0 });
  useLayoutEffect(() => {
    const el = host.current;
    if (!el || !layout) return;
    const place = (jump: boolean, from?: CardSpots) => {
      const targets = new Map<string, StackTarget>();
      for (const b of layout.boxes.values()) {
        const shown = !b.hidden;
        const box: StackTarget = {
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          o: shown ? 1 : 0,
          wait: b.mode === 'source' ? 40 * b.level : 0,
          side: b.side,
          follow: b.mode === 'rail' ? 1 : b.mode === 'center' ? 0.6 : 0,
        };
        targets.set(b.id, box);
      }
      el.querySelectorAll<HTMLElement>('[data-slot]').forEach((slot) => {
        targets.set(slot.dataset.slot!, { ...offsetWithin(slot, el), o: 1, wait: 90, follow: 0 });
      });
      if (from) {
        const at = el.getBoundingClientRect();
        for (const [id, to] of targets) {
          const r = from.get(id);
          // 只借位置，大小直接用新站位的，飞的途中文字不会挤在一起
          const spot = r ? { x: r.left - at.left + (r.width - to.w) / 2, y: r.top - at.top } : { o: 0 };
          targets.set(id, { ...to, ...spot, side: undefined });
        }
      }
      motion.place(el, targets, jump);
    };
    const was = drawn.current;
    const first = was.selected === undefined || was.width !== W;
    const changed = was.selected !== selected;
    const from = was.selected === undefined ? flight?.take() : undefined;
    if (from) {
      // 在总览里往下翻过时先回到舞台，再从卡刚才的位置飞过来
      if (el.getBoundingClientRect().top < 0) el.closest('.wk')?.scrollIntoView({ block: 'start', behavior: 'instant' });
      place(true, from);
      place(false);
      playTray(el, 0);
    } else place(first || exporting || calm());
    if (changed && !first && !exporting && !calm()) playTray(el, was.tray);
    const tray = el.querySelector<HTMLElement>('.wk-tray')!;
    drawn.current = { selected, width: W, tray: tray.offsetHeight };
    if (exporting || typeof ResizeObserver === 'undefined') return;
    // 字体就绪、展开更多时托盘里的卡位会挪动，卡跟过去
    let seen = tray.offsetHeight;
    const ro = new ResizeObserver(() => {
      if (tray.offsetHeight === seen) return;
      seen = tray.offsetHeight;
      drawn.current.tray = seen;
      place(calm());
    });
    ro.observe(el.querySelector('.wk-groups')!);
    return () => ro.disconnect();
  }, [host, layout, motion, selected, W, exporting, flight, state]);
  useEffect(() => () => motion.stop(), [motion]);

  /* ---------- 指着一处，亮出整条链路 ---------- */
  const light = (focus: Focus | null) => {
    const el = host.current;
    if (!el) return;
    const on = focus
      ? ledger.paths.filter((p) =>
          'row' in focus ? p.key === focus.row : pathUses(p, selected) && ('pocket' in focus ? stackOrigin(p) === focus.pocket : pathUses(p, focus.acct)),
        )
      : [];
    markLit(el, on);
  };
  const focusAt = (target: EventTarget): Focus | null => {
    const find = (sel: string) => (target as Element).closest<HTMLElement>(sel);
    const pocket = find('[data-pocket]');
    if (pocket) return { pocket: pocket.dataset.pocket! };
    const row = find('[data-row]');
    if (row) return { row: row.dataset.row! };
    const acct = find('.wk-acct.source');
    return acct ? { acct: acct.dataset.acct! } : null;
  };

  /* ---------- 换一张：点、拖、滚轮、方向键 ---------- */
  const drag = useRef<{ x: number; step: number; on: boolean } | null>(null);
  const dragged = useRef(false);
  const turn = (by: number) => {
    const at = accounts.findIndex((m) => m.id === selected);
    const next = accounts[(at + by + accounts.length) % accounts.length];
    if (next && next.id !== selected) onSelect(next.id);
  };
  const latest = useRef(turn);
  useEffect(() => {
    latest.current = turn;
  });
  useEffect(() => {
    const el = host.current;
    if (!el || exporting) return;
    const steps = new WheelSteps();
    let paging = -Infinity;
    let rest = 0;
    const onDeck = (e: WheelEvent) => el.contains(e.target as Node) && !(e.target as Element).closest('.wk-tray');
    const onWheel = (e: WheelEvent) => {
      const across = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (e.ctrlKey) return;
      if (!across) {
        // 竖着滚：指针在卡片这一排上、而且这一排整个在屏幕里才换卡；托盘上照常滚页面，正滚着页面时路过卡片也不抢
        const card = el.querySelector('.wk-acct.center')?.getBoundingClientRect();
        const whole = card && el.getBoundingClientRect().top > 40 && card.bottom < innerHeight;
        if (!onDeck(e) || !whole || e.timeStamp - paging < 250) {
          paging = e.timeStamp;
          return;
        }
      }
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 34 : e.deltaMode === 2 ? innerHeight : 1;
      const by = steps.push((across ? e.deltaX : e.deltaY) * unit, e.timeStamp);
      if (by) latest.current(by);
      if (calm()) return;
      motion.drag(-steps.pull * 40);
      clearTimeout(rest);
      rest = window.setTimeout(() => motion.drag(0), 140);
    };
    const onPage = (e: WheelEvent) => {
      if (!onDeck(e)) paging = e.timeStamp;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('wheel', onPage, { passive: true });
    return () => {
      clearTimeout(rest);
      el.removeEventListener('wheel', onWheel);
      window.removeEventListener('wheel', onPage);
    };
  }, [host, motion, exporting]);
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    dragged.current = false;
    if (e.button || (e.target as Element).closest('.wk-tray')) return;
    drag.current = { x: e.clientX, step: 0, on: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.on) {
      if (Math.abs(dx) < 7) return;
      d.on = dragged.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    const step = -Math.round(dx / DRAG_STEP);
    if (!calm()) motion.drag((dx + step * DRAG_STEP) * 0.55);
    if (step === d.step) return;
    turn(step - d.step);
    d.step = step;
  };
  const onDrop = () => {
    if (drag.current?.on) motion.drag(0);
    drag.current = null;
  };
  // 用方向键换卡时焦点跟到新选中的卡上；要等它挪到中间、能聚焦了再给
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    host.current?.querySelector<HTMLElement>('[data-acct].center > button')?.focus({ preventScroll: true });
  }, [host, selected]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape' && host.current?.hasAttribute('data-lit')) return light(null);
    if (!e.key.startsWith('Arrow') || !(e.target as Element).closest('[data-acct]')) return;
    const side = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const next = e.key === 'ArrowUp' ? sources.kids[0]?.id : e.key === 'ArrowDown' ? spending.kids[0]?.id : undefined;
    if (side) turn(side);
    else if (next) onSelect(next);
    else return;
    refocus.current = true;
    e.preventDefault();
  };

  /* ---------- 写什么 ---------- */
  const sumOf = (keys: readonly string[]) => perMonth(sumTotals(keys.map((k) => ledger.entries.get(k)!.base)), base);
  const relation = (n: StackNode) => (n.rel ? <span className="sk-tag">{t(`wallet.stack.${n.rel}`)}</span> : sumOf(n.keys));
  const payerOf = payerFinder(state, ledger, spending.keys, selected);
  const total = sumTotals(spending.keys.map((k) => ledger.entries.get(k)!.base));
  const share =
    !total.incomplete && !ledger.total.incomplete && ledger.total.value > 0 && total.value > 0 ? (total.value / ledger.total.value) * 100 : undefined;
  const alert = [selected, ...pockets.map((p) => p.id)].map((id) => runways.get(id)).find((r) => shortSoon(r, today));
  const need = alert ? shortWithin(alert, today, NEED_DAYS) : 0;
  const subs = new Set(spending.keys.map((k) => ledger.entries.get(k)!.sub.id)).size;
  const nodes = new Map([...flatten(spending), ...flatten(sources)].map((n) => [n.id, n]));
  const claimed = new Set<string>();

  const rowsOf = (keys: readonly string[]) => (
    <div className="wk-rows" key={keys[0]}>
      {keys.map((k) => {
        const e = ledger.entries.get(k)!;
        return <StackRow key={k} e={e} today={today} payer={payerOf(e)} onOpen={onOpenSub} onChange={exporting ? undefined : onChange} />;
      })}
    </div>
  );
  const group = (n: StackNode): ReactNode => {
    const m = byId.get(n.id)!;
    // 这个账户已经插在后面当来源时，托盘里只留一个不动的卡头
    const fixed = layout!.boxes.has(n.id) || claimed.has(n.id);
    claimed.add(n.id);
    return (
      <section key={n.id} className={`wk-group ${n.rel ?? ''}`}>
        {fixed ? (
          <button type="button" className={`wk-slot sk-card paycard ${faceClass(m)}`} style={surface(m)} data-snapshot-keep onClick={() => onSelect(n.id)}>
            <StackHead m={m} note={slotNote(n)} right={relation(n)} />
          </button>
        ) : (
          <div className="wk-slot" data-slot={n.id} />
        )}
        {(n.own.length > 0 || n.kids.length > 0) && (
          <div className="wk-paper">
            {n.own.length > 0 && rowsOf(n.own)}
            {n.kids.map(group)}
          </div>
        )}
      </section>
    );
  };

  const card = (m: PaymentMethod) => {
    const box: StackBox | undefined = layout?.boxes.get(m.id);
    const n = nodes.get(m.id);
    const mode = box?.mode ?? 'below';
    const full = recent.includes(m.id);
    const face = accountFace(state, ledger, live, today, m, runways);
    const r = runways.get(m.id);
    const own = m.id === selected ? pockets : full ? subPocketsOf(state.methods, m.id) : [];
    const value = r ? r.current : face.monthly.incomplete ? NaN : face.monthly.value * -1;
    const strip = mode === 'source' || mode === 'below';
    const act = () => {
      if (dragged.current) return;
      if (m.id !== selected) onSelect(m.id);
      else onOpenMethod(m.id);
    };
    return (
      <div
        key={m.id}
        data-acct={m.id}
        className={`wk-acct ${mode} ${box?.sliver ? 'sliver' : ''} ${box?.side === -1 ? 'left' : ''}`}
        style={{ zIndex: box?.z ?? 24 }}
        inert={box?.hidden || undefined}
      >
        <button
          type="button"
          className={`wk-face paycard ${mode === 'center' ? 'front' : ''} ${faceClass(m)}`}
          style={surface(m)}
          aria-current={m.id === selected || undefined}
          aria-label={[m.name, n?.rel ? t(`wallet.stack.${n.rel}`) : '', formatTotal(r ? r.partial.current : face.monthly, m.currency)]
            .filter(Boolean)
            .join(', ')}
          title={box?.sliver ? m.name : undefined}
          data-snapshot-keep
          data-fly={flyName('method', m.id)}
          onClick={act}
          onPointerMove={mode === 'center' ? tilt : undefined}
          onPointerLeave={untilt}
        >
          {full && layout && (
            <span
              className={`wk-full ${own.length ? 'has-pockets' : ''}`}
              style={{ width: layout.cardW, height: layout.cardH }}
              aria-hidden={mode !== 'center'}
            >
              <Face m={m} face={face} r={r} today={today} />
            </span>
          )}
          <i className="wk-shine" aria-hidden="true" />
          <span className="wk-mini" aria-hidden={mode === 'center'}>
            <StackHead
              m={m}
              note={strip && n ? (mode === 'source' ? sourceNote(n, ledger, state.methods) : slotNote(n)) : undefined}
              right={strip && n ? relation(n) : undefined}
            />
            {mode === 'rail' && (
              <span className="wk-value">
                <b className="amt">
                  {Number.isFinite(value) ? money(value, m.currency, { compact: true }) : formatTotal(r ? r.partial.current : face.monthly, m.currency)}
                </b>
                <b className="tick">{moneyTick(value, m.currency)}</b>
              </span>
            )}
          </span>
          {shortSoon(r, today) && mode === 'rail' && <i className="wk-dot" />}
        </button>
        {own.length > 0 && (
          <div className="wk-pockets" aria-hidden={mode !== 'center'} inert={mode !== 'center' || undefined}>
            {own.slice(0, own.length > 4 ? 3 : 4).map((p) => {
              const pr = runways.get(p.id);
              const low = !!shortSoon(pr, today);
              const out = monthlyOf(
                state,
                ledger,
                ledger.paths.filter((x) => stackOrigin(x) === p.id).map((x) => x.key),
                today,
                p.currency,
              );
              return (
                <button key={p.id} type="button" className="wk-pocket" data-pocket={p.id} data-snapshot-keep onClick={() => onOpenMethod(p.id)}>
                  <small>{p.name}</small>
                  <b className={low ? 'short' : undefined}>
                    {pr
                      ? formatTotal(pr.partial.current, p.currency, { compact: true })
                      : out.value > 0 || out.incomplete
                        ? formatTotal(out, p.currency, { direction: -1, compact: true })
                        : '—'}
                  </b>
                </button>
              );
            })}
            {own.length > 4 && (
              <button type="button" className="wk-pocket more" onClick={() => onOpenMethod(m.id)}>
                +{own.length - 3}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const crowded = !exporting && W > 0 && stackCrowded(W, accounts.length);
  const lone = spending.kids.length === 0;
  return (
    <>
      {crowded && <Index accounts={accounts} selected={selected} runways={runways} today={today} onSelect={onSelect} />}
      <div
        className={`wk-stage ${layout?.tall ? 'tall' : ''}`}
        ref={host}
        role="group"
        aria-label={t('wallet.sheet.chain')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onDrop}
        onPointerCancel={onDrop}
        onPointerOver={(e) => e.pointerType === 'mouse' && !drag.current?.on && light(focusAt(e.target))}
        onPointerLeave={() => light(null)}
        onFocus={(e) => e.target.matches(':focus-visible') && light(focusAt(e.target))}
        onBlur={() => light(null)}
        onKeyDown={onKeyDown}
        onClickCapture={(e) => {
          if (!dragged.current) return;
          dragged.current = false;
          e.stopPropagation();
          e.preventDefault();
        }}
      >
        {layout && (
          <>
            {unbound ? (
              <button
                type="button"
                className="wk-unbound"
                style={{ left: (W - layout.cardW) / 2 + 12, top: layout.top - 52, width: layout.cardW - 24, height: 74 }}
                disabled={!onBind || exporting}
                onClick={() => onBind?.(self)}
              >
                <Icon name="link" size={14} />
                {t(onBind ? 'wallet.sheet.bindSource' : 'wallet.layer.unbound')}
              </button>
            ) : (
              !sources.kids.length && (
                <p className="wk-cap" style={{ top: layout.top - 34 }}>
                  {t('wallet.stack.origin')}
                </p>
              )
            )}
            {accounts.map(card)}
            <div className="wk-tray" style={{ marginTop: layout.top + layout.cardH - STACK_TUCK }}>
              <div className="wk-sum" aria-live="polite">
                <span className="wk-sum-l">
                  <b>
                    <FxAmount total={total} direction={-1} ccy={base} />
                    <small>/{t('report.per.month')}</small>
                  </b>
                  <small>
                    <span>{t('wallet.card.subs', { count: subs })}</span>
                    {share != null && <span>{t('wallet.flow.share', { pct: share < 1 ? '<1' : Math.round(share) })}</span>}
                    {total.incomplete && <span>{totalNote(total)}</span>}
                  </small>
                </span>
                <span className="wk-sum-r">
                  {alert && (
                    <span className="short">
                      {need > 0
                        ? t('wallet.flow.need', { amount: money(need, alert.method.currency, { compact: true }) })
                        : t('wallet.flow.short', { date: cnDateAuto(alert.shortfall!.date, today) })}
                    </span>
                  )}
                  {!exporting && alert && onTopup && (
                    <button type="button" className="wk-act primary" onClick={() => onTopup(alert.method, alert.current)}>
                      {t('wallet.topup.modeAdd')}
                    </button>
                  )}
                  {!exporting && (
                    <button type="button" className="wk-act" onClick={() => onOpenMethod(selected)}>
                      {t('detail.tab.details')}
                    </button>
                  )}
                </span>
              </div>
              <div
                className="wk-groups"
                key={selected}
                data-n={Number(spending.own.length > 0) + spending.kids.length}
                data-long={(lone && spending.own.length > 5) || undefined}
              >
                {spending.own.length > 0 && (
                  <section className="wk-group direct">
                    <div className="wk-paper">
                      {!lone && (
                        <div className="wk-direct">
                          <b>{t('wallet.stack.direct')}</b>
                          <span>{sumOf(spending.own)}</span>
                        </div>
                      )}
                      {rowsOf(spending.own)}
                    </div>
                  </section>
                )}
                {spending.kids.map(group)}
                {!spending.own.length && !spending.kids.length && <p className="wk-none">{t('wallet.stack.none')}</p>}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}

/** 设了余额的账户主数字是余额，右下是每月扣多少、还能扣几期；没有余额的主数字是每月支出 */
function Face({ m, face, r, today }: { m: PaymentMethod; face: ReturnType<typeof accountFace>; r?: Runway; today: string }) {
  const balance = r?.partial.current;
  const drain = r && r.monthlyDrain > 0 ? r.partial.monthlyDrain : undefined;
  const subs = t('wallet.card.subs', { count: face.count });
  return (
    <CardFace
      m={m}
      label={balance ? t('wallet.card.balance') : t(face.pays ? 'wallet.card.monthlySpend' : 'wallet.sheet.monthlyThrough')}
      value={balance ? <FxAmount plain total={balance} ccy={m.currency} /> : <FxAmount total={face.monthly} direction={-1} ccy={m.currency} />}
      right={drain ? t('wallet.runway.drain', { amount: formatTotal(drain, m.currency, { direction: -1, compact: true }) }) : subs}
      rightSub={!balance && face.monthly.incomplete ? totalNote(face.monthly) : drain ? subs : cardHint(m, r, today)}
    />
  );
}

/** 两侧摆不下全部账户时，上面一排图标直接跳过去 */
function Index({
  accounts,
  selected,
  runways,
  today,
  onSelect,
}: {
  accounts: PaymentMethod[];
  selected: string;
  runways: ReadonlyMap<string, Runway>;
  today: string;
  onSelect: (id: string) => void;
}) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = box.current;
    const on = el?.querySelector<HTMLElement>('[aria-current]');
    if (el && on) el.scrollTo({ left: on.offsetLeft - (el.clientWidth - on.offsetWidth) / 2, behavior: calm() ? 'instant' : 'smooth' });
  }, [selected]);
  return (
    <nav className="wk-index" ref={box} aria-label={t('wallet.title')}>
      {accounts.map((m) => (
        <button key={m.id} type="button" title={m.name} aria-label={m.name} aria-current={m.id === selected || undefined} onClick={() => onSelect(m.id)}>
          <MethodMark m={m} size={40} />
          {shortSoon(runways.get(m.id), today) && <i className="wk-dot" />}
        </button>
      ))}
    </nav>
  );
}
