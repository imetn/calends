// 支付通道、复合钱包子资金池与有界三跳资金链路：纯函数，浏览器与 Worker 共用；不依赖 billing.ts 避免循环引用。
//
// 核心约定（Single Source of Truth）：
// - 订阅/阶段/单笔上的 methodId 是「直接扣款入口 / 账单签约平台」（直刷卡时就是卡，经商店/钱包/Apple Pay 时就是通道）；
// - viaMethodId（可选）是三跳链路里的「中间转发钱包/通道」（如 国区 App Store → 微信支付 → 招行卡/零钱通 里的微信支付）；
// - fundingMethodId（可选）是「背后兜底或实际出钱的最终资金池/底层卡」；undefined 严格表示仅靠 methodId 自身扣款；
// - PaymentMethod.parentId 表达「内部子资金池归属」（微信→零钱/零钱通/分付，支付宝→余额/余额宝/花呗），外部银行卡始终独立；
// - PaymentMethod.poolRole 区分储值余额池 ('stored') 与信用/后付额度池 ('credit')，防止花呗/分付误算余额续航；
// - paymentHistory 按生效日记录换绑路由历史（同 priceHistory），确保历史扣款与报表不被后续换卡篡改；
// - PaymentMethod.defaultFundingId 在顶层通道上作表单预填与溢流兜底，在子资金池上作余额不足顺延兜底。
import {
  BALANCE_KINDS,
  CHANNEL_KINDS,
  WALLET_CONTAINER_KINDS,
  type MethodKind,
  type PaymentMethod,
  type PaymentRoutePoint,
  type Phase,
  type Subscription,
} from './types.ts';

type MethodRef = Pick<PaymentMethod, 'id' | 'kind' | 'parentId' | 'poolRole' | 'defaultFundingId'>;

export interface PaymentRoute {
  methodId?: string;
  viaMethodId?: string;
  fundingMethodId?: string;
}

/** 该支付方式类型是否为中间扣款通道（App Store / Google Play / Apple Pay / PayPal / 支付宝 / 微信） */
export function isChannelKind(kind: MethodKind): boolean {
  return CHANNEL_KINDS.includes(kind);
}

/** 支付方式对象是否为顶层中间扣款通道（子资金池不视为独立中转通道） */
export function isChannelMethod(m: Pick<PaymentMethod, 'kind' | 'parentId'> | undefined): boolean {
  return !!m && !m.parentId && isChannelKind(m.kind);
}

/** 该支付方式类型是否为常见内置多资金池的超级钱包（微信 / 支付宝 / PayPal） */
export function isWalletContainerKind(kind: MethodKind): boolean {
  return WALLET_CONTAINER_KINDS.includes(kind);
}

/** 该支付方式是否为归属于某个母钱包的内部子资金池 */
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

/** 选完扣款通道后可选的下游资金来源：排除自身（以及同为应用商店平台的互选）；同母钱包子池排最前，其次外部终端卡，最后其他通道 */
export function fundingCandidates<T extends Pick<PaymentMethod, 'id' | 'kind' | 'parentId'>>(methods: readonly T[], channelId: string | undefined): T[] {
  if (!channelId) return [];
  const self = methods.find((m) => m.id === channelId);
  const selfIsStore = self?.kind === 'appstore' || self?.kind === 'googleplay';
  const list = methods.filter((m) => {
    if (m.id === channelId) return false;
    if (selfIsStore && (m.kind === 'appstore' || m.kind === 'googleplay')) return false;
    return true;
  });
  const ownPockets = list.filter((m) => m.parentId === channelId);
  const externalCards = list.filter((m) => !m.parentId && !isChannelKind(m.kind));
  const otherPockets = list.filter((m) => !!m.parentId && m.parentId !== channelId);
  const otherChannels = list.filter((m) => !m.parentId && isChannelKind(m.kind));
  return [...ownPockets, ...externalCards, ...otherChannels, ...otherPockets];
}

/** 通道或子池编辑器里可选的默认下一跳资金来源：排除自己、母钱包以及选上去会成环的条目 */
export function defaultFundingOptions<T extends MethodRef>(methods: readonly T[], selfId: string, selfParentId?: string): T[] {
  const valid = methods.filter((m) => m.id !== selfId && !defaultFundingError(methods, { id: selfId, parentId: selfParentId, defaultFundingId: m.id }));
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

/** 在指定阶段里记录一条按生效日的路由变更（返回更新后的 paymentHistory 与最新顶层字段） */
export function appendRouteHistory(
  phase: Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>,
  at: string,
  next: PaymentRoute,
): { methodId?: string; viaMethodId?: string; fundingMethodId?: string; paymentHistory?: PaymentRoutePoint[] } {
  const clean = normalizeRoute(next);
  const basePoints = paymentRoutePoints(phase);
  const filtered = basePoints.filter((p) => p.from !== at);
  const merged = [...filtered, toRoutePoint(at, clean)].sort((a, b) => a.from.localeCompare(b.from));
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

export interface TopologyRoles {
  /** 是否存在任意 3 跳链路（触发自适应 4 列拓扑：资金池 → 支付钱包 → 应用商店 → 活跃订阅） */
  hasThreeHop: boolean;
  /** 第 1 列「资金池 / 资金来源」：所有终端卡、钱包内置子资金池，以及未挂上游卡的独立/兜底型钱包与商店账户 */
  sourceIds: Set<string>;
  /** 4 列模式下的第 2 列「支付钱包」：位于资金池与应用商店之间（或作为钱包层中转）的通道 */
  walletIds: Set<string>;
  /** 第 2 列（3 列模式）或第 3 列（4 列模式）「支付通道 / 应用商店」 */
  channelIds: Set<string>;
  /** 兼容工具：将任意中转节点追溯到对应的第 1 列根资金来源（无活跃链路时仅参考 defaultFundingId） */
  sourceRootOf: (id: string) => string | undefined;
}

/**
 * 按账本里的真实资金流向划分每个支付方式的拓扑语义角色（严格满足各列互斥、每个节点至多出现一次）：
 * - 子资金池（parentId 非空）与终端银行/虚拟卡永远锚定在最左列「资金池」；
 * - 存在 3 跳链路 [store, wallet, pool] 时自动启用 4 语义列：
 *   - walletIds 承接中间层钱包（viaMethodId）及所有钱包/卡包类通道（wechat / alipay / paypal / applepay，且本身有上游资金池）；
 *   - channelIds 承接外层应用商店/签约平台（appstore / googleplay 等）；
 * - 无 3 跳链路时保持紧凑 3 语义列（walletIds 为空，所有中转通道留在 channelIds）；
 * - 未绑定任何上游资金池、也没有启用子池的独立钱包/商店直接留在 sourceIds，杜绝节点分裂重复。
 */
export function classifyTopologyRoles(methods: readonly MethodRef[], activeRoutes: readonly PaymentRoute[]): TopologyRoles {
  const byId = new Map(methods.map((m) => [m.id, m]));
  const hasChildren = new Set<string>();
  for (const m of methods) {
    if (m.parentId && byId.has(m.parentId)) hasChildren.add(m.parentId);
  }

  const hasActiveUpstream = new Set<string>();
  const activeUpstreamOf = new Map<string, string>();
  const viaLayerIds = new Set<string>();
  const storeLayerIds = new Set<string>();
  const fundsOtherChannel = new Set<string>();
  const hasConfiguredUpstream = new Set<string>();
  let hasThreeHop = false;

  for (const raw of activeRoutes) {
    const r = normalizeRoute(raw);
    if (!r.methodId || !byId.has(r.methodId)) continue;
    const fundingValid = !!r.fundingMethodId && byId.has(r.fundingMethodId);
    const viaValid = !!r.viaMethodId && byId.has(r.viaMethodId);
    if (viaValid && fundingValid) {
      hasThreeHop = true;
      storeLayerIds.add(r.methodId);
      viaLayerIds.add(r.viaMethodId!);
      hasActiveUpstream.add(r.methodId);
      hasActiveUpstream.add(r.viaMethodId!);
      if (!activeUpstreamOf.has(r.methodId)) activeUpstreamOf.set(r.methodId, r.viaMethodId!);
      if (!activeUpstreamOf.has(r.viaMethodId!)) activeUpstreamOf.set(r.viaMethodId!, r.fundingMethodId!);
      fundsOtherChannel.add(r.viaMethodId!);
      fundsOtherChannel.add(r.fundingMethodId!);
    } else if (fundingValid) {
      hasActiveUpstream.add(r.methodId);
      if (!activeUpstreamOf.has(r.methodId)) activeUpstreamOf.set(r.methodId, r.fundingMethodId!);
      fundsOtherChannel.add(r.fundingMethodId!);
    }
  }

  for (const m of methods) {
    if (m.parentId) continue; // 子池的 defaultFundingId 仅作余额顺延兜底，不把子池变成中转通道
    if (!m.defaultFundingId || m.defaultFundingId === m.id || !byId.has(m.defaultFundingId)) continue;
    hasConfiguredUpstream.add(m.id);
    fundsOtherChannel.add(m.defaultFundingId);
    // 若配置了 3 跳默认链路（如 国区 App Store → 微信支付 → 招行卡/零钱通），即使暂时 0 活跃订阅也识别 3 跳角色
    const mid = byId.get(m.defaultFundingId);
    if (mid && !mid.parentId && isChannelKind(mid.kind) && mid.defaultFundingId && byId.has(mid.defaultFundingId)) {
      hasThreeHop = true;
      storeLayerIds.add(m.id);
      viaLayerIds.add(mid.id);
    }
  }

  const sourceIds = new Set<string>();
  const walletIds = new Set<string>();
  const channelIds = new Set<string>();

  for (const m of methods) {
    // 内部子资金池永远锚定在最左列「资金池」
    if (m.parentId && byId.has(m.parentId)) {
      sourceIds.add(m.id);
      continue;
    }
    const isPassThrough =
      hasChildren.has(m.id) || viaLayerIds.has(m.id) || hasActiveUpstream.has(m.id) || (hasConfiguredUpstream.has(m.id) && !fundsOtherChannel.has(m.id));

    if (!isPassThrough) {
      sourceIds.add(m.id);
      continue;
    }
    if (hasThreeHop) {
      const isWalletRole =
        viaLayerIds.has(m.id) || (!storeLayerIds.has(m.id) && (hasChildren.has(m.id) || ['wechat', 'alipay', 'paypal', 'applepay'].includes(m.kind)));
      if (isWalletRole) walletIds.add(m.id);
      else channelIds.add(m.id);
    } else {
      channelIds.add(m.id);
    }
  }

  const sourceRootOf = (id: string): string | undefined => {
    if (sourceIds.has(id)) return id;
    const seen = new Set<string>([id]);
    let cur = activeUpstreamOf.get(id) ?? byId.get(id)?.defaultFundingId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (sourceIds.has(cur)) return cur;
      cur = activeUpstreamOf.get(cur) ?? byId.get(cur)?.defaultFundingId;
    }
    return undefined;
  };

  return { hasThreeHop, sourceIds, walletIds, channelIds, sourceRootOf };
}

/** 判断账本里是否存在多层支付关系（有任一子资金池、订阅路由、历史或通道默认配置） */
export function hasPaymentChains(
  methods: readonly Pick<PaymentMethod, 'parentId' | 'defaultFundingId'>[],
  subscriptions: readonly Pick<Subscription, 'viaMethodId' | 'fundingMethodId' | 'paymentHistory' | 'phases' | 'payments'>[],
): boolean {
  if (methods.some((m) => !!m.defaultFundingId || !!m.parentId)) return true;
  for (const s of subscriptions) {
    if (s.fundingMethodId || s.viaMethodId || s.paymentHistory?.some((p) => !!p.fundingMethodId || !!p.viaMethodId)) return true;
    if (s.payments?.some((p) => !!p.fundingMethodId || !!p.viaMethodId)) return true;
    if (
      s.phases?.some(
        (ph) =>
          !!ph.fundingMethodId ||
          !!ph.viaMethodId ||
          ph.paymentHistory?.some((p) => !!p.fundingMethodId || !!p.viaMethodId) ||
          ph.payments?.some((p) => !!p.fundingMethodId || !!p.viaMethodId),
      )
    ) {
      return true;
    }
  }
  return false;
}
