// 支付通道与资金来源（双维度支付链路）：纯函数，浏览器与 Worker 共用；不依赖 billing.ts 避免循环引用。
//
// 核心约定（Single Source of Truth）：
// - 订阅/阶段/单笔上的 methodId 是「直接扣款入口」（直刷卡时就是卡，经商店/钱包/Apple Pay 时就是通道）；
// - fundingMethodId（可选）是「背后兜底或实际出钱的底层资金卡」；undefined 严格表示仅靠 methodId 自身扣款；
// - paymentHistory 按生效日记录换绑卡历史（同 priceHistory），确保历史扣款与报表不被后续换卡篡改；
// - PaymentMethod.defaultFundingId 仅作为表单选通道时的预填快捷值，不隐式改写既有订阅归属。
import { CHANNEL_KINDS, type MethodKind, type PaymentMethod, type PaymentRoutePoint, type Phase, type Subscription } from './types.ts';

type MethodRef = Pick<PaymentMethod, 'id' | 'kind' | 'defaultFundingId'>;

export interface PaymentRoute {
  methodId?: string;
  fundingMethodId?: string;
}

/** 该支付方式类型是否为中间扣款通道（App Store / Google Play / Apple Pay / PayPal / 支付宝 / 微信） */
export function isChannelKind(kind: MethodKind): boolean {
  return CHANNEL_KINDS.includes(kind);
}

/** 支付方式对象是否为中间扣款通道 */
export function isChannelMethod(m: Pick<PaymentMethod, 'kind'> | undefined): boolean {
  return !!m && isChannelKind(m.kind);
}

/**
 * 校验通道的 defaultFundingId：目标须存在、不能指自己、不能与别的通道成环。
 * 返回出错码，合法返回 undefined。旧数据指向已删卡的悬空引用读取时忽略。
 */
export function defaultFundingError(
  methods: readonly MethodRef[],
  candidate: Pick<PaymentMethod, 'id' | 'defaultFundingId'>,
): 'self' | 'missing' | 'cycle' | undefined {
  const target = candidate.defaultFundingId;
  if (!target) return undefined;
  if (target === candidate.id) return 'self';
  const byId = new Map(methods.map((m) => [m.id, m]));
  byId.set(candidate.id, { ...(byId.get(candidate.id) ?? { id: candidate.id, kind: 'other' as MethodKind }), defaultFundingId: target });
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

/** 选完扣款通道后可选的底层资金来源：排除通道自身；终端卡（信用卡/储蓄卡/预付卡等）优先排在前面 */
export function fundingCandidates<T extends Pick<PaymentMethod, 'id' | 'kind'>>(methods: readonly T[], channelId: string | undefined): T[] {
  if (!channelId) return [];
  const list = methods.filter((m) => m.id !== channelId);
  return [...list.filter((m) => !isChannelKind(m.kind)), ...list.filter((m) => isChannelKind(m.kind))];
}

/** 通道编辑器里可选的默认资金来源：排除自己以及选上去会成环的条目，终端卡排前 */
export function defaultFundingOptions<T extends MethodRef>(methods: readonly T[], selfId: string): T[] {
  const valid = methods.filter((m) => m.id !== selfId && !defaultFundingError(methods, { id: selfId, defaultFundingId: m.id }));
  return [...valid.filter((m) => !isChannelKind(m.kind)), ...valid.filter((m) => isChannelKind(m.kind))];
}

/** 所有默认资金来源指向该卡的通道（钱包/MCP 反向参考） */
export function channelsDefaultingTo<T extends Pick<PaymentMethod, 'id' | 'defaultFundingId'>>(methods: readonly T[], cardId: string): T[] {
  return methods.filter((m) => m.defaultFundingId === cardId && m.id !== cardId);
}

/** 校验一条路由：(methodId, fundingMethodId) 不能自指；未填 methodId 时不能单填 fundingMethodId */
export function paymentRouteError(route: PaymentRoute): 'orphan_funding' | 'same_method' | undefined {
  if (!route.fundingMethodId) return undefined;
  if (!route.methodId) return 'orphan_funding';
  if (route.methodId === route.fundingMethodId) return 'same_method';
  return undefined;
}

/** 清理一条路由：若无有效 methodId 或两端相同，清除 fundingMethodId */
export function normalizeRoute(route: PaymentRoute): PaymentRoute {
  if (!route.methodId || !route.fundingMethodId || route.methodId === route.fundingMethodId) {
    return { methodId: route.methodId, fundingMethodId: undefined };
  }
  return { methodId: route.methodId, fundingMethodId: route.fundingMethodId };
}

/** 判断两条路由是否等价 */
export function sameRoute(a: PaymentRoute, b: PaymentRoute): boolean {
  return (a.methodId ?? undefined) === (b.methodId ?? undefined) && (a.fundingMethodId ?? undefined) === (b.fundingMethodId ?? undefined);
}

/** 压缩路由历史：按 from 升序并去掉相邻重复路由点，只剩 0~1 条时返回 undefined */
export function compactRouteHistory(points: readonly PaymentRoutePoint[] | undefined): PaymentRoutePoint[] | undefined {
  if (!Array.isArray(points) || !points.length) return undefined;
  const sorted = points
    .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
    .map((p) => {
      const clean = normalizeRoute({ methodId: p.methodId, fundingMethodId: p.fundingMethodId });
      return {
        from: p.from,
        ...(clean.methodId ? { methodId: clean.methodId } : {}),
        ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
      };
    })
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
export function paymentRoutePoints(phase: Pick<Phase, 'start' | 'methodId' | 'fundingMethodId' | 'paymentHistory'>): PaymentRoutePoint[] {
  if (Array.isArray(phase.paymentHistory) && phase.paymentHistory.length) {
    const valid = phase.paymentHistory
      .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
      .map((p) => {
        const clean = normalizeRoute({ methodId: p.methodId, fundingMethodId: p.fundingMethodId });
        return {
          from: p.from,
          ...(clean.methodId ? { methodId: clean.methodId } : {}),
          ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
        };
      })
      .sort((a, b) => a.from.localeCompare(b.from));
    if (valid.length) return valid;
  }
  const clean = normalizeRoute({ methodId: phase.methodId, fundingMethodId: phase.fundingMethodId });
  return [
    {
      from: phase.start,
      ...(clean.methodId ? { methodId: clean.methodId } : {}),
      ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
    },
  ];
}

/** 某一天在某个阶段上生效的支付路由（与 priceAt 完全同构：取 from <= day 的最新点，早于首点则取首点） */
export function paymentRouteAt(phase: Pick<Phase, 'methodId' | 'fundingMethodId' | 'paymentHistory'>, day: string): PaymentRoute {
  if (!Array.isArray(phase.paymentHistory) || !phase.paymentHistory.length) {
    return normalizeRoute({ methodId: phase.methodId, fundingMethodId: phase.fundingMethodId });
  }
  const hist = phase.paymentHistory
    .filter((p): p is PaymentRoutePoint => !!p && typeof p.from === 'string' && p.from.length > 0)
    .sort((a, b) => a.from.localeCompare(b.from));
  if (!hist.length) {
    return normalizeRoute({ methodId: phase.methodId, fundingMethodId: phase.fundingMethodId });
  }
  let cur = hist[0];
  for (const pt of hist) {
    if (pt.from <= day) cur = pt;
    else break;
  }
  return normalizeRoute({ methodId: cur.methodId, fundingMethodId: cur.fundingMethodId });
}

/** 覆写阶段当前生效路由点（修正当前记录，不新增历史分叉），并同步顶层字段与压缩后的 paymentHistory */
export function replaceCurrentRoute(
  phase: Pick<Phase, 'start' | 'methodId' | 'fundingMethodId' | 'paymentHistory'>,
  next: PaymentRoute,
  day: string,
): { methodId?: string; fundingMethodId?: string; paymentHistory?: PaymentRoutePoint[] } {
  const clean = normalizeRoute(next);
  if (!Array.isArray(phase.paymentHistory) || !phase.paymentHistory.length) {
    return { methodId: clean.methodId, fundingMethodId: clean.fundingMethodId, paymentHistory: undefined };
  }
  const pts = paymentRoutePoints(phase);
  let targetIdx = 0;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].from <= day) targetIdx = i;
    else break;
  }
  const updated = pts.map((pt, i) =>
    i === targetIdx
      ? {
          from: pt.from,
          ...(clean.methodId ? { methodId: clean.methodId } : {}),
          ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
        }
      : pt,
  );
  const compact = compactRouteHistory(updated);
  const latest = (compact ?? updated).at(-1)!;
  return {
    methodId: latest.methodId,
    fundingMethodId: latest.fundingMethodId,
    paymentHistory: compact,
  };
}

/** 阶段内某条扣款的有效路由：单笔覆盖优先，其次按扣款日查 paymentHistory / 阶段路由 */
export function resolveChargeRoute(
  phase: Pick<Phase, 'methodId' | 'fundingMethodId' | 'paymentHistory'>,
  date: string,
  override?: { methodId?: string; fundingMethodId?: string },
): PaymentRoute {
  const base = paymentRouteAt(phase, date);
  if (override?.methodId) {
    // 单笔显式换了支付方式：除非同笔也显式给了 fundingMethodId，否则不继承原通道的底层卡
    const funding = override.fundingMethodId ?? (override.methodId === base.methodId ? base.fundingMethodId : undefined);
    return normalizeRoute({ methodId: override.methodId, fundingMethodId: funding });
  }
  if (override?.fundingMethodId) {
    return normalizeRoute({ methodId: base.methodId, fundingMethodId: override.fundingMethodId });
  }
  return base;
}

/** 在指定阶段里记录一条按生效日的路由变更（返回更新后的 paymentHistory 与最新顶层字段） */
export function appendRouteHistory(
  phase: Pick<Phase, 'start' | 'methodId' | 'fundingMethodId' | 'paymentHistory'>,
  at: string,
  next: PaymentRoute,
): { methodId?: string; fundingMethodId?: string; paymentHistory?: PaymentRoutePoint[] } {
  const clean = normalizeRoute(next);
  const basePoints = paymentRoutePoints(phase);
  const filtered = basePoints.filter((p) => p.from !== at);
  const merged = [
    ...filtered,
    {
      from: at,
      ...(clean.methodId ? { methodId: clean.methodId } : {}),
      ...(clean.fundingMethodId ? { fundingMethodId: clean.fundingMethodId } : {}),
    },
  ].sort((a, b) => a.from.localeCompare(b.from));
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
  /** 第 1 列「资金来源」：所有终端卡，以及未挂上游卡的独立/兜底型钱包与商店账户 */
  sourceIds: Set<string>;
  /** 第 2 列「支付通道」：真正处于上游资金来源与订阅之间的中转平台 */
  channelIds: Set<string>;
  /** 罕见三级链（卡 → 通道 A → 通道 B → 订阅）中，把通道 A 映射到第 1 列的根资金来源 */
  sourceRootOf: (id: string) => string | undefined;
}

/**
 * 按账本里的真实资金流向划分每个支付方式的拓扑角色（严格满足 sourceIds ∩ channelIds = ∅）：
 * - 只要有活跃订阅经某方式且挂了上游资金来源，或配置了 defaultFundingId 且未再为其他通道兜底，它就是第 2 列中转通道；
 * - 其余支付方式（银行/虚拟卡、以及未绑底卡的微信/支付宝/独立余额商店，含同时给其他通道兜底且自身直付的混合账户）均归位第 1 列资金来源，
 *   彻底杜绝同一支付方式同时出现在左列与中列的分裂重复。
 */
export function classifyTopologyRoles(methods: readonly MethodRef[], activeRoutes: readonly PaymentRoute[]): TopologyRoles {
  const byId = new Map(methods.map((m) => [m.id, m]));
  const hasActiveUpstream = new Set<string>();
  const activeUpstreamOf = new Map<string, string>();
  const fundsOtherChannel = new Set<string>();
  const hasConfiguredUpstream = new Set<string>();

  for (const r of activeRoutes) {
    if (!r.methodId || !r.fundingMethodId || r.methodId === r.fundingMethodId) continue;
    if (!byId.has(r.methodId) || !byId.has(r.fundingMethodId)) continue;
    hasActiveUpstream.add(r.methodId);
    if (!activeUpstreamOf.has(r.methodId)) activeUpstreamOf.set(r.methodId, r.fundingMethodId);
    fundsOtherChannel.add(r.fundingMethodId);
  }
  for (const m of methods) {
    if (!m.defaultFundingId || m.defaultFundingId === m.id || !byId.has(m.defaultFundingId)) continue;
    hasConfiguredUpstream.add(m.id);
    fundsOtherChannel.add(m.defaultFundingId);
  }

  const sourceIds = new Set<string>();
  const channelIds = new Set<string>();
  for (const m of methods) {
    const isPassThrough = hasActiveUpstream.has(m.id) || (hasConfiguredUpstream.has(m.id) && !fundsOtherChannel.has(m.id));
    if (isPassThrough) channelIds.add(m.id);
    else sourceIds.add(m.id);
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

  return { sourceIds, channelIds, sourceRootOf };
}

/** 判断账本里是否存在两层支付关系（有任一订阅、历史或通道默认配置） */
export function hasPaymentChains(
  methods: readonly Pick<PaymentMethod, 'defaultFundingId'>[],
  subscriptions: readonly Pick<Subscription, 'fundingMethodId' | 'paymentHistory' | 'phases' | 'payments'>[],
): boolean {
  if (methods.some((m) => !!m.defaultFundingId)) return true;
  for (const s of subscriptions) {
    if (s.fundingMethodId || s.paymentHistory?.some((p) => !!p.fundingMethodId)) return true;
    if (s.payments?.some((p) => !!p.fundingMethodId)) return true;
    if (s.phases?.some((ph) => !!ph.fundingMethodId || ph.paymentHistory?.some((p) => !!p.fundingMethodId) || ph.payments?.some((p) => !!p.fundingMethodId))) {
      return true;
    }
  }
  return false;
}
