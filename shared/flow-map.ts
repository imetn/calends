// 资金流向图的结构与几何：每个账户只画一个节点，每条订阅是一股从出钱处流到订阅的带子。纯函数，不碰浏览器 API。
//
// - 钱包里的零钱、花呗这类余额画在钱包节点里面，钱从节点内部流出；绑在钱包里的银行卡从左边流进来，两股钱在同一张卡片上汇合。
// - 列就是账户的三层，按钱的走向：资金账户 → 支付钱包 → 商城账户 → 订阅。钱包、商城花的是自己的钱（零钱、礼品卡余额）时，
//   它本身就是资金的源头，从第一列一直占到自己那一列，左边不留空。
// - 越过某一列的带子在那一列占一条与卡片同等排位的空道，所以带子只在列与列之间转弯，不会从别的卡片底下穿过去。
// - 列内顺序使交叉最少；常见账本（每个渠道只有一个来源，或两个来源在钱包里汇合）没有交叉。
import { parentWalletOf, routeHops, type PaymentRoute } from './payment-chain.ts';
import { KIND_LAYER, METHOD_LAYERS, type MethodLayer, type PaymentMethod } from './types.ts';

type Account = Pick<PaymentMethod, 'id' | 'kind' | 'parentId'>;

export interface FlowRow {
  key: string;
  route: PaymentRoute;
  /** 折合每月的金额，决定带子粗细；算不出时给 NaN，按最细画 */
  value: number;
}
export interface FlowNode {
  key: string;
  /** 账户 id：银行卡、钱包或商店；钱包里的余额不单独成节点 */
  id: string;
  col: number;
  /** 最左占到哪一列；没有别的账户流进来的钱包、商城从第一列占起，其余等于 col */
  from: number;
}
export interface FlowStrand {
  key: string;
  /** 最终出钱的卡或余额 */
  origin: string;
  /** 途经的节点，按钱的走向 */
  stops: string[];
  value: number;
}
export interface FlowGraph {
  /** 除订阅外有几列 */
  cols: number;
  /** 每一列是哪一层 */
  layers: MethodLayer[];
  nodes: FlowNode[];
  /** 与 order 里出现的先后一致 */
  strands: FlowStrand[];
  /** 从上到下读的顺序：账户在前，直接从它扣的订阅跟着，再是它流向的下一个账户 */
  order: string[];
}

const naturalCol = (kind: PaymentMethod['kind']) => METHOD_LAYERS.indexOf(KIND_LAYER[kind] ?? 'fund');

/** 列号必须沿路径递增；少见的「钱包 → 钱包」之类顺次往后挪，挪不下再整体往前 */
function columnsFor(kinds: PaymentMethod['kind'][]): number[] {
  const cols: number[] = [];
  for (const kind of kinds) cols.push(Math.max(naturalCol(kind), (cols.at(-1) ?? -1) + 1));
  return cols.map((c, i) => Math.min(c, 2 - (cols.length - 1 - i)));
}

const amount = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);

export function flowGraph(methods: readonly Account[], rows: readonly FlowRow[]): FlowGraph {
  const byId = new Map(methods.map((m) => [m.id, m]));
  const nodes = new Map<string, FlowNode>();
  const strands: FlowStrand[] = [];
  for (const { key, route, value } of rows) {
    const hops = routeHops(route)
      .filter((id) => byId.has(id))
      .reverse();
    if (!hops.length) continue;
    const accounts = hops.map((id) => parentWalletOf(methods, byId.get(id))?.id ?? id).filter((id, i, all) => id !== all[i - 1]);
    const cols = columnsFor(accounts.map((id) => byId.get(id)!.kind));
    const stops = accounts.map((id, i) => `${id}@${cols[i]}`);
    stops.forEach((k, i) => nodes.has(k) || nodes.set(k, { key: k, id: accounts[i], col: cols[i], from: cols[i] }));
    strands.push({ key, origin: hops[0], stops, value });
  }
  // 没用到的列不留空
  const used = [...new Set([...nodes.values()].map((n) => n.col))].sort((a, b) => a - b);
  const fed = new Set(strands.flatMap((s) => s.stops.slice(1)));
  for (const n of nodes.values()) {
    n.col = used.indexOf(n.col);
    n.from = fed.has(n.key) ? n.col : 0;
  }
  const { order, list } = readingOrder(methods, [...nodes.values()], strands);
  const at = new Map(order.map((k, i) => [k, i]));
  return {
    cols: used.length,
    layers: used.map((c) => METHOD_LAYERS[c]),
    nodes: list,
    strands: strands.sort((a, b) => at.get(a.key)! - at.get(b.key)!),
    order,
  };
}

/** 一棵一棵往下读；几个来源汇到同一个账户时，等它们都列完再列那个账户 */
function readingOrder(methods: readonly Account[], nodes: FlowNode[], strands: FlowStrand[]) {
  const rank = new Map(methods.map((m, i) => [m.id, i]));
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const next = new Map(nodes.map((n) => [n.key, new Map<string, number>()]));
  const waiting = new Map(nodes.map((n) => [n.key, new Set<string>()]));
  const leaves = new Map(nodes.map((n) => [n.key, [] as FlowStrand[]]));
  for (const s of strands) {
    leaves.get(s.stops.at(-1)!)!.push(s);
    for (let i = 1; i < s.stops.length; i++) {
      const out = next.get(s.stops[i - 1])!;
      out.set(s.stops[i], (out.get(s.stops[i]) ?? 0) + amount(s.value));
      waiting.get(s.stops[i])!.add(s.stops[i - 1]);
    }
  }
  const order: string[] = [];
  const list: FlowNode[] = [];
  const emit = (key: string) => {
    order.push(key);
    list.push(byKey.get(key)!);
    for (const s of leaves.get(key)!.sort((a, b) => amount(b.value) - amount(a.value))) order.push(s.key);
    for (const [to] of [...next.get(key)!].sort((a, b) => b[1] - a[1])) {
      waiting.get(to)!.delete(key);
      if (!waiting.get(to)!.size) emit(to);
    }
  };
  const reaches = (key: string, goal: (k: string) => boolean): boolean => [...next.get(key)!.keys()].some((k) => goal(k) || reaches(k, goal));
  const roots = nodes.filter((n) => !waiting.get(n.key)!.size).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  const feeders = new Map(nodes.map((n) => [n.key, waiting.get(n.key)!.size]));
  while (roots.length) {
    // 已经有一路汇进、还在等别的来源的账户：先把它的其余来源列完
    const half = (k: string) => waiting.get(k)!.size > 0 && waiting.get(k)!.size < feeders.get(k)!;
    const i = Math.max(
      0,
      roots.findIndex((r) => reaches(r.key, half)),
    );
    emit(roots.splice(i, 1)[0].key);
  }
  return { order, list };
}

/** 带子的一段：同一来源、同一起讫的几股并成一条 */
export interface FlowBand {
  key: string;
  origin: string;
  strands: string[];
  /** 起讫节点；到订阅的一段 to 是订阅那股的 key */
  from: string;
  to: string;
  d: string;
  w: number;
}
/** 单独一股的完整走向，悬停高亮时画在最上面 */
export interface FlowTrace {
  key: string;
  origin: string;
  parts: { d: string; line: string }[];
  w: number;
}
/** 带子接到节点边上的色条 */
export interface FlowPort {
  key: string;
  origin: string;
  strands: string[];
  x: number;
  y: number;
  h: number;
}
export interface FlowBox {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface FlowLayout {
  height: number;
  boxes: FlowBox[];
  bands: FlowBand[];
  traces: FlowTrace[];
  ports: FlowPort[];
}

const MIN_BAND = 2;
const r1 = (n: number) => Math.round(n * 10) / 10;

/** 金额 → 带宽：同一张图用同一个比例，太小的给最细一档 */
export function bandScale(graph: FlowGraph, maxStrand: number, maxNode: number): (value: number) => number {
  const through = new Map<string, number>();
  for (const s of graph.strands) for (const k of s.stops) through.set(k, (through.get(k) ?? 0) + amount(s.value));
  const top = Math.max(0, ...graph.strands.map((s) => amount(s.value)));
  const k = top > 0 ? Math.min(maxStrand / top, maxNode / Math.max(...through.values())) : 0;
  return (v) => Math.max(MIN_BAND, amount(v) * k);
}

interface Item {
  key: string;
  h: number;
  node: boolean;
  /** 经过它的各股，out 与 in 分别是离它中线的上沿偏移 */
  strands: FlowStrand[];
  prev: Item[];
  next: Item[];
  y: number;
  in: Map<string, number>;
  out: Map<string, number>;
}

export interface WideOptions {
  width: number;
  /** 每列卡片的宽度，最后一项是订阅列 */
  colWidths: number[];
  heights: ReadonlyMap<string, number>;
  bandWidth: (value: number) => number;
  /** 同一账户下相邻订阅的间距 */
  gap: number;
  /** 不相干的卡片、订阅组之间的间距 */
  groupGap: number;
}

/** 横排：左边出钱、右边订阅，带子从左往右流 */
export function wideFlow(graph: FlowGraph, o: WideOptions): FlowLayout {
  const last = graph.cols;
  const colOf = new Map(graph.nodes.map((n) => [n.key, n.col]));
  const widthOf = new Map(graph.strands.map((s) => [s.key, o.bandWidth(s.value)]));
  const cols: Item[][] = Array.from({ length: last + 1 }, () => []);
  const items = new Map<string, Item>();
  const item = (key: string, col: number, node: boolean): Item => {
    const id = `${col}:${key}`;
    let it = items.get(id);
    if (!it) {
      it = { key, h: node ? (o.heights.get(key) ?? 48) : 0, node, strands: [], prev: [], next: [], y: 0, in: new Map(), out: new Map() };
      items.set(id, it);
      cols[col].push(it);
    }
    return it;
  };
  // 每股依次经过的格子：节点，或越过某列时的空道
  const chains = new Map<string, Item[]>();
  for (const s of graph.strands) {
    const chain: Item[] = [];
    s.stops.forEach((stop, i) => {
      const to = s.stops[i + 1] ?? s.key;
      const end = i + 1 < s.stops.length ? colOf.get(to)! : last;
      chain.push(item(stop, colOf.get(stop)!, true));
      for (let c = colOf.get(stop)! + 1; c < end; c++) chain.push(item(`${stop}>${to}`, c, false));
    });
    chain.push(item(s.key, last, true));
    chain.forEach((it, i) => {
      it.strands.push(s);
      if (i) {
        it.prev.push(chain[i - 1]);
        chain[i - 1].next.push(it);
      }
    });
    chains.set(s.key, chain);
  }
  for (const it of items.values()) {
    const flow = it.strands.reduce((a, s) => a + widthOf.get(s.key)!, 0);
    it.h = it.node ? Math.max(it.h, flow + 12) : flow;
  }

  // 横跨几列的账户：左边每一列各放一个占位，与它同高、同排位，别的卡片和带子会让开
  const holds = new Map<Item, Item>();
  for (const n of graph.nodes) {
    const main = items.get(`${n.col}:${n.key}`)!;
    let right = main;
    for (let c = n.col - 1; c >= n.from; c--) {
      const hold: Item = { ...main, prev: [], next: main.strands.map(() => right), in: new Map(), out: new Map() };
      right.prev = main.strands.map(() => hold);
      holds.set(hold, main);
      cols[c].push(hold);
      right = hold;
    }
  }

  // 列内顺序：以阅读顺序起步，相邻两格换一下能减少交叉就换
  const at = new Map(graph.order.map((k, i) => [k, i]));
  const start = (it: Item) => at.get(it.key) ?? Math.min(...it.strands.map((s) => at.get(s.key)!));
  for (const col of cols) col.sort((a, b) => start(a) - start(b));
  const pos = new Map<Item, number>();
  const index = () => cols.forEach((col) => col.forEach((it, i) => pos.set(it, i)));
  index();
  const crossings = (a: Item[], b: Item[]) => {
    let n = 0;
    for (const x of a) for (const y of b) if (pos.get(x)! > pos.get(y)!) n++;
    return n;
  };
  const cost = (a: Item, b: Item) => crossings(a.prev, b.prev) + crossings(a.next, b.next);
  for (let pass = 0, moved = true; moved && pass < 24; pass++) {
    moved = false;
    for (const col of cols)
      for (let i = 0; i + 1 < col.length; i++) {
        const [a, b] = [col[i], col[i + 1]];
        if (cost(b, a) >= cost(a, b)) continue;
        col[i] = b;
        col[i + 1] = a;
        pos.set(b, i);
        pos.set(a, i + 1);
        moved = true;
      }
  }

  // 每个格子两侧的接口：按另一端的上下顺序叠，居中放；同一起讫的几股按来源、阅读顺序相邻，两端一致
  const originAt = new Map([...new Set(graph.strands.map((s) => s.origin))].map((id, i) => [id, i]));
  const stack = (it: Item, dir: 'prev' | 'next') => {
    const other = new Map(
      it.strands.map((s) => {
        const chain = chains.get(s.key)!;
        return [s.key, chain[chain.indexOf(it) + (dir === 'prev' ? -1 : 1)] as Item | undefined];
      }),
    );
    const list = it.strands
      .filter((s) => other.get(s.key))
      .sort(
        (a, b) =>
          pos.get(other.get(a.key)!)! - pos.get(other.get(b.key)!)! || originAt.get(a.origin)! - originAt.get(b.origin)! || at.get(a.key)! - at.get(b.key)!,
      );
    let y = -list.reduce((sum, s) => sum + widthOf.get(s.key)!, 0) / 2;
    for (const s of list) {
      (dir === 'prev' ? it.in : it.out).set(s.key, y);
      y += widthOf.get(s.key)!;
    }
  };
  for (const it of items.values()) {
    stack(it, 'prev');
    stack(it, 'next');
  }

  // 纵向位置：带子尽量平直，格子之间不小于规定间距。每列是一个保序回归，来回迭代到稳定
  const group = (it: Item) => (it.strands[0].stops.at(-1) ?? '') + it.strands[0].origin;
  const spacing = (a: Item, b: Item, col: number) =>
    col === last
      ? group(a) === group(b)
        ? o.gap
        : o.groupGap
      : a.node || b.node
        ? o.groupGap
        : a.strands[0].origin === b.strands[0].origin
          ? o.gap / 2
          : o.gap;
  const place = (col: number, want: (it: Item) => { y: number; w: number }) => {
    const list = cols[col];
    const off: number[] = [];
    list.forEach((it, i) => off.push(i ? off[i - 1] + (list[i - 1].h + it.h) / 2 + spacing(list[i - 1], it, col) : 0));
    const blocks: { sum: number; w: number; n: number }[] = [];
    list.forEach((it, i) => {
      const { y, w } = want(it);
      blocks.push({ sum: (y - off[i]) * w, w, n: 1 });
      while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.w > blocks.at(-1)!.sum / blocks.at(-1)!.w) {
        const b = blocks.pop()!;
        const a = blocks.at(-1)!;
        a.sum += b.sum;
        a.w += b.w;
        a.n += b.n;
      }
    });
    let i = 0;
    for (const b of blocks) for (let n = 0; n < b.n; n++, i++) list[i].y = b.sum / b.w + off[i];
  };
  place(last, () => ({ y: 0, w: 1 }));
  // 空道主要跟着右边走：长带子在第一个间隙里拐到位，之后一路平直，不一列拐一次
  const links = new Map<Item, { other: Item; shift: number; w: number }[]>([...items.values()].map((it) => [it, []]));
  for (const s of graph.strands) {
    const chain = chains.get(s.key)!;
    chain.forEach((a, i) => {
      const b = chain[i + 1];
      if (!b) return;
      const shift = b.in.get(s.key)! - a.out.get(s.key)!;
      const w = (widthOf.get(s.key)! + 6) * (a.node ? 1 : 80);
      links.get(a)!.push({ other: b, shift, w });
      links.get(b)!.push({ other: a, shift: -shift, w });
    });
  }
  const pull = (it: Item, only?: (o: Item) => boolean) => {
    let sum = 0;
    let w = 0;
    for (const l of links.get(it)!) {
      if (only && !only(l.other)) continue;
      sum += (l.other.y + l.shift) * l.w;
      w += l.w;
    }
    return { y: sum / w, w };
  };
  const itemCol = new Map<Item, number>();
  cols.forEach((col, c) => col.forEach((it) => itemCol.set(it, c)));
  // 占位跟着本体走，不反过来拉它
  const follow = (it: Item, want: (it: Item) => { y: number; w: number }) => (holds.has(it) ? { y: holds.get(it)!.y, w: 1e6 } : want(it));
  // 第一遍只看右边，让账户先落到各自订阅的中间
  for (let c = last - 1; c >= 0; c--) place(c, (it) => follow(it, (x) => pull(x, (o) => itemCol.get(o)! > c)));
  for (let round = 0; round < 60; round++) {
    for (let c = 0; c <= last; c++) place(c, (it) => follow(it, pull));
    for (let c = last - 1; c >= 0; c--) place(c, (it) => follow(it, pull));
  }
  if (holds.size && !settle(cols, holds, spacing)) return wideFlow({ ...graph, nodes: graph.nodes.map((n) => ({ ...n, from: n.col })) }, o);
  const top = Math.min(...[...items.values()].map((it) => it.y - it.h / 2));
  for (const it of items.values()) it.y -= top;
  const height = Math.ceil(Math.max(...[...items.values()].map((it) => it.y + it.h / 2)));

  const gutter = last ? (o.width - o.colWidths.reduce((a, b) => a + b, 0)) / last : 0;
  const colX = o.colWidths.map((_, c) => o.colWidths.slice(0, c).reduce((a, b) => a + b + gutter, 0));

  const fromCol = new Map(graph.nodes.map((n) => [n.key, n.from]));

  // 一段带子从节点右缘出发，穿过沿途空道，到下一个节点左缘
  const legs = (s: FlowStrand) => {
    const out: { from: Item; to: Item; pts: [number, number][] }[] = [];
    let pts: [number, number][] = [];
    let from: Item | undefined;
    for (const it of chains.get(s.key)!) {
      const c = itemCol.get(it)!;
      if (from) pts.push([colX[c], it.y + it.in.get(s.key)!]);
      if (!it.node) {
        pts.push([colX[c] + o.colWidths[c], it.y + it.out.get(s.key)!]);
        continue;
      }
      if (from) out.push({ from, to: it, pts });
      from = it;
      pts = it.out.has(s.key) ? [[colX[c] + o.colWidths[c], it.y + it.out.get(s.key)!]] : [];
    }
    return out;
  };
  const bands = new Map<string, FlowBand & { pts: [number, number][] }>();
  const traces = graph.strands.map((s) => {
    const w = widthOf.get(s.key)!;
    const parts = legs(s).map(({ from, to, pts }) => {
      const key = `${from.key} ${to.key} ${s.origin}`;
      const band = bands.get(key);
      // 同一起讫的几股上下相邻，从最上面那股往下并
      if (band) {
        band.strands.push(s.key);
        band.w += w;
        band.pts = band.pts.map(([x, y], i) => [x, Math.min(y, pts[i][1])]);
      } else bands.set(key, { key, origin: s.origin, strands: [s.key], from: from.key, to: to.key, d: '', w, pts });
      return { d: ribbon(pts, w), line: curve(pts.map(([x, y]) => [x, y + w / 2])) };
    });
    return { key: s.key, origin: s.origin, parts, w };
  });
  const list = [...bands.values()].map(({ pts, ...b }) => ({ ...b, d: ribbon(pts, b.w), ends: [pts[0], pts.at(-1)!] as const }));
  return {
    height,
    boxes: [...items.values()]
      .filter((it) => it.node)
      .map((it) => {
        const col = itemCol.get(it)!;
        const x = colX[fromCol.get(it.key) ?? col];
        return { key: it.key, x: r1(x), y: r1(it.y - it.h / 2), w: r1(colX[col] + o.colWidths[col] - x), h: r1(it.h) };
      }),
    bands: list.map(({ ends: _, ...b }) => b),
    traces,
    ports: list.flatMap((b) => b.ends.map(([x, y], i) => ({ key: `${b.key} ${i}`, origin: b.origin, strands: b.strands, x: r1(x), y: r1(y), h: r1(b.w) }))),
  };
}

/**
 * 横跨几列的账户在每一列只能有一个高度：占位并回本体，再从上往下把还挤着的推开。
 * 各列的上下顺序互相矛盾时排不出来，返回 false。
 */
function settle(cols: Item[][], holds: ReadonlyMap<Item, Item>, spacing: (a: Item, b: Item, col: number) => number): boolean {
  const unit = (it: Item) => holds.get(it) ?? it;
  const below = new Map<Item, { to: Item; gap: number }[]>();
  const waiting = new Map<Item, number>();
  cols.forEach((col, c) =>
    col.forEach((it, i) => {
      const u = unit(it);
      if (!below.has(u)) below.set(u, []);
      if (!waiting.has(u)) waiting.set(u, 0);
      if (!i) return;
      below.get(unit(col[i - 1]))!.push({ to: u, gap: (col[i - 1].h + it.h) / 2 + spacing(col[i - 1], it, c) });
      waiting.set(u, waiting.get(u)! + 1);
    }),
  );
  const ready = [...waiting].filter(([, n]) => !n).map(([u]) => u);
  let done = 0;
  for (let u = ready.pop(); u; u = ready.pop()) {
    done++;
    for (const { to, gap } of below.get(u)!) {
      to.y = Math.max(to.y, u.y + gap);
      waiting.set(to, waiting.get(to)! - 1);
      if (!waiting.get(to)) ready.push(to);
    }
  }
  return done === waiting.size;
}

const curve = (pts: [number, number][]) =>
  pts
    .map(([x, y], i) => {
      if (!i) return `M${r1(x)},${r1(y)}`;
      const [px, py] = pts[i - 1];
      if (Math.abs(py - y) < 0.05) return `L${r1(x)},${r1(y)}`;
      const m = r1((px + x) / 2);
      return `C${m},${r1(py)} ${m},${r1(y)} ${r1(x)},${r1(y)}`;
    })
    .join('');
const ribbon = (pts: [number, number][], w: number) => `${curve(pts)}${curve(pts.map(([x, y]): [number, number] => [x, y + w]).reverse()).replace('M', 'L')}Z`;

export interface TallOptions {
  width: number;
  heights: ReadonlyMap<string, number>;
  bandWidth: (value: number) => number;
  /** 左边留给带子的宽度上限；粗细按它收 */
  maxGutter: number;
  gap: number;
  groupGap: number;
}

/**
 * 竖排：账户与订阅按阅读顺序排成一列，带子走左边的河道，从账户左侧流出，向下拐进每一个目的地。
 * 目的地越远的走得越靠外，一层套一层，所以支流不会互相穿过。
 */
export function tallFlow(graph: FlowGraph, o: TallOptions): FlowLayout {
  const at = new Map(graph.order.map((k, i) => [k, i]));
  const nodeKeys = new Set(graph.nodes.map((n) => n.key));
  interface Arc {
    from: number;
    to: number;
    key: string;
    origin: string;
    strands: FlowStrand[];
    w: number;
    off: number;
    y0: number;
    y1: number;
  }
  const arcs = new Map<string, Arc>();
  const legsOf = new Map<string, Arc[]>();
  for (const s of graph.strands) {
    const path = [...s.stops, s.key];
    legsOf.set(
      s.key,
      path.slice(1).map((to, i) => {
        const key = `${path[i]} ${to} ${s.origin}`;
        const arc = arcs.get(key) ?? { from: at.get(path[i])!, to: at.get(to)!, key, origin: s.origin, strands: [], w: 0, off: 0, y0: 0, y1: 0 };
        arcs.set(key, arc);
        arc.strands.push(s);
        return arc;
      }),
    );
  }
  const list = [...arcs.values()].sort((a, b) => a.to - a.from - (b.to - b.from) || a.from - b.from);
  const TURN = 12;
  const lay = (k: number) => {
    const width = (s: FlowStrand) => Math.max(1.5, o.bandWidth(s.value) * k);
    let max = 0;
    list.forEach((a, i) => {
      a.w = a.strands.reduce((sum, s) => sum + width(s), 0);
      a.off = TURN;
      for (const b of list.slice(0, i)) {
        if (Math.max(a.from, b.from) >= Math.min(a.to, b.to)) continue;
        a.off = Math.max(a.off, b.off + b.w + (a.from === b.from && a.origin === b.origin ? 0 : 4));
      }
      max = Math.max(max, a.off + a.w);
    });
    return { width, max };
  };
  let k = 1;
  let res = lay(k);
  for (let i = 0; i < 8 && res.max > o.maxGutter; i++) res = lay((k *= Math.max(0.5, (o.maxGutter - TURN) / (res.max - TURN)) * 0.98));
  const { width } = res;
  const G = Math.ceil(res.max) + 2;

  const boxes: FlowBox[] = [];
  let y = 0;
  graph.order.forEach((key, i) => {
    const node = nodeKeys.has(key);
    const ins = list.filter((a) => a.to === i).sort((a, b) => a.off - b.off);
    const outs = list.filter((a) => a.from === i).sort((a, b) => b.off - a.off);
    const sum = (l: Arc[]) => l.reduce((n, a) => n + a.w, 0);
    const need = sum(ins) + sum(outs) + (ins.length && outs.length ? 22 : 14);
    const h = Math.max(o.heights.get(key) ?? 48, need);
    if (i) y += node ? (ins.length ? o.groupGap * 0.7 : o.groupGap * 1.6) : o.gap;
    // 流进来的在上、流出去的在下；只有一边时居中
    let p = y + (outs.length ? Math.min(16, (h - need) / 2 + 8) : (h - sum(ins)) / 2);
    if (ins.length && outs.length) p = y + 8;
    for (const a of ins) {
      a.y1 = p;
      p += a.w;
    }
    p = ins.length ? y + h - 10 - sum(outs) : y + (h - sum(outs)) / 2;
    for (const a of outs) {
      a.y0 = p;
      p += a.w;
    }
    boxes.push({ key, x: G, y: r1(y), w: o.width - G, h: r1(h) });
    y += h;
  });

  // 半圆角的弧：外沿从 a 出发、内沿回来
  const side = (x: number, ya: number, yb: number, back = false) => {
    const r = Math.min(G - x, (yb - ya) / 2);
    const q = 0.5523;
    const [t, b, s] = back ? [yb, ya, -1] : [ya, yb, 1];
    const dx = G - x;
    return `${r1(G)},${r1(t)}C${r1(G - dx * q)},${r1(t)} ${r1(x)},${r1(t + s * r * (1 - q))} ${r1(x)},${r1(t + s * r)}L${r1(x)},${r1(b - s * r)}C${r1(x)},${r1(b - s * r * (1 - q))} ${r1(G - dx * q)},${r1(b)} ${r1(G)},${r1(b)}`;
  };
  /** 弧上从外往里数第 skip 起、宽 w 的一条 */
  const slice = (a: Arc, skip: number, w: number) => {
    const x = G - a.off - a.w + skip;
    const [s, e] = [a.y0 + skip, a.y1 + a.w - skip];
    return { d: `M${side(x, s, e)}L${side(x + w, s + w, e - w, true)}Z`, line: `M${side(x + w / 2, s + w / 2, e - w / 2)}` };
  };
  return {
    height: Math.ceil(y),
    boxes,
    bands: list.map((a) => ({
      key: a.key,
      origin: a.origin,
      strands: a.strands.map((s) => s.key),
      from: graph.order[a.from],
      to: graph.order[a.to],
      d: slice(a, 0, a.w).d,
      w: r1(a.w),
    })),
    traces: graph.strands.map((s) => ({
      key: s.key,
      origin: s.origin,
      w: width(s),
      parts: legsOf.get(s.key)!.map((a) => {
        const before = a.strands.slice(0, a.strands.indexOf(s)).reduce((n, x) => n + width(x), 0);
        return slice(a, before, width(s));
      }),
    })),
    ports: list.flatMap((a) =>
      [a.y0, a.y1].map((py, i) => ({ key: `${a.key} ${i}`, origin: a.origin, strands: a.strands.map((s) => s.key), x: G, y: r1(py), h: r1(a.w) })),
    ),
  };
}
