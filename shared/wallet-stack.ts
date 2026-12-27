// 钱包页「插卡」画法的结构与几何：选中的账户居中，给它出钱的插在后面露出卡头，它付出去的收在下面的托盘里。
// 纯函数，不碰浏览器 API；谁给谁出钱全部由支付路径推出，不另存。
//
// - 一个账户在画面里只出现一次；钱包里的零钱、花呗不单独成卡，跟着钱包走。
// - 往上看（stackSources）：真有订阅这样走的来源在前，只是设成平时来源、还没有订阅用的标 usual，余额不够才轮到的标 backup。
// - 往下看（stackSpending）：直接从它扣的订阅在根上，中间还经过别的账户的收在那个账户下面。
// - 放不下并排的来源时改成一张压一张竖着排，名字始终看得见。
import { accountLayers, parentWalletOf, resolveDefaultRoute, routeStops, type PaymentRoute } from './payment-chain.ts';
import type { PaymentMethod } from './types.ts';

type Account = Pick<PaymentMethod, 'id' | 'kind' | 'parentId' | 'poolRole' | 'defaultFundingId'>;

export interface StackRow {
  key: string;
  route: PaymentRoute;
  /** 折合每月多少，只用来排先后；算不出时给 NaN，排在后面 */
  value: number;
}
export interface StackHop {
  id: string;
  /** 钱从这个钱包里的哪一项出 */
  pocket?: string;
}
/** 一条订阅的钱走过的账户，从出钱的一头到商家扣款的入口 */
export interface StackPath {
  key: string;
  value: number;
  hops: StackHop[];
}
export type StackRelation = 'usual' | 'backup';
export interface StackNode {
  id: string;
  /** 经过这里的订阅 */
  keys: string[];
  /** 链路在这里结束的订阅：商家直接向它扣款。只有往下看时有 */
  own: string[];
  /** 没有订阅真的这样走，只是设好的关系 */
  rel?: StackRelation;
  kids: StackNode[];
}

function hopsOf(methods: readonly Account[], route: PaymentRoute): StackHop[] {
  const hops: StackHop[] = [];
  for (const { method, pocket } of routeStops(methods, route).reverse()) {
    // 旧数据里余额可能单独占一站，归回它的钱包
    const parent = parentWalletOf(methods, method);
    const hop: StackHop = parent ? { id: parent.id, pocket: method.id } : { id: method.id, ...(pocket ? { pocket: pocket.id } : {}) };
    const last = hops[hops.length - 1];
    if (last?.id === hop.id) last.pocket ??= hop.pocket;
    else hops.push(hop);
  }
  return hops;
}

export function stackPaths(methods: readonly Account[], rows: readonly StackRow[]): StackPath[] {
  return rows.map(({ key, route, value }) => ({ key, value, hops: hopsOf(methods, route) })).filter((p) => p.hops.length > 0);
}

/** 这一笔最终由哪张卡或哪一项余额出 */
export const stackOrigin = (p: StackPath): string => p.hops[0].pocket ?? p.hops[0].id;

/** id 可以是账户，也可以是钱包里的一项余额 */
const hopAt = (hops: readonly StackHop[], id: string) => hops.findIndex((h) => h.id === id || h.pocket === id);
export const pathUses = (p: StackPath, id: string): boolean => hopAt(p.hops, id) >= 0;

const node = (id: string, rel?: StackRelation): StackNode => ({ id, keys: [], own: [], kids: [], ...(rel ? { rel } : {}) });
function child(parent: StackNode, id: string, rel?: StackRelation): StackNode {
  let kid = parent.kids.find((k) => k.id === id);
  if (!kid) parent.kids.push((kid = node(id, rel)));
  return kid;
}

/** 真实在走的按每月金额从大到小，只是设好的关系排在最后 */
function sortKids(root: StackNode, value: ReadonlyMap<string, number>): StackNode {
  const sum = (n: StackNode) => n.keys.reduce((s, k) => s + (Number.isFinite(value.get(k)) ? value.get(k)! : 0), 0);
  root.kids.sort((a, b) => Number(!!a.rel) - Number(!!b.rel) || sum(b) - sum(a));
  root.kids.forEach((k) => sortKids(k, value));
  return root;
}
const valuesOf = (paths: readonly StackPath[]) => new Map(paths.map((p) => [p.key, p.value]));

/** 往上：谁给它出钱，一直追到源头 */
export function stackSources(methods: readonly Account[], paths: readonly StackPath[], id: string): StackNode {
  const root = node(id);
  const byId = new Map(methods.map((m) => [m.id, m]));
  /** 途中用到的各项余额；它们不够时会转去别的账户 */
  const pockets = new Map<StackNode, Set<string>>();
  const note = (n: StackNode, pocket: string | undefined) => pocket && pockets.set(n, (pockets.get(n) ?? new Set()).add(pocket));
  const self = byId.get(id);
  const walk = (hops: readonly StackHop[], key?: string) => {
    const at = hopAt(hops, id);
    if (at < 0) return;
    if (hops[at].pocket) note(root, hops[at].pocket);
    if (key) root.keys.push(key);
    let n = root;
    for (const hop of hops.slice(0, at).reverse()) {
      n = child(n, hop.id, key ? undefined : 'usual');
      if (key) n.keys.push(key);
      note(n, hop.pocket);
    }
  };
  for (const p of paths) walk(p.hops, p.key);
  if (self && !self.parentId) {
    walk(hopsOf(methods, resolveDefaultRoute(methods, id)));
    for (const m of methods) if (m.parentId === id) note(root, m.id);
  } else note(root, id);
  // 余额不够时改从哪里出：插在对应的钱包后面
  for (const [n, list] of pockets) {
    for (const p of list) {
      const next = byId.get(byId.get(p)?.defaultFundingId ?? '');
      const target = next && (parentWalletOf(methods, next)?.id ?? next.id);
      if (target && target !== id && target !== n.id) child(n, target, 'backup');
    }
  }
  return sortKids(root, valuesOf(paths));
}

/** 往下：付给谁；中间还经过别的账户，就装在那个账户下面 */
export function stackSpending(methods: readonly Account[], paths: readonly StackPath[], id: string): StackNode {
  const root = node(id);
  for (const p of paths) {
    const at = hopAt(p.hops, id);
    if (at < 0) continue;
    root.keys.push(p.key);
    let n = root;
    for (const hop of p.hops.slice(at + 1)) {
      n = child(n, hop.id);
      n.keys.push(p.key);
    }
    n.own.push(p.key);
  }
  for (const m of methods) {
    if (m.parentId || m.id === id) continue;
    const hops = hopsOf(methods, resolveDefaultRoute(methods, m.id));
    const at = hopAt(hops, id);
    if (at >= 0 && at === hops.length - 2) child(root, m.id, 'usual');
  }
  for (const m of methods) {
    const wallet = parentWalletOf(methods, m);
    if (m.defaultFundingId === id && wallet && wallet.id !== id) child(root, wallet.id, 'backup');
  }
  return sortKids(root, valuesOf(paths));
}

/** 站位的先后：资金账户、支付钱包、商城账户，层内按用户排的顺序 */
export const stackOrder = <T extends Account>(methods: readonly T[]): T[] => accountLayers(methods).flatMap((g) => g.accounts);

/** 总览里的一组：一个出钱的账户和它付的全部订阅 */
export interface StackLane {
  id: string;
  keys: string[];
  /** 按途经的账户分段，从出钱的一头往商家数；直接扣的 via 为空，排在最前 */
  chains: { via: string[]; keys: string[] }[];
}

/**
 * 总览：每个出钱的账户一组。每条订阅只在一处出现；途经的账户（同一个钱包刷不同的卡）可以在几组里都有。
 * 没有订阅经过的账户列在 idle。
 */
export function stackMap(methods: readonly Account[], paths: readonly StackPath[]): { lanes: StackLane[]; idle: string[] } {
  const lanes = new Map<string, StackLane>();
  const used = new Set<string>();
  for (const p of paths) {
    const [first, ...rest] = p.hops.map((h) => h.id);
    const lane = lanes.get(first) ?? { id: first, keys: [], chains: [] };
    lanes.set(first, lane);
    lane.keys.push(p.key);
    const same = lane.chains.find((c) => c.via.join('\n') === rest.join('\n'));
    if (same) same.keys.push(p.key);
    else lane.chains.push({ via: rest, keys: [p.key] });
    for (const h of p.hops) used.add(h.id);
  }
  const value = valuesOf(paths);
  const sum = (keys: readonly string[]) => keys.reduce((s, k) => s + (Number.isFinite(value.get(k)) ? value.get(k)! : 0), 0);
  for (const l of lanes.values()) l.chains.sort((a, b) => Number(a.via.length > 0) - Number(b.via.length > 0) || sum(b.keys) - sum(a.keys));
  const order = stackOrder(methods).map((m) => m.id);
  return { lanes: order.flatMap((id) => lanes.get(id) ?? []), idle: order.filter((id) => !used.has(id)) };
}

/* ---------- 几何 ---------- */

export interface StackBox {
  id: string;
  /** center 选中的；source 插在后面的；rail 站在两侧的 */
  mode: 'center' | 'source' | 'rail';
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  /** 离选中的账户隔几层，从 1 起 */
  level: number;
  /** 站在哪一侧 */
  side?: -1 | 1;
  /** 被旁边的卡压住，只露一条窄边 */
  sliver?: boolean;
  /** 排到画面外，不显示也不能聚焦 */
  hidden?: boolean;
  node?: StackNode;
}
export interface StackLayout {
  boxes: Map<string, StackBox>;
  /** 选中的卡 */
  top: number;
  cardW: number;
  cardH: number;
  /** 来源是一张压一张竖着排的 */
  tall: boolean;
}
export interface StackOptions {
  width: number;
  /** 全部账户，按站位的先后 */
  order: readonly string[];
  selected: string;
  sources: StackNode;
  /** 已经收进托盘里的账户 */
  below: ReadonlySet<string>;
  /** 没有来源时也空出一层，放「去绑定」 */
  slot?: boolean;
}

/** 选中的卡压住托盘上沿多少 */
export const STACK_TUCK = 30;
/** 来源卡露出的卡头高度 */
const HEAD = 56;
const RAIL_W = 150;
const RAIL_H = 112;
/** 两侧的卡至少露这么宽，图标才认得出 */
const MIN_SLIVER = 46;

const depthOf = (n: StackNode): number => (n.kids.length ? 1 + Math.max(...n.kids.map(depthOf)) : 0);
const leavesOf = (n: StackNode): number => (n.kids.length ? n.kids.reduce((s, k) => s + leavesOf(k), 0) : 1);

/** 选中的卡有多大：手机上两侧各留一条边，看得出旁边还有 */
export function stackCard(width: number): { w: number; h: number } {
  const w = Math.min(width < 640 ? 286 : 340, width - 24);
  return { w, h: Math.round(w / 1.586) };
}

/** 两侧怎么站：够宽时重叠着站，每边最多 fit 张；不够宽时依次往画面外排，只看得见前几张 */
function railRoom(W: number, cardW: number) {
  const gap = W < 640 ? 10 : 28;
  const side = (W - cardW) / 2;
  const spread = W < 940;
  const free = side - gap - RAIL_W - 2;
  const fit = spread ? Math.max(0, Math.floor((side - gap - 12) / (RAIL_W + 14)) + 1) : Math.max(1, Math.floor(free / MIN_SLIVER) + 1);
  return { gap, spread, free, fit };
}

/** 两侧站不站得下其余账户。只看宽度和总数，不看选中了谁：换一张卡时图标条不会忽隐忽现 */
export const stackCrowded = (width: number, count: number): boolean => count - 1 > 2 * railRoom(width, stackCard(width).w).fit;

export function stackLayout(o: StackOptions): StackLayout {
  const { width: W, order, selected, sources, below } = o;
  const small = W < 640;
  const { w: cardW, h: cardH } = stackCard(W);
  const cx = (W - cardW) / 2;
  const boxes = new Map<string, StackBox>();
  const kids = sources.kids;
  const depth = Math.max(depthOf(sources), o.slot ? 1 : 0);

  // 并排放得下（每张至少能写下名字）就并排，否则一张压一张
  const rowW = Math.min(W - (small ? 16 : 40), Math.max(cardW - 24, kids.length > 1 ? leavesOf(sources) * 256 : 0));
  const tall = kids.length > 0 && rowW / leavesOf(sources) < (small ? 158 : 172);
  const count = (n: StackNode): number => n.kids.reduce((s, k) => s + 1 + count(k), 0);
  const levels = tall ? count(sources) : depth;
  const minRoom = small ? 64 : 96;
  const step = tall ? 46 : HEAD;
  const room = Math.max(minRoom, levels * step + (levels ? 4 : 0));
  // 只有一两层时把多出来的地方分给卡头，露得更宽松
  const pitch = levels && !tall ? Math.min(60, Math.floor((room - 4) / levels)) : step;
  const top = room;
  boxes.set(selected, { id: selected, mode: 'center', x: cx, y: top, w: cardW, h: cardH, z: 30, level: 0 });

  if (tall) {
    let row = 0;
    const put = (n: StackNode, level: number) => {
      for (const k of n.kids) {
        if (boxes.has(k.id)) continue;
        row++;
        const inset = 8 + Math.min(level - 1, 3) * 12;
        boxes.set(k.id, {
          id: k.id,
          mode: 'source',
          x: cx + inset,
          y: top - step * row,
          w: cardW - inset * 2,
          h: step + 22,
          z: 29 - Math.min(row, 20),
          level,
          node: k,
        });
        put(k, level + 1);
      }
    };
    put(sources, 1);
  } else {
    const put = (n: StackNode, x: number, w: number, level: number) => {
      const list = n.kids.filter((k) => !boxes.has(k.id));
      if (!list.length) return;
      const total = list.reduce((s, k) => s + leavesOf(k), 0);
      const need = Math.min(W - 16, total * (small ? 170 : 220));
      if (list.length > 1 && w < need) {
        x = Math.max(8, Math.min(W - 8 - need, x - (need - w) / 2));
        w = need;
      }
      let at = x;
      // 先把这一层都摆好再往上走：同一张卡既直接出钱、又在更远处出现时，站在最近的一层
      for (const k of list) {
        const kw = ((w - 8 * (list.length - 1)) * leavesOf(k)) / total;
        boxes.set(k.id, { id: k.id, mode: 'source', x: at, y: top - pitch * level, w: kw, h: pitch + 22, z: 29 - level, level, node: k });
        at += kw + 8;
      }
      for (const k of list) put(k, boxes.get(k.id)!.x + 10, boxes.get(k.id)!.w - 20, level + 1);
    };
    put(sources, (W - rowW) / 2, rowW, 1);
  }

  // 其余的站在两侧，首尾相接：往右数是后面的，往左数是前面的，两边数量差不超过一
  const n = order.length;
  const me = Math.max(0, order.indexOf(selected));
  const rest = Array.from({ length: Math.max(0, n - 1) }, (_, k) => order[(me + 1 + k) % n]).filter((id) => !boxes.has(id) && !below.has(id));
  const half = Math.ceil(rest.length / 2);
  const y = top + cardH - STACK_TUCK - 14 - RAIL_H;
  const { gap, spread, free, fit } = railRoom(W, cardW);
  for (const [side, list] of [
    [1, rest.slice(0, half)],
    [-1, rest.slice(half).reverse()],
  ] as const) {
    const shown = spread ? list.length : Math.min(list.length, fit);
    const pitch = spread ? RAIL_W + 14 : Math.min(64, free / Math.max(1, shown - 1));
    list.forEach((id, k) => {
      const at = Math.min(k, shown);
      const x = side > 0 ? cx + cardW + gap + at * pitch : cx - gap - RAIL_W - at * pitch;
      boxes.set(id, {
        id,
        mode: 'rail',
        side,
        x,
        y,
        w: RAIL_W,
        h: RAIL_H,
        z: side > 0 ? 10 + Math.min(k, 9) : 20 - Math.min(k, 9),
        level: 0,
        // 右边一张压一张，露左边；左边最靠里的一张在最上面
        sliver: !spread && pitch < RAIL_W - 20 && (side > 0 ? k < shown - 1 : k > 0),
        hidden: k >= shown || x > W - 12 || x + RAIL_W < 12,
      });
    });
  }
  return { boxes, top, cardW, cardH, tall };
}
