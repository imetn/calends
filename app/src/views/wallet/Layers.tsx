import '../wallet.css';
import { closestCenter, DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, rectSortingStrategy, SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import type { Runway } from '../../../../shared/billing.ts';
import { formatTotal, totalNote, type FxTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { isCreditPool, methodWithLast4, stopLabel, subPocketsOf, unbreakable, type LayerLink } from '../../../../shared/payment-chain.ts';
import type { MethodLayer, PaymentMethod } from '../../../../shared/types.ts';
import { base } from '../../base.ts';
import { FxAmount } from '../../components/FxAmount.tsx';
import { Icon } from '../../components/icons.tsx';
import { FlagImg, MethodMark } from '../../components/marks.tsx';
import { faceClass } from '../../components/PayCardFace.tsx';
import { IconButton } from '../../components/ui.tsx';
import { brandOf, KIND_BG, methodLogo, methodRegion } from '../../derive.ts';

/** 一个账户在卡面上要写的数 */
export interface AccountStat {
  /** 每月从这里出去或经过这里的钱 */
  monthly: FxTotal;
  /** 用到它的订阅数 */
  count: number;
  /** 钱全是从它自己出的；否则只是经手 */
  pays: boolean;
}

/** 一层账户：标题、说明、只加到这一层的按钮，下面的卡片在层内拖动排序 */
export function Shelf({
  layer,
  ids,
  bare,
  onAdd,
  onReorder,
  children,
}: {
  layer: MethodLayer;
  ids: string[];
  /** 账本里只有一层资金账户时不写标题，与直接刷卡的账本一样干净 */
  bare?: boolean;
  onAdd?: () => void;
  /** 只读时不给 */
  onReorder?: (ids: string[]) => void;
  children: ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  // 鼠标拖 6px 才算拖动，单击仍是打开；触屏长按 250ms 再拖，不影响滚动
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <section className="shelf" data-layer={layer}>
      {!bare && (
        <header className="shelf-h">
          <h2>{t(`wallet.layer.${layer}`)}</h2>
          <span className="shelf-n">{ids.length}</span>
          <p>{t(`wallet.layer.${layer}Note`)}</p>
          {onAdd && (
            <IconButton
              onClick={onAdd}
              title={t('wallet.layer.add', { layer: t(`wallet.layer.${layer}`) })}
              aria-label={t('wallet.layer.add', { layer: t(`wallet.layer.${layer}`) })}
            >
              <Icon name="plus" />
            </IconButton>
          )}
        </header>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={() => setDragging(true)}
        onDragCancel={() => setDragging(false)}
        onDragEnd={(e: DragEndEvent) => {
          setDragging(false);
          const from = ids.indexOf(String(e.active.id));
          const to = e.over ? ids.indexOf(String(e.over.id)) : -1;
          if (from >= 0 && to >= 0 && from !== to) onReorder?.(arrayMove(ids, from, to));
        }}
      >
        <SortableContext items={ids} strategy={rectSortingStrategy} disabled={!onReorder}>
          <div className={`wallet-grid ${layer === 'fund' ? '' : `tiles ${layer}`} ${dragging ? 'dragging' : ''}`}>{children}</div>
        </SortableContext>
      </DndContext>
    </section>
  );
}

/** 拖动排序使用独立的 translate 属性，与卡片自己的倾斜、悬浮动效互不干扰 */
function useSortTile(id: string) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id }) as ReturnType<
    typeof useSortable
  > & { setActivatorNodeRef?: (el: HTMLElement | null) => void };
  return {
    setNode: setNodeRef,
    setActivator: setActivatorNodeRef,
    attributes: attributes as unknown as Record<string, unknown>,
    listeners: listeners as Record<string, unknown> | undefined,
    isDragging,
    style: {
      translate: transform ? `${transform.x}px ${transform.y}px` : undefined,
      '--sort-t': transition ? transition.replace('transform', 'translate') : 'translate 0s',
    } as CSSProperties,
  };
}

/** 光泽跟着鼠标走，卡片朝鼠标方向轻微倾斜（最多 4°），像拿在手里转一下 */
const tilt = {
  onMouseMove: (e: MouseEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const b = el.getBoundingClientRect();
    const px = Math.max(-0.5, Math.min(0.5, (e.clientX - b.left) / b.width - 0.5));
    const py = Math.max(-0.5, Math.min(0.5, (e.clientY - b.top) / b.height - 0.5));
    el.style.setProperty('--mx', `${e.clientX - b.left}px`);
    el.style.setProperty('--my', `${e.clientY - b.top}px`);
    el.style.setProperty('--ry', `${(px * 8).toFixed(2)}deg`);
    el.style.setProperty('--rx', `${(-py * 8).toFixed(2)}deg`);
  },
  onMouseLeave: (e: MouseEvent<HTMLElement>) => {
    e.currentTarget.style.setProperty('--rx', '0deg');
    e.currentTarget.style.setProperty('--ry', '0deg');
  },
};

/** 悬停一个账户时，绑着它和它绑着的一起联动高亮，其余柔和退隐 */
export interface TileTrace {
  related: boolean;
  active?: boolean;
  dimmed?: boolean;
  hoveredId?: string | null;
  onHover: (id: string | null) => void;
}
const hoverProps = (id: string, trace: TileTrace) => ({
  onPointerEnter: (e: { pointerType: string }) => e.pointerType !== 'touch' && trace.onHover(id),
  onPointerLeave: () => trace.onHover(null),
});

/** 资金账户：一张实体卡 */
export function FundCard({ m, trace, onOpen, children }: { m: PaymentMethod; trace: TileTrace; onOpen: () => void; children: ReactNode }) {
  const { setNode, ...sort } = useSortTile(m.id);
  return (
    <div className={`card-slot ${trace.dimmed ? 'dim' : ''}`} {...hoverProps(m.id, trace)}>
      <button
        ref={setNode as (el: HTMLButtonElement | null) => void}
        {...sort.attributes}
        {...sort.listeners}
        className={`paycard ${faceClass(m)} ${sort.isDragging ? 'lifted' : ''} ${trace.related ? 'related' : ''} ${trace.active ? 'tracing' : ''}`}
        style={{ '--card-bg': m.color || KIND_BG[m.kind], ...sort.style } as CSSProperties}
        onClick={onOpen}
        onMouseMove={(e) => !sort.isDragging && tilt.onMouseMove(e)}
        onMouseLeave={tilt.onMouseLeave}
      >
        {children}
      </button>
    </div>
  );
}

function Foot({ m, stat }: { m: PaymentMethod; stat: AccountStat }) {
  if (!stat.count) return <div className="tile-foot idle">{t('wallet.flow.idle')}</div>;
  return (
    <div className="tile-foot">
      <span className="tile-amt">
        {!stat.pays && <small>{t('wallet.flow.through')}</small>}
        <FxAmount total={stat.monthly} direction={-1} ccy={m.currency} />
        <small>/{t('report.per.month')}</small>
      </span>
      <small>{stat.monthly.incomplete ? totalNote(stat.monthly) : t('wallet.card.subs', { count: stat.count })}</small>
    </div>
  );
}

/** 余额一行：名称、现在多少、够不够 */
function BalanceRow({ name, m, r, hint, onOpen }: { name: string; m: PaymentMethod; r?: Runway; hint?: string; onOpen: () => void }) {
  const short = !!r?.shortfall;
  return (
    <button type="button" className="tile-bal" onClick={onOpen}>
      <span>{name}</span>
      <span>
        {hint && <small className={short ? 'short' : undefined}>{hint}</small>}
        {r ? (
          <b>{formatTotal(r.partial.current, m.currency, { compact: true })}</b>
        ) : (
          <small>{t(isCreditPool(m) ? 'wallet.pocket.roleCredit' : 'wallet.card.noBalance')}</small>
        )}
      </span>
    </button>
  );
}

interface TileProps {
  m: PaymentMethod;
  methods: PaymentMethod[];
  links: LayerLink<PaymentMethod>[];
  stat: AccountStat;
  runways: ReadonlyMap<string, Runway>;
  /** 余额旁的小字：还能扣几期、不足 */
  hintOf: (m: PaymentMethod) => string | undefined;
  trace: TileTrace;
  onOpen: (id: string) => void;
  /** 去绑定来源；只读时不给 */
  onBind?: () => void;
}

const MAX_LINKS = 3;

/** 支付钱包：绑着的卡插在里面露出上沿，钱包自己的余额写在外面 */
export function WalletTile({ m, methods, links, stat, runways, hintOf, trace, onOpen, onBind }: TileProps) {
  const { setNode, setActivator, ...sort } = useSortTile(m.id);
  const pockets = subPocketsOf(methods, m.id);
  const own = runways.get(m.id);
  const logo = methodLogo(m);
  const empty = !links.length && !pockets.length && !own;
  const subHover = (id: string) => ({
    onPointerEnter: (e: { pointerType: string }) => e.pointerType !== 'touch' && trace.onHover(id),
    onPointerLeave: (e: { pointerType: string }) => e.pointerType !== 'touch' && trace.onHover(m.id),
  });
  return (
    <div ref={setNode} className={`tile-slot ${sort.isDragging ? 'lifted' : ''}`} style={sort.style} {...hoverProps(m.id, trace)}>
      <div
        className={`pouch ${brandOf(m) ?? ''} ${sort.isDragging ? 'lifted' : ''} ${trace.related ? 'related' : ''} ${trace.active ? 'tracing' : ''} ${trace.dimmed ? 'dim' : ''}`}
        style={{ '--card-bg': m.color || KIND_BG[m.kind] } as CSSProperties}
      >
        {links.slice(0, MAX_LINKS).map(({ stop }) => {
          const matched = !!trace.hoveredId && (trace.hoveredId === stop.method.id || trace.hoveredId === stop.pocket?.id);
          return (
            <button
              key={stopLabel(stop)}
              type="button"
              className={`pouch-card ${faceClass(stop.method)} ${matched ? 'peek' : ''}`}
              style={{ '--card-bg': stop.method.color || KIND_BG[stop.method.kind] } as CSSProperties}
              title={t('wallet.card.from', { name: stopLabel(stop) })}
              onClick={() => onOpen(stop.pocket?.id ?? stop.method.id)}
              {...subHover(stop.method.id)}
            >
              <MethodMark m={stop.method} size={20} flag={false} />
              <span>{stop.pocket ? stopLabel(stop) : stop.method.name}</span>
              {!stop.pocket && stop.method.last4 && <small>•••• {stop.method.last4}</small>}
            </button>
          );
        })}
        {empty && (
          <button type="button" className="pouch-card none" disabled={!onBind} onClick={onBind}>
            {t('wallet.layer.unbound')}
          </button>
        )}
        <div className="pouch-body">
          <button
            ref={setActivator as (el: HTMLButtonElement | null) => void}
            type="button"
            className="tile-hit"
            aria-label={m.name}
            {...sort.attributes}
            {...sort.listeners}
            onClick={() => onOpen(m.id)}
          />
          <div className="tile-top">
            {logo && <img className="tile-logo" src={base(logo)} alt="" />}
            <b>{unbreakable(m.name)}</b>
            <span className="tile-ccy">{links.length > MAX_LINKS ? `+${links.length - MAX_LINKS}` : m.currency}</span>
          </div>
          {(own || pockets.length > 0) && (
            <div className="tile-bals">
              {own && <BalanceRow name={t('wallet.card.balance')} m={m} r={own} hint={hintOf(m)} onOpen={() => onOpen(m.id)} />}
              {pockets.map((p) => (
                <BalanceRow key={p.id} name={p.name} m={p} r={runways.get(p.id)} hint={hintOf(p)} onOpen={() => onOpen(p.id)} />
              ))}
            </div>
          )}
          <Foot m={m} stat={stat} />
        </div>
      </div>
    </div>
  );
}

/** 商城账户：上半是账号，撕线下面写它绑着谁 */
export function StoreTile({ m, links, stat, runways, hintOf, trace, onOpen, onBind }: TileProps) {
  const { setNode, setActivator, ...sort } = useSortTile(m.id);
  const own = runways.get(m.id);
  const region = methodRegion(m);
  const extra = Math.max(0, links.length - MAX_LINKS);
  const subHover = (id: string) => ({
    onPointerEnter: (e: { pointerType: string }) => e.pointerType !== 'touch' && trace.onHover(id),
    onPointerLeave: (e: { pointerType: string }) => e.pointerType !== 'touch' && trace.onHover(m.id),
  });
  return (
    <div ref={setNode} className={`tile-slot ${sort.isDragging ? 'lifted' : ''}`} style={sort.style} {...hoverProps(m.id, trace)}>
      <div
        className={`pass ${faceClass(m)} ${sort.isDragging ? 'lifted' : ''} ${trace.related ? 'related' : ''} ${trace.active ? 'tracing' : ''} ${trace.dimmed ? 'dim' : ''}`}
      >
        <button
          ref={setActivator as (el: HTMLButtonElement | null) => void}
          type="button"
          className="tile-hit"
          aria-label={m.name}
          {...sort.attributes}
          {...sort.listeners}
          onClick={() => onOpen(m.id)}
        />
        <div className="tile-top">
          <MethodMark m={m} size={30} flag={false} />
          <b>{unbreakable(m.name)}</b>
          <FlagImg cc={region} className="tile-flag" />
        </div>
        <Foot m={m} stat={stat} />
        <div className="pass-stub">
          {own && <BalanceRow name={t('wallet.card.balance')} m={m} r={own} hint={hintOf(m)} onOpen={() => onOpen(m.id)} />}
          {links.slice(0, MAX_LINKS).map(({ stop }) => {
            const matched = !!trace.hoveredId && (trace.hoveredId === stop.method.id || trace.hoveredId === stop.pocket?.id);
            return (
              <button
                key={stopLabel(stop)}
                type="button"
                className={`pass-link ${matched ? 'matched' : ''}`}
                title={stopLabel(stop)}
                onClick={() => onOpen(stop.pocket?.id ?? stop.method.id)}
                {...subHover(stop.method.id)}
              >
                <MethodMark m={stop.method} size={18} flag={false} />
                <span>{t('wallet.card.from', { name: stop.pocket ? stopLabel(stop) : methodWithLast4(stop.method).replace('•••• ', '••••\u00a0') })}</span>
                <Icon name="right" size={12} />
              </button>
            );
          })}
          {extra > 0 && (
            <button type="button" className="pass-link more" onClick={() => onOpen(m.id)}>
              <span>+{extra}</span>
            </button>
          )}
          {!own && !links.length && (
            <button type="button" className="pass-link none" disabled={!onBind} onClick={onBind}>
              <Icon name="link" size={14} />
              <span>{t('wallet.layer.unbound')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
