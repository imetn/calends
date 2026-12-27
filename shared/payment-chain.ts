// 支付路径：一条订阅从哪个入口扣、途经哪个钱包、钱最终从哪里出。纯函数，浏览器与 Worker 共用；不依赖 billing.ts 避免循环引用。
//
// 账户（PaymentMethod）分三层，钱只会往后流：资金账户 → 支付钱包 → 商城账户 → 订阅（见 types.ts 的 KIND_LAYER）。
// - 每个账户只绑前面层的账户：资金账户前面没有别人，钱包绑资金账户，商城绑钱包或资金账户；
// - 钱包里的零钱、零钱通用 parentId 归在钱包名下，界面上始终连着钱包一起说（「微信支付 零钱」），不当成另一个账户；
// - 绑定关系不另存：由平时的扣款来源（defaultFundingId）和在用订阅实际走的路径推出（wallet-stack.ts 的 stackSources）。
//
// 存储字段：
// - methodId 是扣款入口（直接刷卡时就是那张卡），fundingMethodId 是最终出钱的卡或余额，viaMethodId 是夹在中间的钱包，最多三段；
//   fundingMethodId 缺省表示钱就从入口自己出；
// - paymentHistory 按生效日记录更换（与 priceHistory 同构），历史扣款不随后来的更换改归属；
// - PaymentMethod.defaultFundingId：在通道上是新订阅的默认扣款来源，在钱包余额上是余额不足时的下一个来源。
import {
  BALANCE_KINDS,
  KIND_LAYER,
  METHOD_LAYERS,
  WALLET_CONTAINER_KINDS,
  type MethodKind,
  type MethodLayer,
  type PaymentMethod,
  type PaymentRoutePoint,
  type Phase,
} from './types.ts';

type MethodRef = Pick<PaymentMethod, 'id' | 'kind' | 'parentId' | 'poolRole' | 'defaultFundingId'>;

export interface PaymentRoute {
  methodId?: string;
  viaMethodId?: string;
  fundingMethodId?: string;
}

/** 账户在哪一层；钱包里的零钱、花呗跟着钱包。认不出的类型当资金账户 */
export const layerOf = (m: Pick<PaymentMethod, 'kind' | 'parentId'>): MethodLayer => (m.parentId ? 'wallet' : (KIND_LAYER[m.kind] ?? 'fund'));
const rank = (layer: MethodLayer) => METHOD_LAYERS.indexOf(layer);

/** 该支付方式类型是否为中间扣款通道：不在资金层的都是，自己可以不出钱、从前面的账户扣 */
export function isChannelKind(kind: MethodKind): boolean {
  return (KIND_LAYER[kind] ?? 'fund') !== 'fund';
}

/** 绑定方向错了：来源只能在前面的层（钱包之间允许，商城不能给别人当来源） */
export function layerError(source: Pick<PaymentMethod, 'kind' | 'parentId'>, target: Pick<PaymentMethod, 'kind' | 'parentId'>): boolean {
  return layerOf(source) === 'store' || rank(layerOf(source)) > rank(layerOf(target));
}

/** 按层分组，层内保持用户排的顺序；钱包里的余额不单列，跟在各自钱包里 */
export function accountLayers<T extends Pick<PaymentMethod, 'id' | 'kind' | 'parentId'>>(methods: readonly T[]): { layer: MethodLayer; accounts: T[] }[] {
  const tops = methods.filter((m) => !parentWalletOf(methods, m));
  // 所属钱包已不在的余额按自己的类型归层，不从页面上消失
  return METHOD_LAYERS.map((layer) => ({ layer, accounts: tops.filter((m) => (KIND_LAYER[m.kind] ?? 'fund') === layer) })).filter((g) => g.accounts.length);
}

/** 支付方式对象是否为顶层中间扣款通道（子资金池不视为独立中转通道） */
export function isChannelMethod(m: Pick<PaymentMethod, 'kind' | 'parentId'> | undefined): boolean {
  return !!m && !m.parentId && isChannelKind(m.kind);
}

/** 该支付方式类型是否为常见内置多资金池的超级钱包（微信 / 支付宝 / PayPal） */
export function isWalletContainerKind(kind: MethodKind): boolean {
  return WALLET_CONTAINER_KINDS.includes(kind);
}

/** 是否为钱包内的余额或额度（零钱、花呗等） */
export function isSubPocket(m: Pick<PaymentMethod, 'parentId'> | undefined): boolean {
  return !!m?.parentId;
}

/** 该支付方式是否为信用 / 后付额度池（信用卡、花呗、分付等：只计月账单压力，不按余额耗尽算续航） */
export function isCreditPool(m: Pick<PaymentMethod, 'kind' | 'poolRole'> | undefined): boolean {
  return !!m && (m.poolRole === 'credit' || (!m.poolRole && m.kind === 'credit'));
}

/** 该支付方式是否支持维护储值余额与续航计算 */
export function isStoredBalancePool(m: Pick<PaymentMethod, 'kind' | 'poolRole'> | undefined): boolean {
  return !!m && !isCreditPool(m) && (m.poolRole === 'stored' || BALANCE_KINDS.includes(m.kind));
}

/** 该支付方式是否允许配置下一跳默认资金来源与余额不足溢出策略（顶层通道与内部子资金池均可配置） */
export function canHaveDefaultFunding(m: Pick<PaymentMethod, 'kind' | 'parentId' | 'poolRole'> | undefined): boolean {
  return !!m && (isChannelKind(m.kind) || (!!m.parentId && !isCreditPool(m)));
}

/** 余额不够这一笔时怎么办：没有单独选过就是先用完余额、差额转给下一个来源。表单与余额推算都读这里 */
export const shortfallModeOf = (m: Pick<PaymentMethod, 'balanceShortfallMode'>): 'split' | 'whole' => m.balanceShortfallMode ?? 'split';

/** 找出指定母钱包下的全部内部子资金池 */
export function subPocketsOf<T extends Pick<PaymentMethod, 'id' | 'parentId'>>(methods: readonly T[], parentId: string): T[] {
  return methods.filter((m) => m.parentId === parentId && m.id !== parentId);
}

/** 找出子资金池对应的母钱包（母钱包不存在或本身也是子池时返回 undefined） */
export function parentWalletOf<T extends Pick<PaymentMethod, 'id' | 'parentId'>>(
  methods: readonly T[],
  m: Pick<PaymentMethod, 'parentId'> | undefined,
): T | undefined {
  if (!m?.parentId) return undefined;
  const parent = methods.find((x) => x.id === m.parentId);
  return parent && !parent.parentId ? parent : undefined;
}

/**
 * 校验子资金池的 parentId：母钱包必须存在、不能指自己、不能套娃（母钱包本身不能有 parentId）、
 * 且若当前账户已经作为其他子池的母钱包，也不能再降级成子池。
 */
export function parentIdError(
  methods: readonly Pick<PaymentMethod, 'id' | 'parentId'>[],
  candidate: Pick<PaymentMethod, 'id' | 'parentId'>,
): 'self' | 'missing' | 'nested' | 'has_children' | undefined {
  const parentId = candidate.parentId;
  if (!parentId) return undefined;
  if (parentId === candidate.id) return 'self';
  const parent = methods.find((m) => m.id === parentId);
  if (!parent) return 'missing';
  if (parent.parentId) return 'nested';
  if (methods.some((m) => m.id !== candidate.id && m.parentId === candidate.id)) return 'has_children';
  return undefined;
}

/**
 * 校验默认下一跳资金来源 defaultFundingId：目标须存在、不能指自己、子池不能反向指回母钱包、不能与别的链路成环。
 * 返回出错码，合法返回 undefined。旧数据指向已删卡的悬空引用读取时忽略。
 */
export function defaultFundingError(
  methods: readonly MethodRef[],
  candidate: Pick<PaymentMethod, 'id' | 'parentId' | 'defaultFundingId'>,
): 'self' | 'missing' | 'parent' | 'cycle' | undefined {
  const target = candidate.defaultFundingId;
  if (!target) return undefined;
  if (target === candidate.id) return 'self';
  if (candidate.parentId && target === candidate.parentId) return 'parent';
  const byId = new Map(methods.map((m) => [m.id, m]));
  byId.set(candidate.id, {
    ...(byId.get(candidate.id) ?? { id: candidate.id, kind: 'other' as MethodKind }),
    parentId: candidate.parentId,
    defaultFundingId: target,
  });
  if (!byId.has(target)) return 'missing';
  const seen = new Set<string>([candidate.id]);
  let cur: string | undefined = target;
  while (cur) {
    if (seen.has(cur)) return 'cycle';
    seen.add(cur);
    cur = byId.get(cur)?.defaultFundingId;
  }
  return undefined;
}

/** 通道或子池编辑器里可选的默认下一跳资金来源：排除自己、母钱包以及选上去会成环的条目 */
export function defaultFundingOptions<T extends MethodRef>(methods: readonly T[], selfId: string, selfParentId?: string): T[] {
  const self = methods.find((m) => m.id === selfId);
  const layered = (m: T) => !self || m.id === self.defaultFundingId || !layerError(m, { ...self, parentId: selfParentId });
  const valid = methods.filter(
    (m) => m.id !== selfId && layered(m) && !defaultFundingError(methods, { id: selfId, parentId: selfParentId, defaultFundingId: m.id }),
  );
  const ownPockets = valid.filter((m) => m.parentId === selfId);
  const siblingPockets = selfParentId ? valid.filter((m) => m.parentId === selfParentId) : [];
  const externalCards = valid.filter((m) => !m.parentId && !isChannelKind(m.kind));
  const otherChannels = valid.filter((m) => !m.parentId && isChannelKind(m.kind));
  const rest = valid.filter((m) => !ownPockets.includes(m) && !siblingPockets.includes(m) && !externalCards.includes(m) && !otherChannels.includes(m));
  return [...ownPockets, ...siblingPockets, ...externalCards, ...otherChannels, ...rest];
}

/** 所有默认资金来源指向该账户的通道或子池（钱包/MCP 反向参考） */
export function channelsDefaultingTo<T extends Pick<PaymentMethod, 'id' | 'defaultFundingId'>>(methods: readonly T[], cardId: string): T[] {
  return methods.filter((m) => m.defaultFundingId === cardId && m.id !== cardId);
}

/**
 * 新建或切换订阅选中某个入口支付方式时，按通道配置自动推导默认路由（最多 3 跳）：
 * - 顶层通道（如 国区 App Store）指向另一个顶层通道（如 微信支付），且后者又配了默认资金源（如 零钱通 / 招行卡）→ 自动展开 3 跳；
 * - 顶层通道指向某个他属子资金池（如 微信零钱通）→ 自动补全中间跳为该子池的母钱包（微信支付）；
 * - 子资金池上的 defaultFundingId 仅作余额不足时的溢流兜底，表单选通道时停在该子池本身，不跳过它。
 */
export function resolveDefaultRoute(methods: readonly MethodRef[], entryId: string | undefined): PaymentRoute {
  if (!entryId) return {};
  const byId = new Map(methods.map((m) => [m.id, m]));
  const entry = byId.get(entryId);
  if (!entry || !isChannelMethod(entry)) return { methodId: entryId };
  const hop1Id = entry.defaultFundingId;
  if (!hop1Id || hop1Id === entryId) return { methodId: entryId };
  const hop1 = byId.get(hop1Id);
  if (!hop1) return { methodId: entryId };
  // 场景 1：入口通道直接默认指向某个其他母钱包的子资金池 → 自动补全母钱包作为中间跳
  if (hop1.parentId && hop1.parentId !== entryId && byId.has(hop1.parentId)) {
    return normalizeRoute({ methodId: entryId, viaMethodId: hop1.parentId, fundingMethodId: hop1Id });
  }
  // 场景 2：入口通道默认指向另一个顶层通道（如 国区 App Store → 微信支付），且后者有默认下一跳
  if (isChannelMethod(hop1) && hop1.defaultFundingId && hop1.defaultFundingId !== entryId && hop1.defaultFundingId !== hop1Id) {
    const hop2 = byId.get(hop1.defaultFundingId);
    if (hop2) {
      return normalizeRoute({ methodId: entryId, viaMethodId: hop1Id, fundingMethodId: hop2.id });
    }
  }
  return normalizeRoute({ methodId: entryId, fundingMethodId: hop1Id });
}

/** 表单里换了入口：带上新入口平时的来源；选回同一个入口时保留原来的路径 */
export function pickEntry(methods: readonly MethodRef[], route: PaymentRoute, id: string | undefined): PaymentRoute {
  return id === route.methodId ? route : resolveDefaultRoute(methods, id);
}

/** 校验一条路由：methodId/viaMethodId/fundingMethodId 不能错位、缺失依赖或重复自指 */
export function paymentRouteError(route: PaymentRoute): 'orphan_funding' | 'orphan_via' | 'same_method' | undefined {
  if (route.viaMethodId) {
    if (!route.methodId || !route.fundingMethodId) return 'orphan_via';
    if (route.viaMethodId === route.methodId || route.viaMethodId === route.fundingMethodId) return 'same_method';
  }
  if (route.fundingMethodId) {
    if (!route.methodId) return 'orphan_funding';
    if (route.methodId === route.fundingMethodId) return 'same_method';
  }
  return undefined;
}

/** 清理一条路由：无 methodId 时全清；去除重复节点；无有效 fundingMethodId 时清空 viaMethodId */
export function normalizeRoute(route: PaymentRoute): PaymentRoute {
  const methodId = route.methodId || undefined;
  if (!methodId) return { methodId: undefined, viaMethodId: undefined, fundingMethodId: undefined };
  let fundingMethodId = route.fundingMethodId && route.fundingMethodId !== methodId ? route.fundingMethodId : undefined;
  let viaMethodId = route.viaMethodId && route.viaMethodId !== methodId ? route.viaMethodId : undefined;
  if (viaMethodId && !fundingMethodId) {
    // 仅留中间跳、终极资金源被清空时，降级收拢为 2 跳（入口 → 原中间跳）
    fundingMethodId = viaMethodId;
    viaMethodId = undefined;
  }
  if (viaMethodId && viaMethodId === fundingMethodId) {
    viaMethodId = undefined;
  }
  return { methodId, viaMethodId, fundingMethodId };
}

/** 路由按扣款传导顺序展开的全部节点 ID（长度 0..3）：[入口, (中间通道), (最终资金池)] */
export function routeHops(route: PaymentRoute): string[] {
  const clean = normalizeRoute(route);
  if (!clean.methodId) return [];
  const out = [clean.methodId];
  if (clean.viaMethodId) out.push(clean.viaMethodId);
  if (clean.fundingMethodId) out.push(clean.fundingMethodId);
  return out;
}

/** 路由的最终出钱资金源 ID（3 跳或 2 跳均取 fundingMethodId，1 跳取 methodId） */
export function terminalFundingId(route: PaymentRoute): string | undefined {
  const clean = normalizeRoute(route);
  return clean.fundingMethodId ?? clean.methodId;
}

/** 判断一条路由的任意一跳是否涉及指定支付方式 */
export function routeUsesMethod(route: PaymentRoute, id: string): boolean {
  return routeHops(route).includes(id);
}

/** 判断两条路由是否等价 */
export function sameRoute(a: PaymentRoute, b: PaymentRoute): boolean {
  const na = normalizeRoute(a);
  const nb = normalizeRoute(b);
  return (
    (na.methodId ?? undefined) === (nb.methodId ?? undefined) &&
    (na.viaMethodId ?? undefined) === (nb.viaMethodId ?? undefined) &&
    (na.fundingMethodId ?? undefined) === (nb.fundingMethodId ?? undefined)
  );
}

function toRoutePoint(from: string, route: PaymentRoute): PaymentRoutePoint {
  const clean = normalizeRoute(route);
  return {
    from,
    ...(clean.methodId ? { methodId: clean.methodId } : {}),
    ...(clean.viaMethodId ? { viaMethodId: clean.viaMethodId } : {}),
    ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
  };
}

/** 压缩路由历史：按 from 升序并去掉相邻重复路由点，只剩 0~1 条时返回 undefined */
export function compactRouteHistory(points: readonly PaymentRoutePoint[] | undefined): PaymentRoutePoint[] | undefined {
  if (!Array.isArray(points) || !points.length) return undefined;
  const sorted = points
    .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
    .map((p) => toRoutePoint(p.from, p))
    .sort((a, b) => a.from.localeCompare(b.from));
  const compact: PaymentRoutePoint[] = [];
  for (const pt of sorted) {
    const prev = compact.at(-1);
    if (prev && prev.from === pt.from) {
      compact[compact.length - 1] = pt;
    } else if (!prev || !sameRoute(prev, pt)) {
      compact.push(pt);
    }
  }
  return compact.length > 1 ? compact : undefined;
}

/** 阶段的支付路由历史点（按 from 升序）；无历史或历史非法时用起点 + 当前路由构造单点 */
export function paymentRoutePoints(phase: Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>): PaymentRoutePoint[] {
  if (Array.isArray(phase.paymentHistory) && phase.paymentHistory.length) {
    const valid = phase.paymentHistory
      .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
      .map((p) => toRoutePoint(p.from, p))
      .sort((a, b) => a.from.localeCompare(b.from));
    if (valid.length) return valid;
  }
  return [toRoutePoint(phase.start, phase)];
}

/** 某一天在某个阶段上生效的支付路由（与 priceAt 完全同构：取 from <= day 的最新点，早于首点则取首点） */
export function paymentRouteAt(phase: Pick<Phase, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>, day: string): PaymentRoute {
  if (!Array.isArray(phase.paymentHistory) || !phase.paymentHistory.length) {
    return normalizeRoute({ methodId: phase.methodId, viaMethodId: phase.viaMethodId, fundingMethodId: phase.fundingMethodId });
  }
  const hist = phase.paymentHistory
    .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
    .sort((a, b) => a.from.localeCompare(b.from));
  if (!hist.length) {
    return normalizeRoute({ methodId: phase.methodId, viaMethodId: phase.viaMethodId, fundingMethodId: phase.fundingMethodId });
  }
  let cur = hist[0];
  for (const pt of hist) {
    if (pt.from <= day) cur = pt;
    else break;
  }
  return normalizeRoute({ methodId: cur.methodId, viaMethodId: cur.viaMethodId, fundingMethodId: cur.fundingMethodId });
}

/** day 当天生效的那条路由从哪天起算：两天返回同一个值，就是同一次更换管着的 */
export function routeSince(phase: Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>, day: string): string {
  const points = paymentRoutePoints(phase);
  return (points.findLast((p) => p.from <= day) ?? points[0]).from;
}

/** 覆写阶段当前生效路由点（修正当前记录，不新增历史分叉），并同步顶层字段与压缩后的 paymentHistory */
export function replaceCurrentRoute(
  phase: Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>,
  next: PaymentRoute,
  day: string,
): { methodId?: string; viaMethodId?: string; fundingMethodId?: string; paymentHistory?: PaymentRoutePoint[] } {
  const clean = normalizeRoute(next);
  if (!Array.isArray(phase.paymentHistory) || !phase.paymentHistory.length) {
    return { methodId: clean.methodId, viaMethodId: clean.viaMethodId, fundingMethodId: clean.fundingMethodId, paymentHistory: undefined };
  }
  const pts = paymentRoutePoints(phase);
  let targetIdx = 0;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].from <= day) targetIdx = i;
    else break;
  }
  const updated = pts.map((pt, i) => (i === targetIdx ? toRoutePoint(pt.from, clean) : pt));
  const compact = compactRouteHistory(updated);
  const latest = (compact ?? updated).at(-1)!;
  return {
    methodId: latest.methodId,
    viaMethodId: latest.viaMethodId,
    fundingMethodId: latest.fundingMethodId,
    paymentHistory: compact,
  };
}

/** 阶段内某条扣款的有效路由：单笔覆盖优先，其次按扣款日查 paymentHistory / 阶段路由 */
export function resolveChargeRoute(
  phase: Pick<Phase, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>,
  date: string,
  override?: { methodId?: string; viaMethodId?: string; fundingMethodId?: string },
): PaymentRoute {
  const base = paymentRouteAt(phase, date);
  if (override?.methodId) {
    // 单笔显式换了支付方式：除非同笔也显式给了下游跳，否则只有入口与原阶段相同时才继承原下游
    const sameEntry = override.methodId === base.methodId;
    const funding = override.fundingMethodId ?? (sameEntry ? base.fundingMethodId : undefined);
    const via = override.viaMethodId ?? (sameEntry && funding === base.fundingMethodId ? base.viaMethodId : undefined);
    return normalizeRoute({ methodId: override.methodId, viaMethodId: via, fundingMethodId: funding });
  }
  if (override?.fundingMethodId || override?.viaMethodId) {
    return normalizeRoute({
      methodId: base.methodId,
      viaMethodId: override.viaMethodId ?? (override.fundingMethodId ? undefined : base.viaMethodId),
      fundingMethodId: override.fundingMethodId ?? base.fundingMethodId,
    });
  }
  return base;
}

/**
 * 把一笔扣款的完整路由写成单笔覆盖，读回来（resolveChargeRoute）一定还是这条。
 * 缺一个字段表示沿用所在阶段；要表达「没有」时写成入口自身：
 * fundingMethodId = 入口，由入口自己出钱；viaMethodId = 入口，不经过中间钱包
 */
export function chargeOverride(base: PaymentRoute, route: PaymentRoute): PaymentRoute {
  const to = normalizeRoute(route);
  const from = normalizeRoute(base);
  if (!to.methodId) return {};
  const sameEntry = to.methodId === from.methodId;
  const noVia = sameEntry && !!to.fundingMethodId && to.fundingMethodId === from.fundingMethodId && !!from.viaMethodId;
  const viaMethodId = to.viaMethodId ?? (noVia ? to.methodId : undefined);
  const fundingMethodId = to.fundingMethodId ?? (sameEntry && from.fundingMethodId ? to.methodId : undefined);
  return { methodId: to.methodId, ...(viaMethodId ? { viaMethodId } : {}), ...(fundingMethodId ? { fundingMethodId } : {}) };
}

/** 校验单笔覆盖：与阶段路由同一套规则，另外允许 chargeOverride 的两种「写成入口自身」 */
export function chargeOverrideError(base: PaymentRoute, override: PaymentRoute): ReturnType<typeof paymentRouteError> {
  const methodId = override.methodId ?? base.methodId;
  const viaMethodId = override.viaMethodId === methodId ? undefined : override.viaMethodId;
  if (methodId && override.fundingMethodId === methodId && !viaMethodId) return undefined;
  return paymentRouteError({ methodId, viaMethodId, fundingMethodId: override.fundingMethodId });
}

/**
 * 在指定阶段里记录一条按生效日的路由变更（返回更新后的 paymentHistory 与最新顶层字段）。
 * 说的是「从 at 起都用它」：早于阶段开始日的从开始日算，at 到 today 之间原来的更换不再生效，today 之后排定的保留
 */
export function appendRouteHistory(
  phase: Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>,
  at: string,
  next: PaymentRoute,
  today: string,
): { methodId?: string; viaMethodId?: string; fundingMethodId?: string; paymentHistory?: PaymentRoutePoint[] } {
  const clean = normalizeRoute(next);
  const from = at < phase.start ? phase.start : at;
  const kept = paymentRoutePoints(phase).filter((p) => p.from < from || (p.from > from && p.from > today));
  const merged = [...kept, toRoutePoint(from, clean)].sort((a, b) => a.from.localeCompare(b.from));
  // 去掉相邻重复路由点，保持历史干净
  const compact: PaymentRoutePoint[] = [];
  for (const pt of merged) {
    const prev = compact.at(-1);
    if (prev && sameRoute(prev, pt)) continue;
    compact.push(pt);
  }
  const latest = compact.at(-1)!;
  return {
    methodId: latest.methodId,
    viaMethodId: latest.viaMethodId,
    fundingMethodId: latest.fundingMethodId,
    paymentHistory: compact.length > 1 ? compact : undefined,
  };
}

/** 支付方式显示标签带尾号（名字里已含尾号时不重复拼） */
export function methodWithLast4(m: Pick<PaymentMethod, 'name' | 'last4'>, displayName?: string): string {
  const label = displayName ?? m.name;
  return m.last4 && !label.includes(m.last4) ? `${label} •••• ${m.last4}` : label;
}

/**
 * 商城账户名里只留区分账号的部分：「国区 App Store (8613)」→「国区 8613」。旁边的图标已经说明是哪家商城，
 * 窄处写这个，多个账号也分得清；名字里只有产品名时原样返回。
 */
export function storeTag(m: Pick<PaymentMethod, 'name'>): string {
  const rest = m.name
    .replace(/app\s*store|google\s*play/gi, ' ')
    .replace(/[()（）[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return rest || m.name;
}

/** 名字放不下要换行时不从产品名中间断开：「美区 App Store」/「(studio)」 */
export const unbreakable = (name: string) => name.replace(/(app)\s(store)|(google)\s(play)/gi, (x) => x.replace(/\s/, '\u00a0'));

/** 路径上的一站：钱包与它里面的余额合成一站，一个账户只出现一次 */
export interface PathStop<T> {
  method: T;
  /** 钱从这个钱包里的哪一项出 */
  pocket?: T;
}

type Named = Pick<PaymentMethod, 'id' | 'name' | 'last4' | 'parentId'>;

/** 把入口、途经钱包、最终来源收成路径：来源就在前一站的钱包里时并进那一站 */
export function pathStops<T extends Pick<PaymentMethod, 'id' | 'parentId'>>(entry: T, via?: T, funding?: T): PathStop<T>[] {
  const stops: PathStop<T>[] = [{ method: entry }];
  for (const m of [via, funding]) {
    const last = stops[stops.length - 1];
    if (!m || m.id === last.method.id) continue;
    if (m.parentId === last.method.id) last.pocket = m;
    else stops.push({ method: m });
  }
  return stops;
}

/** 一站的名字：「微信支付 零钱」「Visa •••• 4821」；余额名里已带钱包名（PayPal 余额）时不重复 */
export function stopLabel<T extends Named>(stop: PathStop<T>): string {
  const { method, pocket } = stop;
  if (!pocket) return methodWithLast4(method);
  return pocket.name.includes(method.name) ? pocket.name : `${method.name} ${pocket.name}`;
}

/** 单独提到一个支付方式时的名字：钱包里的余额带上钱包名 */
export function methodLabel<T extends Named>(methods: readonly T[], m: T): string {
  const parent = parentWalletOf(methods, m);
  return stopLabel(parent ? { method: parent, pocket: m } : { method: m });
}

export function routeStops<T extends Pick<PaymentMethod, 'id' | 'parentId'>>(methods: readonly T[], route: PaymentRoute): PathStop<T>[] {
  const found = routeHops(route)
    .map((id) => methods.find((m) => m.id === id))
    .filter((m): m is T => !!m);
  if (!found.length) return [];
  // 只记了零钱、没记钱包时补上它的钱包
  const parent = found.length === 1 ? parentWalletOf(methods as readonly (T & { parentId?: string })[], found[0]) : undefined;
  if (parent) return [{ method: parent, pocket: found[0] }];
  return pathStops(found[0], found.length > 2 ? found[1] : undefined, found.length > 1 ? found[found.length - 1] : undefined);
}

/** 整条路径写成一行：国区 App Store › 微信支付 零钱 */
export function routeLabel<T extends Named>(methods: readonly T[], route: PaymentRoute): string {
  return routeStops(methods, route).map(stopLabel).join(' › ');
}

/** 选定入口后「钱从哪里出」的一个选项；route 是选中后的完整路径 */
export interface SourceOption {
  key: string;
  route: PaymentRoute;
  /** 用哪个支付方式的图标与名字 */
  id: string;
  /** 经哪个钱包（选项按它分组） */
  via?: string;
}

export const routeKey = (route: PaymentRoute): string => routeHops(route).join('>');

/**
 * 入口可选的扣款来源，一次选到底：账户自己、钱包里的各项余额、银行卡，应用商店还可以经某个钱包再到余额或卡。
 * 直接刷卡没有「来源」可选，返回空。current 不在常规选项里（旧数据、少见组合）时补在最后，保证当前值总能显示。
 */
export function sourceOptions<T extends MethodRef & Pick<PaymentMethod, 'balance'>>(
  methods: readonly T[],
  entryId: string | undefined,
  current?: PaymentRoute,
): SourceOption[] {
  const entry = methods.find((m) => m.id === entryId);
  if (!entry || !isChannelMethod(entry)) return [];
  const out: SourceOption[] = [];
  const add = (route: PaymentRoute, id: string, via?: string) => {
    const key = routeKey(route);
    if (!out.some((o) => o.key === key)) out.push({ key, route: normalizeRoute(route), id, ...(via ? { via } : {}) });
  };
  const cards = (first?: string) => {
    const list = methods.filter((m) => !m.parentId && !isChannelKind(m.kind));
    return first ? [...list.filter((m) => m.id === first), ...list.filter((m) => m.id !== first)] : list;
  };
  for (const p of subPocketsOf(methods, entry.id)) add({ methodId: entry.id, fundingMethodId: p.id }, p.id);
  for (const c of cards(entry.defaultFundingId)) add({ methodId: entry.id, fundingMethodId: c.id }, c.id);
  if (isStoreKind(entry.kind)) {
    for (const w of methods.filter((m) => m.id !== entry.id && isChannelMethod(m) && !isStoreKind(m.kind))) {
      const pockets = subPocketsOf(methods, w.id);
      if (!pockets.length && (w.balance != null || !w.defaultFundingId)) add({ methodId: entry.id, fundingMethodId: w.id }, w.id, w.id);
      for (const p of pockets) add({ methodId: entry.id, viaMethodId: w.id, fundingMethodId: p.id }, p.id, w.id);
      for (const c of cards(w.defaultFundingId)) add({ methodId: entry.id, viaMethodId: w.id, fundingMethodId: c.id }, c.id, w.id);
    }
  }
  if (current?.methodId === entry.id) {
    const clean = normalizeRoute(current);
    const end = terminalFundingId(clean);
    if (end && end !== entry.id && methods.some((m) => m.id === end)) add(clean, end, clean.viaMethodId);
  }
  add({ methodId: entry.id }, entry.id);
  return out;
}

/** 商城账户：可以绑资金账户，也可以绑支付钱包 */
export const isStoreKind = (kind: MethodKind) => KIND_LAYER[kind] === 'store';

const fromHops = (hops: readonly string[]): PaymentRoute =>
  normalizeRoute({
    methodId: hops[0],
    viaMethodId: hops.length > 2 ? hops[1] : undefined,
    fundingMethodId: hops.length > 1 ? hops[hops.length - 1] : undefined,
  });

/** 渠道 behind.methodId 改从别处扣：它之前的部分不变，之后换成 behind 的。路径不经过这个渠道时返回 undefined */
export function rerouteChannel(route: PaymentRoute, behind: PaymentRoute): PaymentRoute | undefined {
  const hops = routeHops(route);
  const at = behind.methodId ? hops.indexOf(behind.methodId) : -1;
  return at < 0 ? undefined : fromHops([...hops.slice(0, at), ...routeHops(behind)]);
}

/**
 * 出钱的 fromId 换成 toId，途经的商店和钱包尽量不变：微信支付里的零钱换成银行卡，仍是微信支付刷那张卡；
 * 换成另一个钱包或它的余额时，原来的钱包随之换掉。最终不是从 fromId 出钱时返回 undefined。
 */
export function replaceSource(methods: readonly MethodRef[], route: PaymentRoute, fromId: string, toId: string): PaymentRoute | undefined {
  if (terminalFundingId(route) !== fromId) return undefined;
  const to = methods.find((m) => m.id === toId);
  if (!to) return undefined;
  const parent = parentWalletOf(methods, to);
  const tail = parent ? [parent.id, to.id] : routeHops(resolveDefaultRoute(methods, to.id));
  const kept = routeHops(route).slice(0, -1);
  if (parent || isChannelMethod(to)) {
    const last = methods.find((m) => m.id === kept[kept.length - 1]);
    if (last && !isStoreKind(last.kind)) kept.pop();
  }
  return fromHops([...kept, ...tail].slice(0, 3));
}

/** 让 entry 的默认来源正好是 route 时 defaultFundingId 该写什么；写不出来（钱包自己的默认来源不同）时返回 undefined */
export function defaultFundingFor(methods: readonly MethodRef[], route: PaymentRoute): string | null | undefined {
  const clean = normalizeRoute(route);
  if (!clean.fundingMethodId) return null;
  // 现在的设置已经能得出这条路径时保持不变
  const cur = methods.find((m) => m.id === clean.methodId)?.defaultFundingId;
  return [cur, clean.fundingMethodId, clean.viaMethodId].find(
    (id) =>
      id &&
      routeKey(
        resolveDefaultRoute(
          methods.map((m) => (m.id === clean.methodId ? { ...m, defaultFundingId: id } : m)),
          clean.methodId,
        ),
      ) === routeKey(clean),
  );
}
