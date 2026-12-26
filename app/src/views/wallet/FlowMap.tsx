import '../wallet.css';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import {
  chargeShort,
  currentPhase,
  currentPrice,
  diffDays,
  effectiveStatus,
  monthlyTotal,
  nextCharge,
  perLabel,
  shortWithin,
  upcomingPriceChange,
  type Runway,
  type UpcomingPriceChange,
} from '../../../../shared/billing.ts';
import { bundleView } from '../../../../shared/bundle.ts';
import { bandScale, flowGraph, tallFlow, wideFlow, type FlowGraph, type FlowNode, type FlowStrand } from '../../../../shared/flow-map.ts';
import { cnDateAuto, cnDateFull, money } from '../../../../shared/format.ts';
import { formatTotal, sumTotals, totalNote, type FxTotal } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { isCreditPool, methodLabel, unbreakable, type PaymentRoute } from '../../../../shared/payment-chain.ts';
import { priceChangeTooltip, priceWithCycle } from '../../../../shared/price-change.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { CopyImageButton } from '../../components/CopyImageButton.tsx';
import { FxAmount } from '../../components/FxAmount.tsx';
import { Icon } from '../../components/icons.tsx';
import { useWidth } from '../../components/inputs.tsx';
import { MethodMark, SubIcon } from '../../components/marks.tsx';
import { CircleAlert, TrendingDown, TrendingUp } from '../../components/ui-icons.tsx';
import { CardTitle, IconButton } from '../../components/ui.tsx';
import { swatch } from '../../derive.ts';
import { useSnapshotRender } from '../../snapshot-render.tsx';
import { snapshotCard } from '../../snapshot.ts';

export interface FlowItem {
  /** 账本里的订阅，点开详情用 */
  sub: Subscription;
  /** 正在付的那一段 */
  view: Subscription;
}
interface Entry extends FlowItem {
  key: string;
  base: FxTotal;
  due?: string;
  /** 轮到这一笔时余额已经是负的 */
  short: boolean;
  /** 到期不续：服务到哪天为止 */
  ending?: string;
  /** 即将调价 */
  change?: UpcomingPriceChange;
}
/** 当前追踪的对象：一个账户、钱包里的一项余额、一条订阅，或两站之间的一段带子 */
type Focus = { kind: 'node' | 'origin' | 'sub' | 'band'; key: string };

/** 多少天内的缺口要提示 */
const NEED_DAYS = 30;
const EXPORT_WIDTH = 1200;
const HEAD = 30;
/** 两列之间至少留这么宽给带子转弯 */
const MIN_GUTTER = 34;

let ruler: CanvasRenderingContext2D | null | undefined;
/** 一段文字按卡片里的字体有多宽；字体还没就绪时略有出入，只影响列宽分配，不影响能否显示 */
function textWidth(text: string, size = 14): number {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return text.length * size * 0.7;
  ruler.font = `600 ${size}px ${getComputedStyle(document.body).fontFamily}`;
  return ruler.measureText(text).width;
}

interface Want {
  /** 最长的一个词放得下，不从词中间断开 */
  min: number;
  /** 名字一行写完 */
  full: number;
}

/** 每一列想要多宽，最后一项是订阅列。横跨几列的账户不参与：它有的是地方 */
function columnWants(graph: FlowGraph, state: AppState, entries: Map<string, Entry>, runways: Map<string, Runway>, today: string, swapRoom: number): Want[] {
  const cols: Want[] = Array.from({ length: graph.cols }, () => ({ min: 116, full: 116 }));
  for (const n of graph.nodes) {
    if (n.from < n.col) continue;
    const m = state.methods.find((x) => x.id === n.id)!;
    const chrome = 64;
    const word = Math.max(
      ...unbreakable(m.name)
        .split(/ +/)
        .map((w) => textWidth(w)),
    );
    // 有余额的要放下水位和「30 天内需补」
    const floor = runways.has(n.id) ? 180 : 142;
    cols[n.col].min = Math.max(cols[n.col].min, floor, Math.min(196, word + chrome));
    cols[n.col].full = Math.max(cols[n.col].full, floor, Math.min(236, textWidth(m.name) + chrome));
  }
  const subs = [...entries.values()].map((e) => {
    const { cycle, currency } = e.view;
    const price = textWidth(money(currentPrice(e.view, today), currency)) + (cycle.unit === 'month' && cycle.every === 1 ? 0 : 20);
    return textWidth(e.sub.name) + price + 74 + swapRoom;
  });
  return [...cols, { min: 224 + swapRoom, full: Math.min(396, Math.max(224 + swapRoom, ...subs)) }];
}

/** 先保证每列的下限，再按各列缺多少分剩下的；都够了，多出来的给带子和订阅 */
function fitColumns(wants: readonly Want[], width: number): number[] {
  const gaps = wants.length - 1;
  const room = width - MIN_GUTTER * gaps;
  const sum = (k: keyof Want) => wants.reduce((n, w) => n + w[k], 0);
  if (room <= sum('full')) {
    const t = sum('full') > sum('min') ? Math.max(0, room - sum('min')) / (sum('full') - sum('min')) : 0;
    return wants.map((w) => w.min + (w.full - w.min) * t);
  }
  // 间隙留到 76 就够转弯，再宽只会显得空：其余平均加到各列
  const spare = Math.max(0, room - sum('full') - (76 - MIN_GUTTER) * gaps);
  return wants.map((w) => w.full + spare / wants.length);
}

const BRAND_HUE: Partial<Record<PaymentMethod['kind'], string>> = {
  wechat: 'var(--green-9)',
  alipay: 'var(--blue-9)',
  paypal: 'var(--iris-9)',
  googleplay: 'var(--teal-9)',
  appstore: 'var(--cyan-9)',
};
const HUES = ['--indigo-9', '--orange-9', '--purple-9', '--teal-9', '--pink-9', '--gold-9', '--cyan-9', '--iris-9', '--bronze-9', '--blue-9'].map(
  (v) => `var(${v})`,
);

/** 每个出钱的账户一种颜色：平台用自己的品牌色，自己设过颜色的卡用那个颜色，其余依次取。红色留给余额不足 */
function originHues(methods: readonly PaymentMethod[], ids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  const own = (m: PaymentMethod | undefined) => {
    const c = m && (BRAND_HUE[m.kind] ?? swatch(m.color));
    return c && c !== 'var(--c9)' && c !== 'var(--c2)' ? c : undefined;
  };
  const claim = (id: string, hue: string | undefined) => {
    if (!hue || used.has(hue)) return;
    used.add(hue);
    out.set(id, hue);
  };
  for (const id of ids) claim(id, own(methods.find((m) => m.id === id)));
  ids.filter((id) => !out.has(id)).forEach((id, i) => claim(id, HUES.find((h) => !used.has(h)) ?? HUES[i % HUES.length]));
  ids.filter((id) => !out.has(id)).forEach((id, i) => out.set(id, HUES[i % HUES.length]));
  return out;
}

const shortSoon = (r: Runway | undefined, today: string) =>
  r?.shortfall && diffDays(today, r.shortfall.date) <= Math.max(NEED_DAYS, r.method.lowRunwayDays ?? 0) ? r.shortfall : undefined;

/**
 * 资金去向：钱从哪张卡、哪项余额出来，经过哪个钱包和商店，流到每一条订阅。带子越粗每月扣得越多，颜色是最终出钱的账户。
 * 每个账户只画一次；悬停或点选任意一处，它的整条上下游亮起来，其余退到后面。布局见 shared/flow-map.ts。
 */
export function FlowMap(props: {
  rows: { route: PaymentRoute; item: FlowItem }[];
  state: AppState;
  today: string;
  runways: Map<string, Runway>;
  /** 上方三层货架悬停的账户，联动高亮它的流带 */
  linkedAccount?: string | null;
  /** 悬停图内节点时同步通知上方货架 */
  onAccountHover?: (id: string | null) => void;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  /** 更换单个订阅的支付方式；只读时不给 */
  onChange?: (s: Subscription) => void;
  onTopup?: (m: PaymentMethod, current: number) => void;
  /** 复制成图片时的版式：固定桌面布局，写上日期 */
  exporting?: boolean;
}) {
  const { rows, state, today, runways, linkedAccount, onAccountHover, onOpenMethod, onOpenSub, onChange, onTopup, exporting } = props;
  const base = state.settings.baseCurrency;
  const card = useRef<HTMLDivElement>(null);
  useSnapshotRender(card, () => <FlowMap {...props} linkedAccount={null} onAccountHover={undefined} exporting />);
  const [box, W] = useWidth();
  const uid = useId().replace(/:/g, '');
  const [hover, setHover] = useState<Focus | null>(null);
  const [pinned, setPinned] = useState<Focus | null>(null);
  const [revealed, setRevealed] = useState(() => !!exporting || typeof IntersectionObserver === 'undefined');
  const touch = useRef(false);
  const clearTimer = useRef<number | null>(null);
  const clearSoon = () => {
    if (clearTimer.current != null) window.clearTimeout(clearTimer.current);
    clearTimer.current = window.setTimeout(() => {
      clearTimer.current = null;
      setHover(null);
    }, 115);
  };
  const cancelClear = () => {
    if (clearTimer.current != null) {
      window.clearTimeout(clearTimer.current);
      clearTimer.current = null;
    }
  };
  useEffect(() => cancelClear, []);
  // 进入视口再播带子铺开动画，避免图在首屏下方时白白播完
  useEffect(() => {
    if (revealed || !card.current) return;
    const io = new IntersectionObserver(
      (list) => {
        if (list.some((entry) => entry.isIntersecting)) {
          setRevealed(true);
          io.disconnect();
        }
      },
      { threshold: 0.08 },
    );
    io.observe(card.current);
    return () => io.disconnect();
  }, [revealed]);

  const { graph, entries } = useMemo(() => {
    const entries = new Map<string, Entry>();
    const list = rows.map(({ route, item }) => {
      const key = `${item.sub.id} ${item.view.start}`;
      const total = monthlyTotal(state, item.view, today);
      // 状态与订阅列表同一口径；同时有几段在付时只标在当前这一段上
      const whole = bundleView(item.sub, state.subscriptions);
      const current = currentPhase(whole, today).start === item.view.start;
      const ending = current && effectiveStatus(whole, today) === 'ending' ? (whole.end ?? '') : undefined;
      const change = current ? upcomingPriceChange(whole, today) : undefined;
      entries.set(key, { ...item, key, base: total, due: nextCharge(item.view, today), short: false, ending, change });
      return { key, route, value: total.incomplete && !total.known ? NaN : total.value };
    });
    const graph = flowGraph(state.methods, list);
    for (const s of graph.strands) {
      const e = entries.get(s.key)!;
      e.short = chargeShort(runways.get(s.origin), e.sub.id, e.due);
    }
    return { graph, entries };
  }, [rows, state, today, runways]);
  const hues = useMemo(() => originHues(state.methods, [...new Set(graph.strands.map((s) => s.origin))]), [graph, state.methods]);
  const hue = (id: string) => hues.get(id)!;
  const nodeOf = useMemo(() => new Map(graph.nodes.map((n) => [n.key, n])), [graph]);

  // 卡片高度随文字长短或字体就绪变，量出来再排；量之前先按估计值排一版，绘制前就会换掉
  const [heights, setHeights] = useState<Record<string, number>>({});
  const measure = () => {
    const next: Record<string, number> = {};
    box.current?.querySelectorAll<HTMLElement>('[data-fit]').forEach((el) => {
      next[el.dataset.fit!] = Math.ceil(el.getBoundingClientRect().height || el.offsetHeight);
    });
    setHeights((prev) => (Object.keys(next).length === Object.keys(prev).length && Object.entries(next).every(([k, v]) => prev[k] === v) ? prev : next));
  };
  useLayoutEffect(measure);
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    box.current.querySelectorAll<HTMLElement>('[data-fit]').forEach((el) => ro.observe(el));
    let alive = true;
    document.fonts?.ready.then(() => alive && measure());
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [graph, W]);
  const swapRoom = !exporting && onChange ? 30 : 0;
  const wants = useMemo(() => columnWants(graph, state, entries, runways, today, swapRoom), [graph, state, entries, runways, today, swapRoom]);
  const wide = exporting || W >= wants.reduce((n, w) => n + w.min, 0) + MIN_GUTTER * graph.cols;
  const layout = useMemo(() => {
    if (!W) return null;
    const fits = new Map(Object.entries(heights));
    if (!wide)
      return tallFlow(graph, {
        width: W,
        heights: fits,
        bandWidth: bandScale(graph, W < 480 ? 13 : 26, W < 480 ? 34 : 80),
        maxGutter: W * (W < 480 ? 0.13 : 0.2),
        gap: 4,
        groupGap: 18,
      });
    return wideFlow(graph, {
      width: W,
      colWidths: fitColumns(wants, W),
      heights: fits,
      bandWidth: bandScale(graph, 34, 150),
      gap: 5,
      groupGap: 16,
    });
  }, [graph, heights, wide, W, wants]);

  // 上方货架悬停切到新账户时，立刻清掉图内残留的旧悬停，避免两套联动打架
  useEffect(() => {
    if (linkedAccount) {
      cancelClear();
      setHover(null);
    }
  }, [linkedAccount]);
  const external = useMemo<Focus | null>(() => {
    if (!linkedAccount) return null;
    const node = graph.nodes.find((n) => n.id === linkedAccount);
    return node ? { kind: 'node', key: node.key } : null;
  }, [graph, linkedAccount]);
  // 点选的对象可能已被改走或删掉；悬停 > 外部货架联动 > 已钉住
  const focus = [hover, external, pinned].find((f) => f && strandsOf(graph, f).length) ?? null;
  const lit = useMemo(() => (focus ? new Set(strandsOf(graph, focus).map((s) => s.key)) : null), [graph, focus]);
  // 图内悬停同步回传给上方三层货架
  useEffect(() => {
    if (!onAccountHover) return;
    if (!hover) return onAccountHover(null);
    if (hover.kind === 'node') return onAccountHover(nodeOf.get(hover.key)?.id ?? null);
    if (hover.kind === 'origin') {
      const m = state.methods.find((x) => x.id === hover.key);
      return onAccountHover(m?.parentId ?? m?.id ?? null);
    }
    onAccountHover(null);
  }, [hover, nodeOf, onAccountHover, state.methods]);
  useEffect(() => {
    if (!pinned) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPinned(null);
    const onDown = (e: globalThis.PointerEvent) => {
      if (card.current && !card.current.contains(e.target as Node)) setPinned(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [pinned]);

  const total = useMemo(() => sumTotals([...entries.values()].map((e) => e.base)), [entries]);
  const find = (target: EventTarget): Focus | null => {
    const el = (target as Element).closest<HTMLElement | SVGElement>('[data-flow]');
    const [kind, ...key] = el?.getAttribute('data-flow')?.split('|') ?? [];
    return kind ? { kind: kind as Focus['kind'], key: key.join('|') } : null;
  };
  const same = (a: Focus | null, b: Focus | null) => a?.kind === b?.kind && a?.key === b?.key;
  const open = (f: Focus) => {
    if (f.kind === 'node') onOpenMethod(nodeOf.get(f.key)!.id);
    else if (f.kind === 'origin') onOpenMethod(f.key);
    else if (f.kind === 'sub') onOpenSub(entries.get(f.key)!.sub);
  };
  const onClick = (e: MouseEvent) => {
    if ((e.target as Element).closest('[data-flow-act]')) return;
    const f = find(e.target);
    // 触屏没有悬停：第一下只追踪，底部出现操作条；再点一下或从操作条打开。鼠标直接打开，带子点一下钉住
    if (f && f.kind !== 'band' && (!touch.current || same(f, pinned))) return open(f);
    setPinned(same(f, pinned) ? null : f);
  };
  const track = {
    onPointerDownCapture: (e: PointerEvent) => {
      touch.current = e.pointerType === 'touch';
    },
    onPointerOver: (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const f = find(e.target);
      if (f) {
        cancelClear();
        setHover((prev) => (same(prev, f) ? prev : f));
      } else {
        clearSoon();
      }
    },
    onPointerLeave: () => {
      cancelClear();
      setHover(null);
    },
    onFocus: (e: { target: EventTarget }) => (e.target as Element).matches(':focus-visible') && setHover(find(e.target)),
    onBlur: () => setHover(null),
    onKeyDownCapture: () => {
      touch.current = false;
    },
    onClick,
  };
  const dim = (keys: Iterable<string>) => (lit && ![...keys].some((k) => lit.has(k)) ? 'dim' : '');
  const active = (keys: Iterable<string>) => (lit && [...keys].some((k) => lit.has(k)) ? 'active' : '');
  const through = useMemo(() => {
    const m = new Map<string, FlowStrand[]>();
    for (const s of graph.strands) for (const k of s.stops) m.set(k, [...(m.get(k) ?? []), s]);
    return m;
  }, [graph]);
  const monthly = (list: readonly FlowStrand[], ccy: string) =>
    sumTotals(list.map((s) => monthlyTotal(state, entries.get(s.key)!.view, today, undefined, false, ccy)));
  const boxOf = (key: string) => layout!.boxes.find((b) => b.key === key)!;
  const place = (key: string): CSSProperties => {
    const b = boxOf(key);
    return { left: b.x, top: b.y, width: b.w, height: b.h };
  };
  const drawn = layout && lit ? layout.traces.filter((x) => lit.has(x.key)) : [];
  const alertOf = (n: FlowNode) => runways.get(n.id) ?? undefined;

  return (
    <div className={`card copy-card fm ${wide ? 'wide' : 'tall'} ${revealed ? 'pour' : ''} ${exporting ? 'exporting' : ''}`} data-copy-card ref={card}>
      <div className="card-h">
        <CardTitle as="h3" hint={t('wallet.flow.hint')}>
          {t('wallet.flow.title')}
        </CardTitle>
        {exporting ? (
          <span className="fm-date">{cnDateFull(today)}</span>
        ) : (
          <div className="copy-tools">
            <CopyImageButton hover render={() => snapshotCard(card.current!, EXPORT_WIDTH)} />
          </div>
        )}
      </div>
      <div className={`fm-read ${focus && (wide || !pinned) ? 'tracing' : ''} ${pinned && wide && !exporting ? 'pinned' : ''}`} aria-live="off">
        {focus && (wide || !pinned) ? (
          <>
            <Readout {...{ focus, graph, entries, state, today, runways, total, hue }} />
            {pinned && wide && !exporting && same(focus, pinned) && (
              <IconButton className="fm-unpin" onClick={() => setPinned(null)} aria-label={t('ui.close')} title={t('ui.close')}>
                <Icon name="x" size={14} />
              </IconButton>
            )}
          </>
        ) : (
          <>
            <span className="fm-total">
              <FxAmount total={total} direction={-1} ccy={base} />
              <small>/{t('report.per.month')}</small>
            </span>
            <span className="fm-gist">
              <span>{t('wallet.flow.accounts', { count: hues.size })}</span>
              <span>{t('wallet.card.subs', { count: new Set([...entries.values()].map((e) => e.sub.id)).size })}</span>
              {total.incomplete && <span>{totalNote(total)}</span>}
            </span>
          </>
        )}
      </div>
      <div ref={box}>
        {layout && (
          <div className="fm-stage" style={{ height: layout.height + (wide ? HEAD : 0) }} data-lit={lit ? '' : undefined} {...track}>
            {wide && <Heads graph={graph} boxes={layout.boxes} count={entries.size} />}
            <div className="fm-plane" style={{ top: wide ? HEAD : 0, height: layout.height }}>
              <svg className="fm-svg" width={W} height={layout.height} aria-hidden="true">
                <defs>
                  {[...hues].map(([id, c], i) => (
                    <linearGradient key={id} id={`${uid}g${i}`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={wide ? W : 0} y2={wide ? 0 : layout.height}>
                      <stop offset="0" stopColor={c} stopOpacity={wide ? 0.72 : 0.6} />
                      <stop offset="1" stopColor={c} stopOpacity={wide ? 0.3 : 0.6} />
                    </linearGradient>
                  ))}
                  <pattern id={`${uid}s`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                    <rect className="fm-stripe" width="3" height="7" />
                  </pattern>
                </defs>
                <g className="fm-bands">
                  {layout.bands.map((b) => (
                    <path
                      key={b.key}
                      d={b.d}
                      data-flow={`band|${b.key}`}
                      fill={`url(#${uid}g${[...hues.keys()].indexOf(b.origin)})`}
                      stroke="transparent"
                      strokeWidth={b.w < 12 ? 14 : 4}
                      strokeLinejoin="round"
                    />
                  ))}
                </g>
                {/* 余额还不够扣的那几股打上斜纹 */}
                <g className="fm-short">
                  {layout.traces
                    .filter((x) => entries.get(x.key)!.short)
                    .flatMap((x) => x.parts.map((p, i) => <path key={`${x.key} ${i}`} d={p.d} fill={`url(#${uid}s)`} />))}
                </g>
                {drawn.length > 0 && (
                  <g className="fm-lit">
                    {drawn.map((x) => (
                      <g key={x.key} style={{ '--hue': hue(x.origin), '--edge': `${x.w < 3 ? 2.2 : x.w < 6 ? 1.2 : 0.6}px` } as CSSProperties}>
                        {x.parts.map((p, i) => (
                          <Fragment key={i}>
                            <path className="fm-lit-band" d={p.d} />
                            {entries.get(x.key)!.short && <path d={p.d} fill={`url(#${uid}s)`} />}
                            <path className="fm-run" d={p.line} strokeWidth={Math.max(1.8, Math.min(4.2, x.w * 0.18))} />
                          </Fragment>
                        ))}
                      </g>
                    ))}
                  </g>
                )}
                {layout.ports.map((p) => (
                  <rect
                    key={p.key}
                    className={`fm-port ${dim(p.strands)}`}
                    x={p.x - 1.5}
                    y={p.y}
                    width={3}
                    height={Math.max(2, p.h)}
                    rx={1.5}
                    fill={hue(p.origin)}
                  />
                ))}
              </svg>
              {graph.nodes.map((n) => {
                const list = through.get(n.key)!;
                const keys = list.map((s) => s.key);
                const litOrigin = list.find((s) => lit?.has(s.key))?.origin ?? list[0]?.origin;
                return (
                  <div
                    key={n.key}
                    className={`fm-node ${wide && n.from < n.col ? 'span' : ''} ${dim(keys)} ${active(keys)}`}
                    style={{ ...place(n.key), ...(litOrigin ? { '--hue': hue(litOrigin) } : {}) } as CSSProperties}
                    data-flow={`node|${n.key}`}
                  >
                    <Account
                      node={n}
                      strands={list}
                      lit={lit}
                      monthly={monthly}
                      state={state}
                      today={today}
                      runway={alertOf(n)}
                      runways={runways}
                      hue={hue}
                      onTopup={exporting ? undefined : onTopup}
                    />
                  </div>
                );
              })}
              {graph.strands.map((s) => {
                const e = entries.get(s.key)!;
                return (
                  <div
                    key={s.key}
                    className={`fm-sub ${dim([s.key])} ${active([s.key])}`}
                    style={{ ...place(s.key), '--hue': hue(s.origin) } as CSSProperties}
                    data-flow={`sub|${s.key}`}
                  >
                    <SubRow e={e} today={today} path={pathText(s, graph, state)} onChange={exporting ? undefined : onChange} />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {pinned && focus && !wide && !exporting && (
        <div className="fm-bar">
          <Readout {...{ focus: pinned, graph, entries, state, today, runways, total, hue }} />
          <div className="fm-bar-acts">
            <button type="button" className="btn" onClick={() => setPinned(null)}>
              {t('ui.close')}
            </button>
            {pinned.kind === 'sub' && onChange && (
              <button type="button" className="btn" onClick={() => onChange(entries.get(pinned.key)!.sub)}>
                {t('detail.field.changeRoute')}
              </button>
            )}
            {pinned.kind !== 'band' && (
              <button type="button" className="btn primary" onClick={() => open(pinned)}>
                {t('files.open')}
              </button>
            )}
          </div>
        </div>
      )}
      {exporting && <div className="fm-sign">{t('app.name')}</div>}
    </div>
  );
}

function strandsOf(g: FlowGraph, f: Focus): FlowStrand[] {
  if (f.kind === 'sub') return g.strands.filter((s) => s.key === f.key);
  if (f.kind === 'origin') return g.strands.filter((s) => s.origin === f.key);
  if (f.kind === 'node') return g.strands.filter((s) => s.stops.includes(f.key));
  const [from, ...rest] = f.key.split(' ');
  return g.strands.filter((s) => {
    const path = [...s.stops, s.key];
    const i = path.indexOf(from);
    return i >= 0 && i + 1 < path.length && `${path[i + 1]} ${s.origin}` === rest.join(' ');
  });
}

/** 一股经过的各站，按钱的走向；从钱包里的余额出的，第一站写「微信支付 零钱」 */
function stopNames(s: FlowStrand, graph: FlowGraph, state: AppState): { m: PaymentMethod; name: string }[] {
  const origin = state.methods.find((m) => m.id === s.origin)!;
  return s.stops.map((k, i) => {
    const m = state.methods.find((x) => x.id === graph.nodes.find((n) => n.key === k)!.id)!;
    return { m, name: i ? m.name : methodLabel(state.methods, { ...origin, last4: undefined }) };
  });
}
const pathText = (s: FlowStrand, graph: FlowGraph, state: AppState) =>
  stopNames(s, graph, state)
    .map((x) => x.name)
    .join(' → ');

/** 列标题就是三层的名字，与上面分层的账户一致 */
function Heads({ graph, boxes, count }: { graph: FlowGraph; boxes: { key: string; x: number; w: number }[]; count: number }) {
  const at = (key: string) => boxes.find((b) => b.key === key)!;
  // 横跨几列的账户左缘在第一列；每列的左缘按只占一列的账户取，没有就从右缘往回量
  const width = 132;
  const left = (c: number) => {
    if (!c) return 0;
    const own = graph.nodes.find((n) => n.col === c && n.from === c);
    if (own) return at(own.key).x;
    const span = at(graph.nodes.find((n) => n.col === c)!.key);
    return span.x + span.w - width;
  };
  return (
    <div className="fm-heads" aria-hidden="true">
      {graph.layers.map((layer, c) => (
        <span key={layer} style={{ left: left(c) }}>
          {t(`wallet.layer.${layer}`)} <i>{graph.nodes.filter((n) => n.col === c).length}</i>
        </span>
      ))}
      <span style={{ left: at(graph.strands[0].key).x }}>
        {t('wallet.flow.subs')} <i>{count}</i>
      </span>
    </div>
  );
}

const perMonth = (total: FxTotal, ccy: string) => (
  <>
    <FxAmount total={total} direction={-1} ccy={ccy} compact />
    <small>/{t('report.per.month')}</small>
  </>
);

function Account({
  node,
  strands,
  lit,
  monthly,
  state,
  today,
  runway: r,
  runways,
  hue,
  onTopup,
}: {
  node: FlowNode;
  strands: FlowStrand[];
  lit: Set<string> | null;
  monthly: (list: readonly FlowStrand[], ccy: string) => FxTotal;
  state: AppState;
  today: string;
  runway?: Runway;
  runways: Map<string, Runway>;
  hue: (id: string) => string;
  onTopup?: (m: PaymentMethod, current: number) => void;
}) {
  const m = state.methods.find((x) => x.id === node.id)!;
  const pockets = [...new Set(strands.map((s) => s.origin))].map((id) => state.methods.find((x) => x.id === id)!).filter((x) => x.parentId === m.id);
  const pays = strands.some((s) => s.origin === m.id);
  // 自己的余额排在前面、不够才从来源扣的商店（Google Play 余额）
  const first = !pays && r && r.current > 0;
  // 钱全从里面同一项余额出：并成一行，同一个数不写两遍
  const only = pockets.length === 1 && strands.every((s) => s.origin === pockets[0].id) ? pockets[0] : undefined;
  const onlyRunway = only && runways.get(only.id);
  const note = only
    ? only.name
    : pays
      ? [m.last4 && `•••• ${m.last4}`, !r && !m.last4 && (isCreditPool(m) ? t('wallet.pocket.roleCredit') : t('wallet.card.noBalance'))]
          .filter(Boolean)
          .join('')
      : undefined;
  const passes = strands.some((s) => s.origin !== m.id && !pockets.some((p) => p.id === s.origin));
  return (
    <>
      <button type="button" className="fm-hit" aria-label={only ? methodLabel(state.methods, only) : m.name} />
      <div className="fm-in" data-fit={node.key}>
        <div className="fm-row">
          <div className="fm-id">
            <MethodMark m={m} size={28} />
            <span className="fm-name">
              <b>{unbreakable(m.name)}</b>
              {note && <small>{note}</small>}
            </span>
          </div>
          <div className="fm-amt">
            {passes && <span className="fm-tag">{t('wallet.flow.through')}</span>}
            {perMonth(monthly(strands, m.currency), m.currency)}
          </div>
        </div>
        {pays && r && <Level r={r} state={state} today={today} hue={hue(m.id)} onTopup={onTopup} />}
        {onlyRunway && <Level r={onlyRunway} state={state} today={today} hue={hue(only.id)} onTopup={onTopup} />}
        {first && <div className="fm-line">{t('wallet.flow.ownFirst', { amount: formatTotal(r.partial.current, m.currency, { compact: true }) })}</div>}
        {(only ? [] : pockets).map((p) => {
          const pr = runways.get(p.id);
          const pStrands = strands.filter((s) => s.origin === p.id);
          const pDim = lit && !pStrands.some((s) => lit.has(s.key)) ? 'dim' : '';
          return (
            <div key={p.id} className={`fm-pocket ${pDim}`} style={{ '--hue': hue(p.id) } as CSSProperties} data-flow={`origin|${p.id}`}>
              <button type="button" className="fm-hit" aria-label={methodLabel(state.methods, p)} />
              <div className="fm-pocket-h">
                <b>{p.name}</b>
                <span className="fm-amt">{perMonth(monthly(pStrands, p.currency), p.currency)}</span>
              </div>
              {pr && <Level r={pr} state={state} today={today} hue={hue(p.id)} onTopup={onTopup} />}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 余额水位：接下来 30 天要扣的钱，现在的余额盖住了多少；不够时写差多少并给充值 */
function Level({
  r,
  state,
  today,
  hue,
  onTopup,
}: {
  r: Runway;
  state: AppState;
  today: string;
  hue: string;
  onTopup?: (m: PaymentMethod, current: number) => void;
}) {
  if (r.incomplete) return <div className="fm-line">{totalNote(r.partial.current.incomplete ? r.partial.current : r.partial.topUp12m)}</div>;
  const ccy = r.method.currency;
  const need = shortWithin(r, today, NEED_DAYS);
  const alert = !!shortSoon(r, today);
  const fill = need > 0 ? Math.max(0, r.current) / (Math.max(0, r.current) + need) : 1;
  const next = r.depletesOn && state.methods.find((x) => x.id === r.depletesToMethodId);
  return (
    <>
      <div className={`fm-level ${alert ? 'low' : ''}`} style={{ '--hue': hue } as CSSProperties}>
        <i style={{ width: `${Math.round(fill * 100)}%` }} />
      </div>
      <div className="fm-line">
        <span>
          {t('wallet.card.balance')} {formatTotal(r.partial.current, ccy, { compact: true })}
        </span>
        {!alert && !next && <span>{r.shortfall ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.card.enough')}</span>}
      </div>
      {next && (
        <div className="fm-line">
          {t('wallet.runway.depletesShort', { date: cnDateAuto(r.depletesOn!, today), card: methodLabel(state.methods, next).replace('•••• ', '••••\u00a0') })}
        </div>
      )}
      {alert && (
        <div className="fm-line fm-need">
          <b>{need > 0 ? t('wallet.flow.need', { amount: money(need, ccy) }) : t('wallet.flow.short', { date: cnDateAuto(r.shortfall!.date, today) })}</b>
          {onTopup && (
            <button type="button" className="fm-topup" data-flow-act onClick={() => onTopup(r.method, r.current)} title={t('wallet.sheet.topup')}>
              {t('wallet.topup.modeAdd')}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function Price({ e, today }: { e: Entry; today: string }) {
  const { cycle, currency } = e.view;
  return (
    <span className="fm-price">
      {money(currentPrice(e.view, today), currency)}
      {/* 不是按月付的写明周期，免得和左边的每月金额混在一起读 */}
      {!(cycle.unit === 'month' && cycle.every === 1) && <small>/{perLabel(e.view).trim()}</small>}
    </span>
  );
}

/** 名称下面一行：下次扣款日，以及余额不足、到期不续、即将调价 */
function SubNote({ e, today }: { e: Entry; today: string }) {
  const { due, short, ending, change } = e;
  const until = ending != null && !due && ending;
  if (!due && !until && !change) return null;
  return (
    <small className="fm-note">
      {due && (
        <span className={short ? 'short' : undefined}>
          {short && <CircleAlert size={12} />}
          {cnDateAuto(due, today)}
        </span>
      )}
      {short && <span className="short">{t('wallet.card.low')}</span>}
      {until && <span className="ending">{t('list.serviceUntil', { date: cnDateAuto(until, today) })}</span>}
      {ending != null && !until && <span className="ending">{t('list.status.ending')}</span>}
      {change && (
        <span className={change.direction > 0 ? 'rise' : change.direction < 0 ? 'fall' : undefined} title={priceChangeTooltip(change)}>
          {change.direction > 0 ? <TrendingUp size={12} /> : change.direction < 0 ? <TrendingDown size={12} /> : null}
          {priceWithCycle(change.nextPrice, change.nextCurrency, change.nextCycle, true)}
        </span>
      )}
    </small>
  );
}

function SubRow({ e, today, path, onChange }: { e: Entry; today: string; path: string; onChange?: (s: Subscription) => void }) {
  return (
    <>
      <button type="button" className="fm-hit" aria-label={`${e.sub.name}, ${path}`} />
      <div className="fm-sub-in" data-fit={e.key}>
        <SubIcon sub={e.sub} size={26} />
        <span className="fm-name">
          <b>{e.sub.name}</b>
          <SubNote e={e} today={today} />
        </span>
        {onChange && (
          <IconButton
            className="fm-change"
            data-flow-act
            data-snapshot-hide
            aria-label={t('detail.field.changeRoute')}
            title={t('detail.field.changeRoute')}
            onClick={() => onChange(e.sub)}
          >
            <Icon name="swap" />
          </IconButton>
        )}
        <Price e={e} today={today} />
      </div>
    </>
  );
}

/** 追踪时的读数：这条路怎么走、每月多少、占全部几成；账户快不够时写哪天、差多少 */
function Readout({
  focus,
  graph,
  entries,
  state,
  today,
  runways,
  total,
  hue,
}: {
  focus: Focus;
  graph: FlowGraph;
  entries: Map<string, Entry>;
  state: AppState;
  today: string;
  runways: Map<string, Runway>;
  total: FxTotal;
  hue: (id: string) => string;
}) {
  const list = strandsOf(graph, focus);
  if (!list.length) return null;
  const sum = sumTotals(list.map((s) => entries.get(s.key)!.base));
  const pct = !sum.incomplete && !total.incomplete && total.value > 0 ? (sum.value / total.value) * 100 : NaN;
  const origins = [...new Set(list.map((s) => s.origin))];
  const originMethod = origins.length === 1 ? state.methods.find((x) => x.id === origins[0]) : undefined;
  const nativeCcy = originMethod && originMethod.currency !== state.settings.baseCurrency ? originMethod.currency : undefined;
  const nativeSum = nativeCcy ? sumTotals(list.map((s) => monthlyTotal(state, entries.get(s.key)!.view, today, undefined, false, nativeCcy))) : undefined;
  const crumbs: { key: string; icon: ReactNode; name: string }[] = [];
  const e = focus.kind === 'sub' ? entries.get(focus.key)! : undefined;
  const method = (m: PaymentMethod, name: string) => ({ key: m.id, icon: <MethodMark m={m} size={20} flag={false} />, name });
  if (e)
    crumbs.push(...stopNames(list[0], graph, state).map((x) => method(x.m, x.name)), { key: e.key, icon: <SubIcon sub={e.sub} size={20} />, name: e.sub.name });
  else if (focus.kind === 'band') {
    const [from] = focus.key.split(' ');
    const i = list[0].stops.indexOf(from);
    crumbs.push(
      ...stopNames(list[0], graph, state)
        .slice(0, i + 2)
        .map((x) => method(x.m, x.name)),
    );
    if (list[0].stops.length === i + 1)
      crumbs.push({ key: list[0].key, icon: <SubIcon sub={entries.get(list[0].key)!.sub} size={20} />, name: entries.get(list[0].key)!.sub.name });
  } else {
    const id = focus.kind === 'origin' ? focus.key : graph.nodes.find((n) => n.key === focus.key)!.id;
    const m = state.methods.find((x) => x.id === id)!;
    crumbs.push(method(state.methods.find((x) => x.id === m.parentId) ?? m, methodLabel(state.methods, m)));
  }
  const r = origins.length === 1 ? runways.get(origins[0]) : undefined;
  const soon = shortSoon(r, today);
  const need = r && soon ? shortWithin(r, today, NEED_DAYS) : 0;
  const facts: ReactNode[] = [];
  if (e && !(e.view.cycle.unit === 'month' && e.view.cycle.every === 1)) facts.push(<Price e={e} today={today} />);
  if (Number.isFinite(pct)) facts.push(t('wallet.flow.share', { pct: pct > 0 && pct < 1 ? '<1' : Math.round(pct) }));
  if (!e && focus.kind !== 'band') facts.push(t('wallet.card.subs', { count: new Set(list.map((s) => entries.get(s.key)!.sub.id)).size }));
  if (e && (e.ending != null || e.change)) facts.push(<SubNote e={{ ...e, short: false }} today={today} />);
  if (soon && (!e || e.short)) {
    facts.push(<span className="short">{t('wallet.flow.short', { date: cnDateAuto(soon.date, today) })}</span>);
    if (need > 0) facts.push(<span className="short">{t('wallet.flow.need', { amount: money(need, r!.method.currency) })}</span>);
  }
  return (
    <>
      <span className="fm-crumbs" style={{ '--hue': hue(origins[0]) } as CSSProperties}>
        {crumbs.map((c, i) => (
          <span key={c.key} className="fm-crumb">
            {i > 0 && <Icon name="right" size={12} />}
            {c.icon}
            <b>{c.name}</b>
          </span>
        ))}
      </span>
      <span className="fm-gist">
        <span className="fm-amt">{nativeSum && nativeCcy ? perMonth(nativeSum, nativeCcy) : perMonth(sum, state.settings.baseCurrency)}</span>
        {nativeSum && nativeCcy && <span>≈ {perMonth(sum, state.settings.baseCurrency)}</span>}
        {facts.map((f, i) => (
          <span key={i}>{f}</span>
        ))}
      </span>
    </>
  );
}
