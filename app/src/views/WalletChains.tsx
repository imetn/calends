import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { activePhases, currentPhase, currentPrice, cycleLabel, diffDays, monthlyTotal, type Runway } from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { convertedTotal, formatTotal, sumTotals, type FxTotal } from '../../../shared/fx-total.ts';
import { cnDateAuto, money } from '../../../shared/format.ts';
import { toBaseAt } from '../../../shared/fx.ts';
import { t } from '../../../shared/i18n.ts';
import {
  channelsDefaultingTo,
  classifyTopologyRoles,
  defaultFundingOptions,
  fundingCandidates,
  isChannelMethod,
  isCreditPool,
  methodWithLast4,
  normalizeRoute,
  parentWalletOf,
  paymentRouteAt,
  routeHops,
  subPocketsOf,
  type PaymentRoute,
} from '../../../shared/payment-chain.ts';
import { batchRebindFunding } from '../../../shared/phases.ts';
import type { AppState, MethodKind, PaymentMethod, Subscription } from '../../../shared/types.ts';
import { CopyImageButton } from '../components/CopyImageButton.tsx';
import { DatePicker } from '../components/DatePicker.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { FxAmount } from '../components/FxAmount.tsx';
import { Icon } from '../components/icons.tsx';
import { Seg, Toggle, useWidth } from '../components/inputs.tsx';
import { MethodMark, SubIcon } from '../components/marks.tsx';
import { MethodPicker } from '../components/MethodPicker.tsx';
import { Sheet } from '../components/overlays.tsx';
import { CardTitle, Cell, Group, IconButton, Metric, MetricCards } from '../components/ui.tsx';
import { liveSubs, methodName, methodTint, tint } from '../derive.ts';
import { useSnapshotRender } from '../snapshot-render.tsx';
import { snapshotCard } from '../snapshot.ts';
import { getState, saveMethod, saveSubsBatch } from '../store.ts';
import { run } from '../toast.ts';

interface ViaBranch {
  key: string;
  /** 通道链路（2 跳为 [通道]，3 跳为 [应用商店, 支付钱包]） */
  channels: PaymentMethod[];
  subs: Subscription[];
}

interface FundingNode {
  card: PaymentMethod;
  direct: Subscription[];
  viaBranches: ViaBranch[];
  /** 直接从本资金池连向的中转节点（钱包或通道，含 0 订阅的默认指向） */
  linkedChannels: PaymentMethod[];
  /** 本资金池对应的全部去重活跃阶段，供精确按资金池币种计算月支出 */
  matchedPhases: Subscription[];
}

interface ChainRoute {
  key: string;
  sub: Subscription;
  phase: Subscription;
  /** 第 1 列：终极资金池 / 独立来源 */
  cardId?: string;
  /** 4 列模式第 2 列：中间支付钱包（微信 / 支付宝 / PayPal / Apple Pay） */
  walletId?: string;
  /** 3 列模式第 2 列 / 4 列模式第 3 列：应用商店或通道 */
  channelId?: string;
  monthlyBase: number;
  subPriceText: string;
  hasHistory: boolean;
  /** 扣款顺序完整节点 ID（[入口, 中间钱包?, 最终资金池?]） */
  rawHops: string[];
}

type FocusNode = { kind: 'card' | 'wallet' | 'channel' | 'sub'; id: string } | null;

const DIRECT_CH_ID = '__direct__';

/** 品牌支付通道未自定义颜色时的默认语义色（与图标色相一致） */
const KIND_TOPO_COLOR: Partial<Record<MethodKind, string>> = {
  wechat: 'var(--green-9)',
  alipay: 'var(--blue-9)',
  paypal: 'var(--blue-9)',
  appstore: 'var(--indigo-9)',
  googleplay: 'var(--teal-9)',
  applepay: 'var(--slate-9)',
};

interface InsightPart {
  text: string;
  tone?: 'strong' | 'warn';
}

interface NodeRect {
  left: number;
  right: number;
  top: number;
  height: number;
  midY: number;
}

interface TopoEdge {
  key: string;
  kind: 'card-wallet' | 'card-ch' | 'wallet-ch' | 'wallet-sub' | 'ch-sub' | 'direct-in' | 'direct-out';
  fromNode: string;
  toNode: string;
  cardId?: string;
  walletId?: string;
  channelId?: string;
  subId?: string;
  weight: number;
  color: string;
}

interface MeasuredEdge extends TopoEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  d: string;
  strokeWidth: number;
}

/** 精确计算资金卡/通道在未来 30 天内的最大余额缺口（复用多跳瀑布流 forecast，绝不双计） */
function shortfall30d(r: Runway | undefined, today: string): number {
  if (!r || r.incomplete) return 0;
  let minAfter = r.current;
  for (const item of r.forecast) {
    if (diffDays(today, item.date) > 30) break;
    if (Number.isFinite(item.balanceAfter) && item.balanceAfter < minAfter) {
      minAfter = item.balanceAfter;
    }
  }
  return minAfter < -0.005 ? -minAfter : 0;
}

/** 估算水位条占比（当前余额能覆盖几个月月耗，封顶 100%） */
function runwayFillPct(r: Runway | undefined): number {
  if (!r || r.incomplete) return 0;
  if (r.current <= 0) return 0;
  if (r.monthlyDrain <= 0) return 100;
  return Math.max(6, Math.min(100, Math.round((r.current / (r.monthlyDrain * 3)) * 100)));
}

/** 去重汇总一组活跃阶段在目标币种下的月支出（同订阅同阶段只算一次） */
function sumPhasesMonthly(state: AppState, phases: readonly Subscription[], today: string, ccy: string): FxTotal {
  const uniq = new Map<string, Subscription>();
  for (const v of phases) uniq.set(`${v.id}\u0001${v.start}`, v);
  return sumTotals([...uniq.values()].map((v) => monthlyTotal(state, v, today, undefined, false, ccy)));
}

/** 钱包「链路」视图：顶部 4 枚资金雷达 KPI + 自适应 3/4 列交互拓扑图（含品牌子池分组框与按钱包合并开关）+ 移动端资金池分组卡片 */
export function WalletChainView({
  state,
  today,
  runways,
  onOpenMethod,
  onOpenSub,
  onRebind,
}: {
  state: AppState;
  today: string;
  runways: Map<string, Runway>;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  onRebind?: (m: PaymentMethod, mode?: 'source' | 'channel') => void;
}) {
  const ro = !!state.readonly;
  const base = state.settings.baseCurrency;
  const [boardBox, boardW] = useWidth();
  const [mode, setMode] = useState<'graph' | 'list'>('graph');
  const [mergePockets, setMergePockets] = useState(false);
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const byId = useMemo(() => new Map(state.methods.map((m) => [m.id, m])), [state.methods]);
  const hasSubPockets = useMemo(() => state.methods.some((m) => !!m.parentId && byId.has(m.parentId)), [state.methods, byId]);

  const methodColor = useMemo(() => {
    const map = new Map<string, string>();
    state.methods.forEach((m, i) => {
      const parent = m.parentId ? byId.get(m.parentId) : undefined;
      const brand = !m.color ? (KIND_TOPO_COLOR[m.kind] ?? (parent && !parent.color ? KIND_TOPO_COLOR[parent.kind] : undefined)) : undefined;
      const c = brand ?? tint(methodTint(parent ?? m, i), 9);
      map.set(m.id, c);
      if (!m.parentId) map.set(`__pool__:${m.id}`, c);
    });
    return map;
  }, [state.methods, byId]);

  const { hasThreeHop, nodes, standalone, routes, kpi, walletMethods } = useMemo(() => {
    // 识别同时具备内置子资金池与外部底卡/上游商店传导的复合母钱包（如微信支付）：
    // 按钱包合并时将其内置子池折叠为 1 个合成资金池节点 `__pool__:<parentId>`，绝不把内部子池串线到外部银行卡！
    const hybridPoolParents = new Set<string>();
    if (mergePockets) {
      for (const s of live) {
        if (s.proxy) continue;
        const vs = bundleView(s, state.subscriptions);
        for (const v of [currentPhase(vs, today), ...activePhases(vs, today)]) {
          const rt = normalizeRoute(paymentRouteAt(v, today));
          const mid = rt.viaMethodId ?? (rt.fundingMethodId ? rt.methodId : undefined);
          if (!mid || subPocketsOf(state.methods, mid).length === 0) continue;
          const f = rt.fundingMethodId ? byId.get(rt.fundingMethodId) : undefined;
          if ((f && f.parentId !== mid && f.id !== mid) || !!rt.viaMethodId) {
            hybridPoolParents.add(mid);
          }
        }
      }
    }

    const collapseId = (id: string | undefined): string | undefined => {
      if (!id) return undefined;
      if (!mergePockets) return id;
      const m = byId.get(id);
      if (!m?.parentId || !byId.has(m.parentId)) return id;
      return hybridPoolParents.has(m.parentId) ? `__pool__:${m.parentId}` : m.parentId;
    };
    const collapseRoute = (raw: PaymentRoute): PaymentRoute => {
      if (!mergePockets) return normalizeRoute(raw);
      return normalizeRoute({
        methodId: collapseId(raw.methodId),
        viaMethodId: collapseId(raw.viaMethodId),
        fundingMethodId: collapseId(raw.fundingMethodId),
      });
    };

    const visibleMethods: PaymentMethod[] = mergePockets
      ? [
          ...state.methods
            .filter((m) => !m.parentId || !byId.has(m.parentId))
            .map((m) => {
              const collapsedDefault = collapseId(m.defaultFundingId);
              return collapsedDefault === m.id ? { ...m, defaultFundingId: undefined } : { ...m, defaultFundingId: collapsedDefault };
            }),
          ...[...hybridPoolParents]
            .map((pid) => byId.get(pid))
            .filter((p): p is PaymentMethod => !!p)
            .map((p) => ({
              id: `__pool__:${p.id}`,
              name: p.name,
              kind: p.kind,
              currency: p.currency,
              ...(p.color ? { color: p.color } : {}),
              ...(p.logo ? { logo: p.logo } : {}),
            })),
        ]
      : state.methods;
    const visById = new Map(visibleMethods.map((m) => [m.id, m]));

    const entries: Array<{ sub: Subscription; v: Subscription; route: PaymentRoute }> = [];
    for (const s of live) {
      if (s.proxy) continue;
      const vs = bundleView(s, state.subscriptions);
      const phases = [currentPhase(vs, today), ...activePhases(vs, today)];
      const seenPhase = new Set<string>();
      for (const v of phases) {
        if (seenPhase.has(v.start)) continue;
        seenPhase.add(v.start);
        const route = collapseRoute(paymentRouteAt(v, today));
        if (!route.methodId || !visById.has(route.methodId)) continue;
        entries.push({ sub: s, v, route });
      }
    }

    const roles = classifyTopologyRoles(
      visibleMethods,
      entries.map((e) => e.route),
    );

    const directMap = new Map<string, Subscription[]>();
    const branchMap = new Map<string, Map<string, ViaBranch>>();
    const linkedChMap = new Map<string, Map<string, PaymentMethod>>();
    const matchedPhaseMap = new Map<string, Subscription[]>();
    const unbackedMap = new Map<string, { subs: Subscription[]; phases: Subscription[] }>();
    const seen = new Set<string>();
    const routeList: ChainRoute[] = [];
    const seenRoute = new Set<string>();

    const pushSub = (map: Map<string, Subscription[]>, key: string, sub: Subscription) => {
      const list = map.get(key);
      if (list) {
        if (!list.some((x) => x.id === sub.id)) list.push(sub);
      } else {
        map.set(key, [sub]);
      }
    };
    const pushPhase = (key: string, v: Subscription) => {
      const list = matchedPhaseMap.get(key);
      if (list) list.push(v);
      else matchedPhaseMap.set(key, [v]);
    };
    const pushLinked = (cardId: string, target: PaymentMethod) => {
      let m = linkedChMap.get(cardId);
      if (!m) {
        m = new Map();
        linkedChMap.set(cardId, m);
      }
      m.set(target.id, target);
    };
    const pushBranch = (cardId: string, channels: PaymentMethod[], sub: Subscription) => {
      const bKey = channels.map((c) => c.id).join('\u0001');
      let map = branchMap.get(cardId);
      if (!map) {
        map = new Map();
        branchMap.set(cardId, map);
      }
      let br = map.get(bKey);
      if (!br) {
        br = { key: bKey, channels, subs: [] };
        map.set(bKey, br);
      }
      if (!br.subs.some((x) => x.id === sub.id)) br.subs.push(sub);
    };

    for (const { sub: s, v, route } of entries) {
      const mId = route.methodId!;
      const viaId = route.viaMethodId && visById.has(route.viaMethodId) ? route.viaMethodId : undefined;
      const fundId = route.fundingMethodId && visById.has(route.fundingMethodId) ? route.fundingMethodId : undefined;

      let cardId: string | undefined;
      let walletId: string | undefined;
      let channelId: string | undefined;

      if (viaId && fundId) {
        // 3 跳：资金池 (fundId) → 支付钱包 (viaId) → 应用商店 (mId) → 订阅
        cardId = roles.sourceIds.has(fundId) ? fundId : roles.sourceRootOf(fundId);
        walletId = roles.walletIds.has(viaId) ? viaId : undefined;
        channelId = mId;
        const chObj = visById.get(mId);
        const wObj = visById.get(viaId);
        if (cardId) {
          const chs = [chObj, wObj].filter((x): x is PaymentMethod => !!x);
          pushBranch(cardId, chs, s);
          if (wObj) pushLinked(cardId, wObj);
          else if (chObj) pushLinked(cardId, chObj);
          pushPhase(cardId, v);
          seen.add(cardId);
        }
        seen.add(viaId);
        seen.add(mId);
      } else if (fundId) {
        // 2 跳：资金池 (fundId) → 钱包/通道 (mId) → 订阅
        cardId = roles.sourceIds.has(fundId) ? fundId : roles.sourceRootOf(fundId);
        if (roles.hasThreeHop && roles.walletIds.has(mId)) {
          walletId = mId;
          channelId = undefined;
        } else {
          walletId = undefined;
          channelId = mId;
        }
        const mObj = visById.get(mId);
        if (cardId && mObj) {
          pushBranch(cardId, [mObj], s);
          pushLinked(cardId, mObj);
          pushPhase(cardId, v);
          seen.add(cardId);
        } else if (mObj) {
          const cur = unbackedMap.get(mId) ?? { subs: [], phases: [] };
          if (!cur.subs.some((x) => x.id === s.id)) cur.subs.push(s);
          cur.phases.push(v);
          unbackedMap.set(mId, cur);
        }
        seen.add(mId);
      } else if (roles.sourceIds.has(mId)) {
        // 1 跳直付：资金池 / 独立账户 → 订阅
        cardId = mId;
        pushSub(directMap, mId, s);
        pushPhase(mId, v);
        seen.add(mId);
      } else {
        // 罕见：已归为中转钱包/通道的账户上仍有未指定底卡的直付订阅
        if (roles.hasThreeHop && roles.walletIds.has(mId)) walletId = mId;
        else channelId = mId;
        const cur = unbackedMap.get(mId) ?? { subs: [], phases: [] };
        if (!cur.subs.some((x) => x.id === s.id)) cur.subs.push(s);
        cur.phases.push(v);
        unbackedMap.set(mId, cur);
        seen.add(mId);
      }

      const rKey = `${cardId ?? ''}\u0001${walletId ?? ''}\u0001${channelId ?? ''}\u0001${s.id}`;
      if (!seenRoute.has(rKey)) {
        seenRoute.add(rKey);
        const monthly = monthlyTotal(state, v, today, undefined, false, base);
        const curPrice = currentPrice(v, today);
        routeList.push({
          key: rKey,
          sub: s,
          phase: v,
          cardId,
          walletId,
          channelId,
          monthlyBase: Number.isFinite(monthly.value) ? Math.max(0, monthly.value) : Math.max(0, toBaseAt(state, curPrice, v.currency, today, base) || 0),
          subPriceText: `${money(curPrice, v.currency)} ${cycleLabel(v.cycle)}`,
          hasHistory: (v.paymentHistory?.length ?? 0) > 1,
          rawHops: routeHops(route),
        });
      }
    }

    // 把仅配置了默认绑定（尚无活跃订阅）的通道也挂到对应资金池，展示配置关系
    for (const m of visibleMethods) {
      if (m.parentId || !m.defaultFundingId) continue;
      if (!roles.channelIds.has(m.id) && !roles.walletIds.has(m.id)) continue;
      const targetId = m.defaultFundingId;
      const rootId = roles.sourceIds.has(targetId) ? targetId : roles.sourceRootOf(targetId);
      if (!rootId) continue;
      pushLinked(rootId, m);
      const map = branchMap.get(rootId) ?? new Map<string, ViaBranch>();
      branchMap.set(rootId, map);
      const midObj = !roles.sourceIds.has(targetId) ? visById.get(targetId) : undefined;
      const chs = midObj ? [m, midObj] : [m];
      const bKey = chs.map((c) => c.id).join('\u0001');
      if (!map.has(bKey)) map.set(bKey, { key: bKey, channels: chs, subs: [] });
      seen.add(rootId);
      seen.add(m.id);
      if (midObj) seen.add(midObj.id);
    }

    const built: FundingNode[] = visibleMethods
      .filter((m) => roles.sourceIds.has(m.id))
      .map((card) => ({
        card,
        direct: directMap.get(card.id) ?? [],
        viaBranches: [...(branchMap.get(card.id)?.values() ?? [])],
        linkedChannels: [...(linkedChMap.get(card.id)?.values() ?? [])],
        matchedPhases: matchedPhaseMap.get(card.id) ?? [],
      }))
      .filter((n) => n.direct.length > 0 || n.viaBranches.length > 0 || seen.has(n.card.id) || (!!n.card.parentId && visById.has(n.card.parentId)));

    const alone = visibleMethods
      .filter((m) => (roles.channelIds.has(m.id) || roles.walletIds.has(m.id)) && (unbackedMap.get(m.id)?.subs.length ?? 0) > 0)
      .map((channel) => ({ channel, subs: unbackedMap.get(channel.id)!.subs, phases: unbackedMap.get(channel.id)!.phases }));

    // 顶部 4 枚 KPI 统计：严格按实际活跃阶段与资金池汇总，绝不双计、绝不归零
    const allPhaseUniq = new Map<string, Subscription>();
    for (const r of routeList) allPhaseUniq.set(`${r.sub.id}\u0001${r.phase.start}`, r.phase);
    const monthlyTotalAll = sumPhasesMonthly(state, [...allPhaseUniq.values()], today, base);

    let trackedCards = 0;
    let gapCardCount = 0;
    const gapTotals: FxTotal[] = [];
    for (const n of built) {
      const r = runways.get(n.card.id);
      if (r) {
        trackedCards++;
        const gap = shortfall30d(r, today);
        if (gap > 0) {
          gapCardCount++;
          gapTotals.push(convertedTotal(state, gap, n.card.currency, today, base));
        }
      }
    }
    for (const a of alone) {
      const r = runways.get(a.channel.id);
      if (r) {
        trackedCards++;
        const gap = shortfall30d(r, today);
        if (gap > 0) {
          gapCardCount++;
          gapTotals.push(convertedTotal(state, gap, a.channel.currency, today, base));
        }
      }
    }

    const bufferTotals: FxTotal[] = [];
    const midNodes = new Set<string>();
    for (const r of routeList) {
      if (r.walletId) midNodes.add(r.walletId);
      if (r.channelId) midNodes.add(r.channelId);
    }
    for (const n of built) {
      for (const ch of n.linkedChannels) midNodes.add(ch.id);
      for (const br of n.viaBranches) {
        for (const ch of br.channels) midNodes.add(ch.id);
      }
    }
    for (const m of visibleMethods) {
      if (!roles.channelIds.has(m.id) && !roles.walletIds.has(m.id)) continue;
      const r = runways.get(m.id);
      if (r && r.current > 0) {
        bufferTotals.push(convertedTotal(state, r.current, m.currency, today, base));
      }
    }

    const viaSubIds = new Set(routeList.filter((r) => !!r.channelId || !!r.walletId).map((r) => r.sub.id));
    const directSubIds = new Set(routeList.filter((r) => r.cardId && !r.channelId && !r.walletId).map((r) => r.sub.id));
    const walletList = visibleMethods.filter((m) => roles.walletIds.has(m.id) && seen.has(m.id));

    return {
      hasThreeHop: roles.hasThreeHop,
      nodes: built,
      standalone: alone,
      routes: routeList,
      walletMethods: walletList,
      kpi: {
        monthlyTotal: monthlyTotalAll,
        cardCount: built.length,
        channelCount: midNodes.size,
        viaSubCount: viaSubIds.size,
        directSubCount: directSubIds.size,
        bufferTotal: sumTotals(bufferTotals),
        hasBuffer: bufferTotals.length > 0,
        trackedCards,
        gapCardCount,
        gapTotal: sumTotals(gapTotals),
      },
    };
  }, [state, live, today, byId, runways, base, mergePockets]);

  const narrow = boardW < (hasThreeHop ? 860 : 680);
  const hasAnyChain = nodes.some((n) => n.viaBranches.length > 0);
  if (!nodes.length && !standalone.length) {
    return <EmptyState kind="wallet" size="hero" title={t('wallet.chain.empty')} />;
  }

  const showGraph = !narrow && mode === 'graph';
  const canRebind = !ro && state.methods.length > 1;
  const pocketSwitch = hasSubPockets ? (
    <Seg
      small
      value={mergePockets ? 'merged' : 'expanded'}
      onChange={(v) => setMergePockets(v === 'merged')}
      options={[
        ['expanded', t('wallet.chain.pocketsExpand')],
        ['merged', t('wallet.chain.pocketsMerge')],
      ]}
    />
  ) : null;

  return (
    <div className="chain-board" ref={boardBox}>
      <MetricCards>
        <Metric
          label={t('wallet.chain.kpiSpend')}
          value={<FxAmount total={kpi.monthlyTotal} direction={-1} ccy={base} compact />}
          note={t('wallet.chain.kpiSubsSplit', { via: kpi.viaSubCount, direct: kpi.directSubCount })}
        />
        <Metric
          label={t('wallet.chain.kpiTopology')}
          value={
            <span className="topo-kpi-pair">
              {t('wallet.chain.kpiTopologySub', { cards: kpi.cardCount, channels: kpi.channelCount })
                .split(' / ')
                .map((part, i) => (
                  <span key={i} style={{ whiteSpace: 'nowrap' }}>
                    {i > 0 ? ' / ' : ''}
                    {part}
                  </span>
                ))}
            </span>
          }
          note={t('wallet.card.subs', { count: new Set(routes.map((r) => r.sub.id)).size })}
        />
        <Metric
          label={t('wallet.chain.kpiBuffer')}
          value={kpi.hasBuffer ? <FxAmount total={kpi.bufferTotal} plain ccy={base} compact /> : '—'}
          note={kpi.hasBuffer ? t('wallet.chain.colChannels') : t('wallet.chain.kpiBufferNone')}
        />
        <Metric
          label={t('wallet.chain.kpiGap30')}
          value={kpi.gapCardCount > 0 ? <FxAmount total={kpi.gapTotal} plain ccy={base} compact /> : kpi.trackedCards > 0 ? t('wallet.chain.kpiGapSafe') : '—'}
          valueClassName={kpi.gapCardCount > 0 ? 'warn' : kpi.trackedCards > 0 ? 'done' : undefined}
          note={
            kpi.gapCardCount > 0
              ? t('wallet.chain.kpiGapCount', { count: kpi.gapCardCount })
              : kpi.trackedCards > 0
                ? t('wallet.chain.kpiGapSafeSub')
                : t('wallet.chain.kpiGapUnset')
          }
        />
      </MetricCards>

      {!hasAnyChain && (
        <div className="card muted" style={{ padding: '14px 16px', whiteSpace: 'pre-line', fontSize: 'var(--fs-1)' }}>
          {t('wallet.chain.empty')}
        </div>
      )}

      {showGraph ? (
        <WalletFlowMap
          state={state}
          today={today}
          hasThreeHop={hasThreeHop}
          nodes={nodes}
          walletMethods={walletMethods}
          standalone={standalone}
          routes={routes}
          runways={runways}
          methodColor={methodColor}
          onOpenMethod={onOpenMethod}
          onOpenSub={onOpenSub}
          onRebind={canRebind ? onRebind : undefined}
          extraControls={pocketSwitch}
          modeSwitch={
            <Seg
              small
              value={mode}
              onChange={setMode}
              options={[
                ['graph', t('wallet.chain.modeGraph')],
                ['list', t('wallet.chain.modeList')],
              ]}
            />
          }
        />
      ) : (
        <>
          {(!narrow || hasSubPockets) && (
            <div className="chain-bar">
              <div className="group-t" style={{ margin: 0 }}>
                {t('wallet.chain.cards')}
              </div>
              <div className="row" style={{ gap: 8 }}>
                {pocketSwitch}
                {!narrow && (
                  <Seg
                    small
                    value={mode}
                    onChange={setMode}
                    options={[
                      ['graph', t('wallet.chain.modeGraph')],
                      ['list', t('wallet.chain.modeList')],
                    ]}
                  />
                )}
              </div>
            </div>
          )}
          <ChainListCards
            state={state}
            today={today}
            nodes={nodes}
            standalone={standalone}
            runways={runways}
            ro={!canRebind}
            hideCardsHeading={!narrow || hasSubPockets}
            onOpenMethod={onOpenMethod}
            onOpenSub={onOpenSub}
            onRebind={onRebind}
          />
        </>
      )}
    </div>
  );
}

type Col1Slot =
  | { kind: 'single'; node: FundingNode; orderKey: number; monthly: number }
  | { kind: 'group'; parent: PaymentMethod; nodes: FundingNode[]; orderKey: number; monthly: number };

/**
 * 宽屏自适应 3/4 列交互式资金拓扑图：
 * - 无 3 跳时保持紧凑 3 列（资金池 → 支付通道 → 活跃订阅）；
 * - 存在 3 跳（如 招行卡/零钱通 → 微信支付 → 国区 App Store → 订阅）时自动展开为 4 语义列（资金池 → 支付钱包 → 应用商店 → 活跃订阅）；
 * - 第 1 列内置子资金池用轻量品牌底框成组，每个支付方式全局只出现一次，悬停任一节点整条 1–3 跳路径精确高亮。
 */
function WalletFlowMap({
  state,
  today,
  hasThreeHop,
  nodes,
  walletMethods,
  standalone,
  routes,
  runways,
  methodColor,
  onOpenMethod,
  onOpenSub,
  onRebind,
  extraControls,
  modeSwitch,
  snapshotMode = false,
}: {
  state: AppState;
  today: string;
  hasThreeHop: boolean;
  nodes: FundingNode[];
  walletMethods: PaymentMethod[];
  standalone: Array<{ channel: PaymentMethod; subs: Subscription[]; phases: Subscription[] }>;
  routes: ChainRoute[];
  runways: Map<string, Runway>;
  methodColor: Map<string, string>;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  onRebind?: (m: PaymentMethod, mode?: 'source' | 'channel') => void;
  extraControls?: React.ReactNode;
  modeSwitch?: React.ReactNode;
  snapshotMode?: boolean;
}) {
  const captureRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<FocusNode>(null);
  const [measured, setMeasured] = useState<{ w: number; h: number; edges: MeasuredEdge[] }>({ w: 0, h: 0, edges: [] });
  useSnapshotRender(captureRef, () => (
    <WalletFlowMap
      state={state}
      today={today}
      hasThreeHop={hasThreeHop}
      nodes={nodes}
      walletMethods={walletMethods}
      standalone={standalone}
      routes={routes}
      runways={runways}
      methodColor={methodColor}
      onOpenMethod={onOpenMethod}
      onOpenSub={onOpenSub}
      snapshotMode
    />
  ));

  const graph = useMemo(() => {
    const byId = new Map(state.methods.map((m) => [m.id, m]));
    const cardMonthly = new Map<string, number>();
    const cardFeedsStore = new Set<string>();
    const cardFeedsWallet = new Set<string>();
    const walletFeedsStore = new Set<string>();
    for (const r of routes) {
      if (r.walletId && r.channelId) walletFeedsStore.add(r.walletId);
      if (r.cardId) {
        cardMonthly.set(r.cardId, (cardMonthly.get(r.cardId) ?? 0) + r.monthlyBase);
        if (r.walletId) cardFeedsWallet.add(r.cardId);
        else if (r.channelId) cardFeedsStore.add(r.cardId);
      }
    }

    // 第 1 列：把同母钱包子池收拢成品牌分组块；按「直连商店 → 经钱包进商店 → 钱包直付 → 纯直付」分段排序，最大化避开跨列穿线
    const groupedByParent = new Map<string, FundingNode[]>();
    const singles: FundingNode[] = [];
    for (const n of nodes) {
      const parent = parentWalletOf(state.methods, n.card);
      if (parent) {
        const list = groupedByParent.get(parent.id) ?? [];
        list.push(n);
        groupedByParent.set(parent.id, list);
      } else {
        singles.push(n);
      }
    }
    const tierOf = (n: FundingNode) => {
      if (hasThreeHop) {
        if (cardFeedsStore.has(n.card.id) && !cardFeedsWallet.has(n.card.id)) return 0;
        if (cardFeedsWallet.has(n.card.id) || n.card.parentId) {
          const feeds3HopWallet =
            routes.some((r) => r.cardId === n.card.id && !!r.walletId && walletFeedsStore.has(r.walletId)) ||
            (!!n.card.parentId && walletFeedsStore.has(n.card.parentId));
          return feeds3HopWallet ? 1 : 2;
        }
        if (n.viaBranches.length > 0) return 0;
        return 3;
      }
      return n.viaBranches.length > 0 ? 0 : 1;
    };
    const col1Slots: Col1Slot[] = [];
    for (const n of singles) {
      col1Slots.push({ kind: 'single', node: n, orderKey: tierOf(n), monthly: cardMonthly.get(n.card.id) ?? 0 });
    }
    for (const [pid, list] of groupedByParent) {
      const parent = byId.get(pid);
      if (!parent) continue;
      const sorted = [...list].sort((a, b) => (cardMonthly.get(b.card.id) ?? 0) - (cardMonthly.get(a.card.id) ?? 0));
      const sumM = sorted.reduce((acc, x) => acc + (cardMonthly.get(x.card.id) ?? 0), 0);
      const minTier = Math.min(...sorted.map(tierOf));
      col1Slots.push({ kind: 'group', parent, nodes: sorted, orderKey: minTier, monthly: sumM });
    }
    col1Slots.sort((a, b) => a.orderKey - b.orderKey || b.monthly - a.monthly);

    const cardList: FundingNode[] = col1Slots.flatMap((s) => (s.kind === 'single' ? [s.node] : s.nodes));
    const cardRank = new Map(cardList.map((n, i) => [n.card.id, i]));

    const barycenter = (weights: Map<string, number>, rankMap: Map<string, number>) => {
      let num = 0;
      let den = 0;
      for (const [id, w] of weights) {
        const idx = rankMap.get(id);
        if (idx === undefined) continue;
        const wt = Math.max(1, w);
        num += idx * wt;
        den += wt;
      }
      return den > 0 ? num / den : 999;
    };

    // 4 列模式第 2 列：支付钱包节点
    const walletMap = new Map<
      string,
      { wallet: PaymentMethod; cardWeights: Map<string, number>; subCount: number; monthlyBase: number; phases: Subscription[] }
    >();
    const ensureWallet = (w: PaymentMethod) => {
      let item = walletMap.get(w.id);
      if (!item) {
        item = { wallet: w, cardWeights: new Map(), subCount: 0, monthlyBase: 0, phases: [] };
        walletMap.set(w.id, item);
      }
      return item;
    };
    if (hasThreeHop) {
      for (const w of walletMethods) ensureWallet(w);
      for (const r of routes) {
        if (!r.walletId) continue;
        const w = byId.get(r.walletId);
        if (!w) continue;
        const item = ensureWallet(w);
        item.subCount++;
        item.monthlyBase += r.monthlyBase;
        item.phases.push(r.phase);
        if (r.cardId) item.cardWeights.set(r.cardId, (item.cardWeights.get(r.cardId) ?? 0) + Math.max(1, r.monthlyBase));
      }
      for (const n of cardList) {
        for (const ch of n.linkedChannels) {
          if (walletMap.has(ch.id)) {
            const item = walletMap.get(ch.id)!;
            if (!item.cardWeights.has(n.card.id)) item.cardWeights.set(n.card.id, 0);
          }
        }
      }
    }
    const walletList = [...walletMap.values()].sort((a, b) => {
      const aStore = walletFeedsStore.has(a.wallet.id);
      const bStore = walletFeedsStore.has(b.wallet.id);
      if (aStore !== bStore) return aStore ? -1 : 1;
      return barycenter(a.cardWeights, cardRank) - barycenter(b.cardWeights, cardRank) || b.monthlyBase - a.monthlyBase;
    });
    const walletRank = new Map(walletList.map((w, i) => [w.wallet.id, i]));

    // 中间/外层通道列（3 列模式第 2 列，4 列模式第 3 列）
    const channelMap = new Map<
      string,
      { channel: PaymentMethod; standalone: boolean; upWeights: Map<string, number>; subCount: number; monthlyBase: number; phases: Subscription[] }
    >();
    const ensureChannel = (ch: PaymentMethod, isStandalone: boolean) => {
      let item = channelMap.get(ch.id);
      if (!item) {
        item = { channel: ch, standalone: isStandalone, upWeights: new Map(), subCount: 0, monthlyBase: 0, phases: [] };
        channelMap.set(ch.id, item);
      } else if (!isStandalone) {
        item.standalone = false;
      }
      return item;
    };
    for (const n of cardList) {
      for (const br of n.viaBranches) {
        const outer = br.channels[0];
        if (!outer || walletMap.has(outer.id)) continue;
        const item = ensureChannel(outer, false);
        const upKey = br.channels[1] && walletMap.has(br.channels[1].id) ? `w:${br.channels[1].id}` : `c:${n.card.id}`;
        if (!item.upWeights.has(upKey)) item.upWeights.set(upKey, 0);
      }
    }
    for (const a of standalone) {
      if (!walletMap.has(a.channel.id)) ensureChannel(a.channel, true);
    }
    for (const r of routes) {
      if (!r.channelId) continue;
      const ch = byId.get(r.channelId);
      if (!ch) continue;
      const item = ensureChannel(ch, !r.cardId && !r.walletId);
      item.subCount++;
      item.monthlyBase += r.monthlyBase;
      item.phases.push(r.phase);
      const upKey = r.walletId ? `w:${r.walletId}` : r.cardId ? `c:${r.cardId}` : '';
      if (upKey) item.upWeights.set(upKey, (item.upWeights.get(upKey) ?? 0) + Math.max(1, r.monthlyBase));
    }
    const upRank = new Map<string, number>([
      ...[...cardRank.entries()].map(([id, i]) => [`c:${id}`, i] as const),
      ...[...walletRank.entries()].map(([id, i]) => [`w:${id}`, i + 0.5] as const),
    ]);
    const channelList = [...channelMap.values()].sort((a, b) => {
      const aEmpty = a.subCount === 0;
      const bEmpty = b.subCount === 0;
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      if (a.standalone !== b.standalone) return a.standalone ? 1 : -1;
      return barycenter(a.upWeights, upRank) - barycenter(b.upWeights, upRank) || b.monthlyBase - a.monthlyBase;
    });
    const channelRank = new Map(channelList.map((c, i) => [c.channel.id, i]));

    // 活跃订阅列：先按「商店通道订阅 → 钱包直付订阅 → 卡片直付订阅」分层，组内跟上游重心对齐
    const subMap = new Map<string, { sub: Subscription; routes: ChainRoute[]; totalBase: number; sortGroup: number; sortPrimary: number }>();
    for (const r of routes) {
      const existing = subMap.get(r.sub.id);
      if (existing) {
        existing.routes.push(r);
        existing.totalBase += r.monthlyBase;
      } else {
        const sortGroup = r.channelId ? 0 : r.walletId ? 1 : 2;
        const sortPrimary = r.channelId
          ? (channelRank.get(r.channelId) ?? 999)
          : r.walletId
            ? (walletRank.get(r.walletId) ?? 999)
            : (cardRank.get(r.cardId ?? '') ?? 999);
        subMap.set(r.sub.id, { sub: r.sub, routes: [r], totalBase: r.monthlyBase, sortGroup, sortPrimary });
      }
    }
    const subList = [...subMap.values()].sort((a, b) => a.sortGroup - b.sortGroup || a.sortPrimary - b.sortPrimary || b.totalBase - a.totalBase);

    // 构造全链路有向边
    const edges: TopoEdge[] = [];
    const cwAgg = new Map<string, { cardId: string; walletId: string; weight: number }>();
    const ccAgg = new Map<string, { cardId: string; channelId: string; weight: number }>();
    const wcAgg = new Map<string, { walletId: string; channelId: string; weight: number }>();
    const directCardAgg = new Map<string, number>();
    const directSubs = new Set<string>();

    for (const r of routes) {
      if (r.cardId && r.walletId && r.channelId) {
        const k1 = `${r.cardId}\u0001${r.walletId}`;
        const cur1 = cwAgg.get(k1);
        if (cur1) cur1.weight += r.monthlyBase;
        else cwAgg.set(k1, { cardId: r.cardId, walletId: r.walletId, weight: r.monthlyBase });
        const k2 = `${r.walletId}\u0001${r.channelId}`;
        const cur2 = wcAgg.get(k2);
        if (cur2) cur2.weight += r.monthlyBase;
        else wcAgg.set(k2, { walletId: r.walletId, channelId: r.channelId, weight: r.monthlyBase });
      } else if (r.cardId && r.walletId) {
        const k1 = `${r.cardId}\u0001${r.walletId}`;
        const cur1 = cwAgg.get(k1);
        if (cur1) cur1.weight += r.monthlyBase;
        else cwAgg.set(k1, { cardId: r.cardId, walletId: r.walletId, weight: r.monthlyBase });
      } else if (r.cardId && r.channelId) {
        const k = `${r.cardId}\u0001${r.channelId}`;
        const cur = ccAgg.get(k);
        if (cur) cur.weight += r.monthlyBase;
        else ccAgg.set(k, { cardId: r.cardId, channelId: r.channelId, weight: r.monthlyBase });
      } else if (r.cardId && !r.channelId && !r.walletId) {
        directCardAgg.set(r.cardId, (directCardAgg.get(r.cardId) ?? 0) + r.monthlyBase);
        directSubs.add(r.sub.id);
      }
    }
    // 补全 0 订阅的默认配置边
    for (const n of cardList) {
      for (const br of n.viaBranches) {
        if (br.channels.length === 2 && walletMap.has(br.channels[1].id) && channelMap.has(br.channels[0].id)) {
          const k1 = `${n.card.id}\u0001${br.channels[1].id}`;
          if (!cwAgg.has(k1)) cwAgg.set(k1, { cardId: n.card.id, walletId: br.channels[1].id, weight: 0 });
          const k2 = `${br.channels[1].id}\u0001${br.channels[0].id}`;
          if (!wcAgg.has(k2)) wcAgg.set(k2, { walletId: br.channels[1].id, channelId: br.channels[0].id, weight: 0 });
        } else if (br.channels.length === 1) {
          const target = br.channels[0];
          if (walletMap.has(target.id)) {
            const k1 = `${n.card.id}\u0001${target.id}`;
            if (!cwAgg.has(k1)) cwAgg.set(k1, { cardId: n.card.id, walletId: target.id, weight: 0 });
          } else if (channelMap.has(target.id)) {
            const k = `${n.card.id}\u0001${target.id}`;
            if (!ccAgg.has(k)) ccAgg.set(k, { cardId: n.card.id, channelId: target.id, weight: 0 });
          }
        }
      }
    }

    const useDirectHub = (channelList.length > 0 || walletList.length > 0) && directSubs.size > 0;

    for (const { cardId, walletId, weight } of cwAgg.values()) {
      edges.push({
        key: `cw:${cardId}:${walletId}`,
        kind: 'card-wallet',
        fromNode: `card:${cardId}`,
        toNode: `wallet:${walletId}`,
        cardId,
        walletId,
        weight,
        color: methodColor.get(cardId) ?? 'var(--indigo-9)',
      });
    }
    for (const { walletId, channelId, weight } of wcAgg.values()) {
      edges.push({
        key: `wc:${walletId}:${channelId}`,
        kind: 'wallet-ch',
        fromNode: `wallet:${walletId}`,
        toNode: `ch:${channelId}`,
        walletId,
        channelId,
        weight,
        color: methodColor.get(walletId) ?? 'var(--green-9)',
      });
    }
    for (const { cardId, channelId, weight } of ccAgg.values()) {
      edges.push({
        key: `cc:${cardId}:${channelId}`,
        kind: 'card-ch',
        fromNode: `card:${cardId}`,
        toNode: `ch:${channelId}`,
        cardId,
        channelId,
        weight,
        color: methodColor.get(cardId) ?? 'var(--indigo-9)',
      });
    }
    if (useDirectHub) {
      for (const [cardId, weight] of directCardAgg) {
        edges.push({
          key: `di:${cardId}`,
          kind: 'direct-in',
          fromNode: `card:${cardId}`,
          toNode: `ch:${DIRECT_CH_ID}`,
          cardId,
          channelId: DIRECT_CH_ID,
          weight,
          color: methodColor.get(cardId) ?? 'var(--indigo-9)',
        });
      }
    }
    for (const r of routes) {
      if (r.channelId) {
        edges.push({
          key: `cs:${r.channelId}:${r.sub.id}:${r.walletId ?? ''}:${r.cardId ?? ''}`,
          kind: 'ch-sub',
          fromNode: `ch:${r.channelId}`,
          toNode: `sub:${r.sub.id}`,
          cardId: r.cardId,
          walletId: r.walletId,
          channelId: r.channelId,
          subId: r.sub.id,
          weight: r.monthlyBase,
          color: (r.walletId ? methodColor.get(r.walletId) : r.cardId ? methodColor.get(r.cardId) : methodColor.get(r.channelId)) ?? 'var(--indigo-9)',
        });
      } else if (r.walletId) {
        edges.push({
          key: `ws:${r.walletId}:${r.sub.id}:${r.cardId ?? ''}`,
          kind: 'wallet-sub',
          fromNode: `wallet:${r.walletId}`,
          toNode: `sub:${r.sub.id}`,
          cardId: r.cardId,
          walletId: r.walletId,
          subId: r.sub.id,
          weight: r.monthlyBase,
          color: (r.cardId ? methodColor.get(r.cardId) : methodColor.get(r.walletId)) ?? 'var(--green-9)',
        });
      } else if (r.cardId) {
        edges.push({
          key: `ds:${r.cardId}:${r.sub.id}`,
          kind: 'direct-out',
          fromNode: useDirectHub ? `ch:${DIRECT_CH_ID}` : `card:${r.cardId}`,
          toNode: `sub:${r.sub.id}`,
          cardId: r.cardId,
          channelId: useDirectHub ? DIRECT_CH_ID : undefined,
          subId: r.sub.id,
          weight: r.monthlyBase,
          color: methodColor.get(r.cardId) ?? 'var(--indigo-9)',
        });
      }
    }

    return {
      col1Slots,
      cardList,
      walletList,
      channelList,
      subList,
      edges,
      useDirectHub,
      directSubCount: directSubs.size,
      directCardCount: directCardAgg.size,
    };
  }, [state.methods, hasThreeHop, nodes, walletMethods, standalone, routes, methodColor]);

  // 测量 DOM 节点坐标并生成带端口微分散的三次贝塞尔连线
  const measure = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sr = stage.getBoundingClientRect();
    if (sr.width <= 0 || sr.height <= 0) return;

    const rects = new Map<string, NodeRect>();
    for (const el of stage.querySelectorAll<HTMLElement>('[data-node-id]')) {
      const id = el.dataset.nodeId;
      if (!id) continue;
      const r = el.getBoundingClientRect();
      rects.set(id, {
        left: r.left - sr.left,
        right: r.right - sr.left,
        top: r.top - sr.top,
        height: r.height,
        midY: r.top - sr.top + r.height / 2,
      });
    }

    const outByNode = new Map<string, TopoEdge[]>();
    const inByNode = new Map<string, TopoEdge[]>();
    const valid = graph.edges.filter((e) => rects.has(e.fromNode) && rects.has(e.toNode));
    for (const e of valid) {
      const ol = outByNode.get(e.fromNode);
      if (ol) ol.push(e);
      else outByNode.set(e.fromNode, [e]);
      const il = inByNode.get(e.toNode);
      if (il) il.push(e);
      else inByNode.set(e.toNode, [e]);
    }
    for (const list of outByNode.values()) list.sort((a, b) => rects.get(a.toNode)!.midY - rects.get(b.toNode)!.midY);
    for (const list of inByNode.values()) list.sort((a, b) => rects.get(a.fromNode)!.midY - rects.get(b.fromNode)!.midY);

    const maxWeight = Math.max(1, ...valid.map((e) => e.weight));
    const fanOffset = (idx: number, total: number, h: number, wide = false) => {
      if (total <= 1) return 0;
      const spread = Math.min(wide ? 26 : 22, h * (wide ? 0.44 : 0.36));
      return (idx / (total - 1) - 0.5) * 2 * spread;
    };

    const nextEdges: MeasuredEdge[] = valid.map((e) => {
      const a = rects.get(e.fromNode)!;
      const b = rects.get(e.toNode)!;
      const outList = outByNode.get(e.fromNode)!;
      const inList = inByNode.get(e.toNode)!;
      const outIdx = outList.indexOf(e);
      const inIdx = inList.indexOf(e);
      const x1 = a.right;
      const y1 = a.midY + fanOffset(outIdx, outList.length, a.height, e.fromNode === `ch:${DIRECT_CH_ID}`);
      const x2 = b.left;
      const y2 = b.midY + fanOffset(inIdx, inList.length, b.height, e.toNode === `ch:${DIRECT_CH_ID}`);
      const baseDx = Math.max(22, (x2 - x1) * 0.44);
      const stagger = e.fromNode === `ch:${DIRECT_CH_ID}` && outList.length > 1 ? (outIdx - (outList.length - 1) / 2) * 5 : 0;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + baseDx + stagger).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - baseDx + stagger).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const ratio = e.weight > 0 ? Math.sqrt(e.weight / maxWeight) : 0;
      const isDirectEdge = e.kind === 'direct-in' || e.kind === 'direct-out';
      const strokeWidth = isDirectEdge ? 1.5 + ratio * 1.4 : 1.6 + ratio * 2.6;
      return { ...e, x1, y1, x2, y2, d, strokeWidth };
    });

    setMeasured({ w: sr.width, h: sr.height, edges: nextEdges });
  }, [graph.edges, runways]);

  useLayoutEffect(() => {
    measure();
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(stage);
    for (const col of stage.querySelectorAll('.topo-col')) ro.observe(col);
    return () => ro.disconnect();
  }, [measure]);

  useEffect(() => {
    let alive = true;
    const fonts = stageRef.current?.ownerDocument?.fonts;
    void fonts?.ready.then(() => {
      if (alive) measure();
    });
    return () => {
      alive = false;
    };
  }, [measure]);

  // 精确跨 3/4 列联动高亮
  const lit = useMemo(() => {
    if (!focus) return null;
    const cards = new Set<string>();
    const wallets = new Set<string>();
    const channels = new Set<string>();
    const subs = new Set<string>();
    const edgeKeys = new Set<string>();

    if (focus.kind === 'card') cards.add(focus.id);
    if (focus.kind === 'wallet') wallets.add(focus.id);
    if (focus.kind === 'channel') channels.add(focus.id);
    if (focus.kind === 'sub') subs.add(focus.id);

    for (const r of routes) {
      const hit =
        (focus.kind === 'card' && r.cardId === focus.id) ||
        (focus.kind === 'wallet' && r.walletId === focus.id) ||
        (focus.kind === 'channel' && (focus.id === DIRECT_CH_ID ? !!r.cardId && !r.channelId && !r.walletId : r.channelId === focus.id)) ||
        (focus.kind === 'sub' && r.sub.id === focus.id);
      if (!hit) continue;
      if (r.cardId) cards.add(r.cardId);
      if (r.walletId) wallets.add(r.walletId);
      if (r.channelId) channels.add(r.channelId);
      else if (r.cardId && !r.walletId && graph.useDirectHub) channels.add(DIRECT_CH_ID);
      subs.add(r.sub.id);

      if (r.cardId && r.walletId && r.channelId) {
        edgeKeys.add(`cw:${r.cardId}:${r.walletId}`);
        edgeKeys.add(`wc:${r.walletId}:${r.channelId}`);
        edgeKeys.add(`cs:${r.channelId}:${r.sub.id}:${r.walletId}:${r.cardId}`);
      } else if (r.cardId && r.walletId) {
        edgeKeys.add(`cw:${r.cardId}:${r.walletId}`);
        edgeKeys.add(`ws:${r.walletId}:${r.sub.id}:${r.cardId}`);
      } else if (r.cardId && r.channelId) {
        edgeKeys.add(`cc:${r.cardId}:${r.channelId}`);
        edgeKeys.add(`cs:${r.channelId}:${r.sub.id}::${r.cardId}`);
      } else if (r.channelId) {
        edgeKeys.add(`cs:${r.channelId}:${r.sub.id}::`);
      } else if (r.walletId) {
        edgeKeys.add(`ws:${r.walletId}:${r.sub.id}:`);
      } else if (r.cardId) {
        if (graph.useDirectHub) edgeKeys.add(`di:${r.cardId}`);
        edgeKeys.add(`ds:${r.cardId}:${r.sub.id}`);
      }
    }
    for (const e of graph.edges) {
      if (e.weight > 0) continue;
      if (
        (focus.kind === 'card' && e.cardId === focus.id) ||
        (focus.kind === 'wallet' && e.walletId === focus.id) ||
        (focus.kind === 'channel' && e.channelId === focus.id)
      ) {
        if (e.cardId) cards.add(e.cardId);
        if (e.walletId) wallets.add(e.walletId);
        if (e.channelId) channels.add(e.channelId);
        edgeKeys.add(e.key);
      }
    }

    return { cards, wallets, channels, subs, edgeKeys };
  }, [focus, routes, graph.edges, graph.useDirectHub]);

  // 顶部聚焦洞察（支持 1/2/3 跳全路径展示）
  const insightParts = useMemo<InsightPart[]>(() => {
    if (!focus) return [{ text: t('wallet.chain.hintHover') }];
    const byId = new Map(state.methods.map((m) => [m.id, m]));
    const fullName = (m: PaymentMethod) => {
      const p = parentWalletOf(state.methods, m);
      return p ? `${methodName(p)} / ${methodName(m)}` : methodWithLast4(m, methodName(m));
    };
    if (focus.kind === 'card') {
      const mergedPid = focus.id.startsWith('__pool__:') ? focus.id.slice('__pool__:'.length) : undefined;
      const m = byId.get(mergedPid ?? focus.id);
      if (!m) return [{ text: t('wallet.chain.hintHover') }];
      const r = mergedPid ? undefined : runways.get(m.id);
      const gap = shortfall30d(r, today);
      const matched = routes.filter((x) => x.cardId === focus.id);
      const viaCount = new Set(matched.filter((x) => !!x.channelId || !!x.walletId).map((x) => x.sub.id)).size;
      const parts: InsightPart[] = [
        { text: mergedPid ? t('wallet.chain.poolGroup', { name: methodName(m) }) : fullName(m), tone: 'strong' },
        { text: t('wallet.card.subs', { count: new Set(matched.map((x) => x.sub.id)).size }) },
      ];
      if (viaCount > 0) parts.push({ text: t('wallet.chain.viaTag', { count: viaCount }) });
      if (isCreditPool(m)) parts.push({ text: t('wallet.pocket.roleCredit') });
      if (r) {
        parts.push({ text: `${t('wallet.card.balance')} ${formatTotal(r.partial.current, m.currency, { compact: true })}` });
        if (gap > 0) parts.push({ text: t('wallet.chain.needTopup', { amount: money(gap, m.currency) }), tone: 'warn' });
      }
      return parts;
    }
    if (focus.kind === 'wallet') {
      const w = byId.get(focus.id);
      if (!w) return [{ text: t('wallet.chain.hintHover') }];
      const matched = routes.filter((x) => x.walletId === w.id);
      const pools = [...new Set(matched.map((x) => x.cardId).filter((x): x is string => !!x))];
      const parts: InsightPart[] = [
        { text: methodName(w), tone: 'strong' },
        { text: t('wallet.card.subs', { count: new Set(matched.map((x) => x.sub.id)).size }) },
      ];
      if (pools.length > 0) parts.push({ text: pools.map((id) => methodName(byId.get(id)!)).join(' + ') });
      return parts;
    }
    if (focus.kind === 'channel') {
      if (focus.id === DIRECT_CH_ID) {
        return [
          { text: t('wallet.chain.direct'), tone: 'strong' },
          { text: t('wallet.card.subs', { count: graph.directSubCount }) },
          { text: t('wallet.chain.directCards', { count: graph.directCardCount }) },
        ];
      }
      const ch = byId.get(focus.id);
      if (!ch) return [{ text: t('wallet.chain.hintHover') }];
      const r = runways.get(ch.id);
      const matched = routes.filter((x) => x.channelId === ch.id);
      const cards = [...new Set(matched.map((x) => x.cardId).filter((x): x is string => !!x))];
      const parts: InsightPart[] = [
        { text: methodName(ch), tone: 'strong' },
        { text: t('wallet.card.subs', { count: new Set(matched.map((x) => x.sub.id)).size }) },
      ];
      if (cards.length > 0) parts.push({ text: cards.map((id) => fullName(byId.get(id)!)).join(' + ') });
      else parts.push({ text: ch.balance != null ? t('wallet.sheet.selfFunded') : t('wallet.sheet.unlinkedCard') });
      if (r?.depletesOn && r.depletesToMethodId) {
        const target = byId.get(r.depletesToMethodId);
        parts.push({
          text: t('wallet.runway.depletesShort', { date: cnDateAuto(r.depletesOn, today), card: target ? methodName(target) : '' }),
          tone: 'warn',
        });
      }
      return parts;
    }
    const matched = routes.filter((x) => x.sub.id === focus.id);
    if (!matched.length) return [{ text: t('wallet.chain.hintHover') }];
    const first = matched[0];
    const parts = [first.cardId, first.walletId, first.channelId]
      .filter((id): id is string => !!id)
      .map((id) => {
        const m = byId.get(id);
        return m ? fullName(m) : '';
      })
      .filter(Boolean);
    const chainStr = [...parts, first.sub.name].join(' → ');
    return [{ text: chainStr, tone: 'strong' }, { text: first.subPriceText }];
  }, [focus, state.methods, runways, routes, today, graph.directSubCount, graph.directCardCount]);

  const hasCards = graph.cardList.length > 0;
  const hasWallets = hasThreeHop && graph.walletList.length > 0;
  const hasChannels = graph.channelList.length > 0 || graph.useDirectHub;
  const colClass = hasWallets && hasCards && hasChannels ? 'four-col' : !hasCards || (!hasWallets && !hasChannels) ? 'two-col' : '';
  const snapshotWidth = hasWallets ? 1180 : 960;

  const renderCardNode = (node: FundingNode, compact = false) => {
    const { card, direct, viaBranches, matchedPhases } = node;
    const mergedPid = card.id.startsWith('__pool__:') ? card.id.slice('__pool__:'.length) : undefined;
    const realCard = mergedPid ? (state.methods.find((x) => x.id === mergedPid) ?? card) : card;
    const r = mergedPid ? undefined : runways.get(card.id);
    const gap = shortfall30d(r, today);
    const fillPct = runwayFillPct(r);
    const allSubs = [...new Map([...direct, ...viaBranches.flatMap((x) => x.subs)].map((s) => [s.id, s])).values()];
    const monthly = sumPhasesMonthly(state, matchedPhases, today, card.currency);
    const accent = methodColor.get(card.id) ?? 'var(--indigo-9)';
    const dim = !snapshotMode && !!lit && !lit.cards.has(card.id);
    const on = !snapshotMode && !!lit && lit.cards.has(card.id);
    const viaSubs = new Set(viaBranches.flatMap((x) => x.subs.map((s) => s.id))).size;
    const credit = isCreditPool(card);
    const isStandaloneChannel = !mergedPid && isChannelMethod(card) && viaBranches.length === 0;
    const cardSubtitle = mergedPid
      ? t('wallet.pocket.count', { count: subPocketsOf(state.methods, mergedPid).length })
      : card.last4
        ? `•••• ${card.last4}`
        : credit
          ? t('wallet.pocket.roleCredit')
          : isChannelMethod(card) && card.balance != null
            ? t('wallet.sheet.selfFunded')
            : card.parentId
              ? t('wallet.pocket.roleStored')
              : card.currency;

    return (
      <div
        key={card.id}
        data-node-id={`card:${card.id}`}
        data-snapshot-keep=""
        role={snapshotMode ? undefined : 'button'}
        tabIndex={snapshotMode ? undefined : 0}
        className={`topo-node topo-card-node ${compact ? 'topo-pocket-node' : ''} ${dim ? 'dim' : ''} ${on ? 'lit' : ''}`}
        style={{ '--node-c': accent } as Record<string, string>}
        onMouseEnter={snapshotMode ? undefined : () => setFocus({ kind: 'card', id: card.id })}
        onFocus={snapshotMode ? undefined : () => setFocus({ kind: 'card', id: card.id })}
        onClick={snapshotMode ? undefined : () => onOpenMethod(realCard.id)}
        onKeyDown={
          snapshotMode
            ? undefined
            : (e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onOpenMethod(realCard.id);
                }
              }
        }
      >
        <div className="topo-node-top">
          {!compact && <MethodMark m={realCard} size={26} />}
          <div className="topo-node-id">
            <b>{mergedPid ? t('wallet.chain.poolGroup', { name: methodName(realCard) }) : methodName(card)}</b>
            <small>{cardSubtitle}</small>
          </div>
          {!snapshotMode &&
            onRebind &&
            allSubs.length > 0 &&
            (isStandaloneChannel ? (
              <button
                type="button"
                className="chip-btn topo-bind-btn"
                data-snapshot-hide
                onKeyDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onRebind(card, 'channel');
                }}
              >
                {t('wallet.chain.bindCard')}
              </button>
            ) : (
              <IconButton
                className="topo-act"
                data-snapshot-hide
                title={t('wallet.sheet.rebind')}
                aria-label={t('wallet.sheet.rebind')}
                onKeyDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onRebind(realCard, 'source');
                }}
              >
                <Icon name="swap" size={14} />
              </IconButton>
            ))}
        </div>
        <div className="topo-node-nums">
          <span className="topo-amt">
            <FxAmount total={monthly} direction={-1} ccy={card.currency} compact />
          </span>
          <span className="topo-tags">
            {direct.length > 0 && <span>{t('wallet.chain.directTag', { count: direct.length })}</span>}
            {viaSubs > 0 && <span>{t('wallet.chain.viaTag', { count: viaSubs })}</span>}
          </span>
        </div>
        {r && (
          <div className="topo-meter-wrap">
            <div className={`topo-meter ${gap > 0 ? 'warn' : r.depletesOn ? 'deplete' : ''}`}>
              <span style={{ width: `${fillPct}%` }} />
            </div>
            <div className="topo-meter-meta">
              <span>{formatTotal(r.partial.current, card.currency, { compact: true })}</span>
              {gap > 0 ? (
                <span className="topo-gap">{t('wallet.chain.needTopup', { amount: money(gap, card.currency) })}</span>
              ) : r.shortfall ? (
                <span>{cnDateAuto(r.shortfall.date, today)}</span>
              ) : r.depletesOn && r.depletesToMethodId ? (
                <span className="topo-spill-to">→ {methodName(state.methods.find((x) => x.id === r.depletesToMethodId) ?? card)}</span>
              ) : null}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="card copy-card topo-card" data-copy-card ref={captureRef}>
      <div className="card-h topo-head">
        <div>
          <CardTitle as="h3">{t('wallet.chain.title')}</CardTitle>
          {!snapshotMode && (
            <p className={`topo-insight ${focus ? 'active' : ''}`} data-snapshot-hide>
              {insightParts.map((part, i) => (
                <span key={i} className={`topo-insight-seg ${part.tone ?? ''}`}>
                  {part.text}
                </span>
              ))}
            </p>
          )}
        </div>
        {!snapshotMode && (
          <div className="copy-controls">
            {extraControls}
            {modeSwitch}
            <CopyImageButton render={() => snapshotCard(captureRef.current!, snapshotWidth)} />
          </div>
        )}
      </div>

      <div className={`topo-cols-head ${colClass}`}>
        {hasCards && (
          <span>
            {t('wallet.chain.colCards')} <b>{graph.cardList.length}</b>
          </span>
        )}
        {hasWallets && (
          <span>
            {t('wallet.chain.colWallets')} <b>{graph.walletList.length}</b>
          </span>
        )}
        {hasChannels && (
          <span>
            {hasWallets ? t('wallet.chain.colStores') : t('wallet.chain.colChannels')} <b>{graph.channelList.length}</b>
          </span>
        )}
        <span>
          {t('wallet.chain.colSubs')} <b>{graph.subList.length}</b>
        </span>
      </div>

      <div
        className="topo-stage"
        ref={stageRef}
        onMouseLeave={snapshotMode ? undefined : () => setFocus(null)}
        onBlur={
          snapshotMode
            ? undefined
            : (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(null);
              }
        }
      >
        <svg className="topo-svg" width={measured.w} height={measured.h} aria-hidden="true">
          {measured.edges.map((e) => {
            const active = !snapshotMode && !!lit && lit.edgeKeys.has(e.key);
            const isDirectEdge = e.kind === 'direct-in' || e.kind === 'direct-out';
            const opacity = active ? 0.94 : !lit || snapshotMode ? (isDirectEdge ? 0.56 : 0.52) : 0.08;
            return (
              <g key={e.key} className="topo-edge-g" style={{ opacity }}>
                <path
                  d={e.d}
                  fill="none"
                  stroke={e.color}
                  strokeWidth={active ? Math.max(2.4, e.strokeWidth + 0.8) : e.strokeWidth}
                  strokeLinecap="round"
                  strokeDasharray={isDirectEdge ? '4 4' : e.weight === 0 ? '2 4' : undefined}
                />
                {active && (
                  <>
                    <circle cx={e.x1} cy={e.y1} r={3} fill={e.color} />
                    <circle cx={e.x2} cy={e.y2} r={3} fill={e.color} />
                  </>
                )}
              </g>
            );
          })}
        </svg>

        <div className={`topo-grid ${colClass}`}>
          {/* 第 1 列：资金池（独立卡 + 品牌分组内置子资金池框） */}
          {hasCards && (
            <div className="topo-col">
              {graph.col1Slots.map((slot) => {
                if (slot.kind === 'single') return renderCardNode(slot.node, false);
                const groupColor = methodColor.get(slot.parent.id) ?? 'var(--green-9)';
                const anyLit = !snapshotMode && !!lit && slot.nodes.some((n) => lit.cards.has(n.card.id));
                const allDim = !snapshotMode && !!lit && !anyLit;
                return (
                  <div
                    key={`grp:${slot.parent.id}`}
                    className={`topo-pool-group ${allDim ? 'dim' : ''} ${anyLit ? 'lit' : ''}`}
                    style={{ '--group-c': groupColor } as Record<string, string>}
                  >
                    {snapshotMode ? (
                      <div className="topo-pool-group-head" data-snapshot-keep="">
                        <MethodMark m={slot.parent} size={18} flag={false} />
                        <span className="topo-pool-group-title">{t('wallet.chain.poolGroup', { name: methodName(slot.parent) })}</span>
                        <small>{slot.nodes.length}</small>
                      </div>
                    ) : (
                      <button type="button" className="topo-pool-group-head" data-snapshot-keep="" onClick={() => onOpenMethod(slot.parent.id)}>
                        <MethodMark m={slot.parent} size={18} flag={false} />
                        <span className="topo-pool-group-title">{t('wallet.chain.poolGroup', { name: methodName(slot.parent) })}</span>
                        <small>{slot.nodes.length}</small>
                      </button>
                    )}
                    <div className="topo-pool-group-list">{slot.nodes.map((n) => renderCardNode(n, true))}</div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 4 列模式第 2 列：支付钱包（微信 / 支付宝 / PayPal / Apple Pay） */}
          {hasWallets && (
            <div className="topo-col">
              {graph.walletList.map(({ wallet, subCount, phases }) => {
                const dim = !snapshotMode && !!lit && !lit.wallets.has(wallet.id);
                const on = !snapshotMode && !!lit && lit.wallets.has(wallet.id);
                const hoverCardColor = on && focus?.kind === 'card' ? methodColor.get(focus.id) : undefined;
                const accent = hoverCardColor ?? methodColor.get(wallet.id) ?? 'var(--green-9)';
                const monthly = sumPhasesMonthly(state, phases, today, wallet.currency);
                return (
                  <div
                    key={wallet.id}
                    data-node-id={`wallet:${wallet.id}`}
                    data-snapshot-keep=""
                    role={snapshotMode ? undefined : 'button'}
                    tabIndex={snapshotMode ? undefined : 0}
                    className={`topo-node topo-ch-node ${dim ? 'dim' : ''} ${on ? 'lit' : ''}`}
                    style={{ '--node-c': accent } as Record<string, string>}
                    onMouseEnter={snapshotMode ? undefined : () => setFocus({ kind: 'wallet', id: wallet.id })}
                    onFocus={snapshotMode ? undefined : () => setFocus({ kind: 'wallet', id: wallet.id })}
                    onClick={snapshotMode ? undefined : () => onOpenMethod(wallet.id)}
                    onKeyDown={
                      snapshotMode
                        ? undefined
                        : (e) => {
                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              onOpenMethod(wallet.id);
                            }
                          }
                    }
                  >
                    <div className="topo-node-top">
                      <MethodMark m={wallet} size={24} />
                      <div className="topo-node-id">
                        <b>{methodName(wallet)}</b>
                        <small>{t('wallet.card.subs', { count: subCount })}</small>
                      </div>
                      {!snapshotMode && onRebind && subCount > 0 && (
                        <IconButton
                          className="topo-act"
                          data-snapshot-hide
                          title={t('wallet.sheet.rebind')}
                          aria-label={t('wallet.sheet.rebind')}
                          onKeyDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRebind(wallet, 'channel');
                          }}
                        >
                          <Icon name="swap" size={14} />
                        </IconButton>
                      )}
                    </div>
                    {subCount > 0 && (
                      <div className="topo-node-nums">
                        <span className="topo-amt">
                          <FxAmount total={monthly} direction={-1} ccy={wallet.currency} compact />
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 中间/外层通道列（3 列模式为支付通道，4 列模式为应用商店） + 底部直接付款枢纽 */}
          {hasChannels && (
            <div className="topo-col">
              {graph.channelList.map(({ channel, standalone: isAlone, subCount, upWeights, phases }) => {
                const r = runways.get(channel.id);
                const fillPct = runwayFillPct(r);
                const multiCard = [...upWeights.values()].filter((w) => w > 0).length > 1;
                const dim = !snapshotMode && !!lit && !lit.channels.has(channel.id);
                const on = !snapshotMode && !!lit && lit.channels.has(channel.id);
                const hoverColor = on && (focus?.kind === 'card' || focus?.kind === 'wallet') ? methodColor.get(focus.id) : undefined;
                const accent = hoverColor ?? (multiCard ? 'var(--label)' : (methodColor.get(channel.id) ?? 'var(--gray-9)'));
                const monthly = sumPhasesMonthly(state, phases, today, channel.currency);
                const targetCard = r?.depletesToMethodId ? state.methods.find((x) => x.id === r.depletesToMethodId) : undefined;
                return (
                  <div
                    key={channel.id}
                    data-node-id={`ch:${channel.id}`}
                    data-snapshot-keep=""
                    role={snapshotMode ? undefined : 'button'}
                    tabIndex={snapshotMode ? undefined : 0}
                    className={`topo-node topo-ch-node ${isAlone ? 'alone' : ''} ${dim ? 'dim' : ''} ${on ? 'lit' : ''}`}
                    style={{ '--node-c': accent } as Record<string, string>}
                    onMouseEnter={snapshotMode ? undefined : () => setFocus({ kind: 'channel', id: channel.id })}
                    onFocus={snapshotMode ? undefined : () => setFocus({ kind: 'channel', id: channel.id })}
                    onClick={snapshotMode ? undefined : () => onOpenMethod(channel.id)}
                    onKeyDown={
                      snapshotMode
                        ? undefined
                        : (e) => {
                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              onOpenMethod(channel.id);
                            }
                          }
                    }
                  >
                    <div className="topo-node-top">
                      <MethodMark m={channel} size={24} />
                      <div className="topo-node-id">
                        <b>{methodName(channel)}</b>
                        <small>
                          {isAlone
                            ? channel.balance != null
                              ? t('wallet.sheet.selfFunded')
                              : t('wallet.sheet.unlinkedCard')
                            : t('wallet.card.subs', { count: subCount })}
                        </small>
                      </div>
                      {!snapshotMode && isAlone && onRebind && subCount > 0 && (
                        <button
                          type="button"
                          className="chip-btn topo-bind-btn"
                          data-snapshot-hide
                          onKeyDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRebind(channel, 'channel');
                          }}
                        >
                          {t('wallet.chain.bindCard')}
                        </button>
                      )}
                    </div>
                    {subCount > 0 && (
                      <div className="topo-node-nums">
                        <span className="topo-amt">
                          <FxAmount total={monthly} direction={-1} ccy={channel.currency} compact />
                        </span>
                        {r?.depletesOn && targetCard && <span className="topo-spill-pill">{cnDateAuto(r.depletesOn, today)}</span>}
                      </div>
                    )}
                    {r && (
                      <div className="topo-meter-wrap">
                        <div className={`topo-meter ${r.depletesOn ? 'deplete' : ''}`}>
                          <span style={{ width: `${fillPct}%` }} />
                        </div>
                        <div className="topo-meter-meta">
                          <span>
                            {t('wallet.card.balance')} {formatTotal(r.partial.current, channel.currency, { compact: true })}
                          </span>
                          {r.depletesOn && targetCard && <span className="topo-spill-to">→ {methodName(targetCard)}</span>}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {graph.useDirectHub && (
                <div
                  data-node-id={`ch:${DIRECT_CH_ID}`}
                  data-snapshot-keep=""
                  tabIndex={snapshotMode ? undefined : 0}
                  className={`topo-node topo-direct-hub ${!snapshotMode && !!lit && !lit.channels.has(DIRECT_CH_ID) ? 'dim' : ''} ${!snapshotMode && !!lit && lit.channels.has(DIRECT_CH_ID) ? 'lit' : ''}`}
                  style={{ '--node-c': 'var(--label-2)' } as Record<string, string>}
                  onMouseEnter={snapshotMode ? undefined : () => setFocus({ kind: 'channel', id: DIRECT_CH_ID })}
                  onFocus={snapshotMode ? undefined : () => setFocus({ kind: 'channel', id: DIRECT_CH_ID })}
                >
                  <span className="topo-direct-hub-ico" aria-hidden="true">
                    <Icon name="wallet" size={14} />
                  </span>
                  <span className="topo-direct-hub-name">{t('wallet.chain.direct')}</span>
                  <span className="topo-direct-hub-cnt">{graph.directSubCount}</span>
                </div>
              )}
            </div>
          )}

          {/* 最右列：活跃订阅 */}
          <div className="topo-col topo-col-subs">
            {graph.subList.map(({ sub, routes: subRoutes }) => {
              const primary = subRoutes[0];
              const accent =
                (primary.walletId
                  ? methodColor.get(primary.walletId)
                  : primary.cardId
                    ? methodColor.get(primary.cardId)
                    : primary.channelId
                      ? methodColor.get(primary.channelId)
                      : undefined) ?? 'var(--indigo-9)';
              const dim = !snapshotMode && !!lit && !lit.subs.has(sub.id);
              const on = !snapshotMode && !!lit && lit.subs.has(sub.id);
              const isDirect = !primary.channelId && !primary.walletId;
              const body = (
                <>
                  <SubIcon sub={sub} size={22} />
                  <span className="topo-sub-name">{sub.name}</span>
                  {primary.hasHistory && (
                    <span className="topo-hist-dot" title={t('detail.field.routeHistory')} aria-label={t('detail.field.routeHistory')}>
                      <Icon name="swap" size={11} />
                    </span>
                  )}
                  <span className="topo-sub-price">{primary.subPriceText}</span>
                </>
              );
              if (snapshotMode) {
                return (
                  <div
                    key={sub.id}
                    data-node-id={`sub:${sub.id}`}
                    data-snapshot-keep=""
                    className={`topo-node topo-sub-node ${isDirect ? 'direct' : ''}`}
                    style={{ '--node-c': accent } as Record<string, string>}
                  >
                    {body}
                  </div>
                );
              }
              return (
                <button
                  key={sub.id}
                  type="button"
                  data-node-id={`sub:${sub.id}`}
                  data-snapshot-keep=""
                  className={`topo-node topo-sub-node ${isDirect ? 'direct' : ''} ${dim ? 'dim' : ''} ${on ? 'lit' : ''}`}
                  style={{ '--node-c': accent } as Record<string, string>}
                  onMouseEnter={() => setFocus({ kind: 'sub', id: sub.id })}
                  onFocus={() => setFocus({ kind: 'sub', id: sub.id })}
                  onClick={() => onOpenSub(sub)}
                >
                  {body}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

/** 移动端与桌面列表模式：按终极资金池分组的清晰层级卡片（支持子池标明归属母钱包与 3 跳面包屑） */
function ChainListCards({
  state,
  today,
  nodes,
  standalone,
  runways,
  ro,
  hideCardsHeading,
  onOpenMethod,
  onOpenSub,
  onRebind,
}: {
  state: AppState;
  today: string;
  nodes: FundingNode[];
  standalone: Array<{ channel: PaymentMethod; subs: Subscription[]; phases: Subscription[] }>;
  runways: Map<string, Runway>;
  ro: boolean;
  hideCardsHeading?: boolean;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  onRebind?: (m: PaymentMethod, mode?: 'source' | 'channel') => void;
}) {
  return (
    <>
      {nodes.length > 0 && (
        <div className="stack" style={{ gap: 12 }}>
          {!hideCardsHeading && <div className="group-t">{t('wallet.chain.cards')}</div>}
          {nodes.map(({ card, direct, viaBranches, matchedPhases }) => {
            const r = runways.get(card.id);
            const gap = shortfall30d(r, today);
            const parent = parentWalletOf(state.methods, card);
            const allSubs = [...direct, ...viaBranches.flatMap((x) => x.subs)];
            const uniqueSubs = [...new Map(allSubs.map((s) => [s.id, s])).values()];
            const monthly = sumPhasesMonthly(state, matchedPhases, today, card.currency);
            const daysLeft = r?.runsOutOn ? diffDays(today, r.runsOutOn) : Infinity;
            const tone = r?.shortfall ? (daysLeft <= 7 ? 'red' : daysLeft <= 30 ? 'orange' : undefined) : undefined;
            const viaSubCount = new Set(viaBranches.flatMap((x) => x.subs.map((s) => s.id))).size;
            const isStandaloneChannel = isChannelMethod(card) && viaBranches.length === 0;
            const titleText = parent ? `${methodName(parent)} / ${methodName(card)}` : methodWithLast4(card, methodName(card));
            return (
              <section key={card.id} className="chain-card">
                <div
                  className="chain-card-head"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenMethod(card.id)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpenMethod(card.id))}
                >
                  <MethodMark m={card} size={34} />
                  <div className="chain-card-title">
                    <div className="chain-card-name">
                      <span>{titleText}</span>
                      {tone && <span className={`badge ${tone}`}>{t('wallet.card.low')}</span>}
                      {isCreditPool(card) && <span className="badge">{t('wallet.pocket.roleCredit')}</span>}
                    </div>
                    <div className="chain-card-sub">
                      {isStandaloneChannel && <span>{card.balance != null ? t('wallet.sheet.selfFunded') : t('wallet.sheet.unlinkedCard')}</span>}
                      <span>{t('wallet.card.subs', { count: uniqueSubs.length })}</span>
                      {viaSubCount > 0 && <span>{t('wallet.card.viaCount', { count: viaSubCount })}</span>}
                      {gap > 0 ? (
                        <span className="topo-gap">{t('wallet.chain.needTopup', { amount: money(gap, card.currency) })}</span>
                      ) : r?.shortfall ? (
                        <span>{cnDateAuto(r.shortfall.date, today)}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="chain-card-metrics">
                    <div>
                      <div className="chain-card-amt">
                        <FxAmount total={monthly} direction={-1} ccy={card.currency} compact />
                      </div>
                      {r && (
                        <div className="chain-card-bal">
                          {t('wallet.card.balance')} {formatTotal(r.partial.current, card.currency, { compact: true })}
                        </div>
                      )}
                    </div>
                    {!ro && onRebind && uniqueSubs.length > 0 && (
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRebind(card, isStandaloneChannel ? 'channel' : 'source');
                        }}
                      >
                        {isStandaloneChannel ? t('wallet.chain.bindCard') : t('wallet.sheet.rebindAction')}
                      </button>
                    )}
                    <Icon name="right" size={14} className="chain-chev" />
                  </div>
                </div>

                {(direct.length > 0 || viaBranches.length > 0) && (
                  <div className="chain-branches">
                    {direct.length > 0 &&
                      (isStandaloneChannel ? (
                        <div className="chain-branch single">
                          <div className="chain-subs">
                            {direct.map((s) => (
                              <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="chain-branch">
                          <div className="chain-via">
                            <MethodMark m={card} size={22} flag={false} />
                            <span className="chain-via-text">
                              <b>{t('wallet.chain.direct')}</b>
                              <small>{t('wallet.card.subs', { count: direct.length })}</small>
                            </span>
                          </div>
                          <div className="chain-subs">
                            {direct.map((s) => (
                              <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />
                            ))}
                          </div>
                        </div>
                      ))}
                    {viaBranches.map(({ key, channels, subs }) => {
                      const primaryCh = channels[0];
                      const chRunway = primaryCh ? runways.get(primaryCh.id) : undefined;
                      const chLabel = channels.map((c) => methodName(c)).join(' → ');
                      const chHint = chRunway
                        ? chRunway.depletesOn
                          ? t('wallet.runway.depletesShort', { date: cnDateAuto(chRunway.depletesOn, today), card: methodName(card) })
                          : `${t('wallet.card.balance')} ${formatTotal(chRunway.partial.current, primaryCh.currency, { compact: true })}`
                        : t('wallet.card.subs', { count: subs.length });
                      return (
                        <div key={key} className="chain-branch">
                          <button type="button" className="chain-via" onClick={() => primaryCh && onOpenMethod(primaryCh.id)}>
                            {primaryCh && <MethodMark m={primaryCh} size={22} />}
                            <span className="chain-via-text">
                              <b>{t('wallet.sheet.viaChannel', { name: chLabel })}</b>
                              <small>{chHint}</small>
                            </span>
                            <Icon name="right" size={13} className="chain-chev" />
                          </button>
                          <div className="chain-subs">
                            {subs.length > 0 ? (
                              subs.map((s) => <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />)
                            ) : (
                              <span className="muted" style={{ fontSize: 'var(--fs-1)', paddingTop: 6 }}>
                                {t('wallet.sheet.defaultFunding')}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {standalone.length > 0 && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="group-t">{t('wallet.chain.standalone')}</div>
          {standalone.map(({ channel, subs, phases }) => {
            const r = runways.get(channel.id);
            const monthly = sumPhasesMonthly(state, phases, today, channel.currency);
            return (
              <section key={channel.id} className="chain-card">
                <div
                  className="chain-card-head"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenMethod(channel.id)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpenMethod(channel.id))}
                >
                  <MethodMark m={channel} size={32} />
                  <div className="chain-card-title">
                    <div className="chain-card-name">
                      <span>{methodName(channel)}</span>
                    </div>
                    <div className="chain-card-sub">
                      <span>{channel.balance != null ? t('wallet.sheet.selfFunded') : t('wallet.sheet.unlinkedCard')}</span>
                      <span>{t('wallet.card.subs', { count: subs.length })}</span>
                    </div>
                  </div>
                  <div className="chain-card-metrics">
                    <div>
                      <div className="chain-card-amt">
                        <FxAmount total={monthly} direction={-1} ccy={channel.currency} compact />
                      </div>
                      {r && (
                        <div className="chain-card-bal">
                          {t('wallet.card.balance')} {formatTotal(r.partial.current, channel.currency, { compact: true })}
                        </div>
                      )}
                    </div>
                    {!ro && onRebind && subs.length > 0 && (
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRebind(channel, 'channel');
                        }}
                      >
                        {t('wallet.chain.bindCard')}
                      </button>
                    )}
                    <Icon name="right" size={14} className="chain-chev" />
                  </div>
                </div>
                <div className="chain-branches">
                  <div className="chain-branch single">
                    <div className="chain-subs">
                      {subs.map((s) => (
                        <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function SubChip({ s, state, today, onOpen }: { s: Subscription; state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const vs = bundleView(s, state.subscriptions);
  const cur = currentPhase(vs, today);
  return (
    <button type="button" className="chain-sub-chip" onClick={() => onOpen(s)}>
      <SubIcon sub={s} size={20} />
      <span className="chain-sub-name">{s.name}</span>
      <span className="chain-sub-price">
        {money(currentPrice(vs, today), cur.currency)} {cycleLabel(cur.cycle)}
      </span>
    </button>
  );
}

/**
 * 批量换绑资金源弹窗（支持 1 跳 / 2 跳 / 3 跳）：
 * - 从通道（如美区 App Store 或微信支付）发起：列出经此通道（含作为 3 跳中间跳或 2 跳兜底）的所有活跃订阅，统一切换下游资金源；
 * - 从资金池/银行卡发起：列出直刷与经各通道（含 3 跳）最终扣到此资金池的全部活跃订阅，自生效日起迁移，历史统计零篡改。
 */
export function RebindFundingSheet({
  source,
  initialMode,
  state,
  today,
  onClose,
}: {
  source: PaymentMethod;
  initialMode?: 'source' | 'channel';
  state: AppState;
  today: string;
  onClose: () => void;
}) {
  const isCh = isChannelMethod(source);
  const live = useMemo(() => liveSubs(state, today).filter((s) => !s.proxy), [state, today]);
  const defaultingChannels = useMemo(() => channelsDefaultingTo(state.methods, source.id), [state.methods, source.id]);
  const { channelEligible, sourceEligible, hasFundedVia } = useMemo(() => {
    const chSubs: Subscription[] = [];
    const srcSubs: Subscription[] = [];
    let fundedVia = defaultingChannels.length > 0;
    for (const s of live) {
      const vs = bundleView(s, state.subscriptions);
      const phases = [currentPhase(vs, today), ...activePhases(vs, today)];
      let onCh = false;
      let onSrc = false;
      for (const v of phases) {
        const route = paymentRouteAt(v, today);
        if (route.methodId === source.id || route.viaMethodId === source.id || (isCh && route.fundingMethodId === source.id)) onCh = true;
        if (route.fundingMethodId === source.id) {
          onSrc = true;
          fundedVia = true;
        } else if (route.methodId === source.id && !route.fundingMethodId) {
          onSrc = true;
        }
      }
      if (onCh) chSubs.push(s);
      if (onSrc) srcSubs.push(s);
    }
    return { channelEligible: chSubs, sourceEligible: srcSubs, hasFundedVia: fundedVia };
  }, [live, state.subscriptions, today, source.id, isCh, defaultingChannels.length]);

  const canSwitchMode = isCh && hasFundedVia && channelEligible.length > 0 && sourceEligible.length > 0;
  const [rebindMode, setRebindMode] = useState<'source' | 'channel'>(() => initialMode ?? (isCh && !hasFundedVia ? 'channel' : 'source'));
  const fromChannel = rebindMode === 'channel';
  const eligible = fromChannel ? channelEligible : sourceEligible;
  const candidates = useMemo(
    () => (fromChannel ? defaultFundingOptions(state.methods, source.id, source.parentId) : fundingCandidates(state.methods, source.id)),
    [state.methods, source.id, source.parentId, fromChannel],
  );
  const [targetId, setTargetId] = useState<string | undefined>(() => candidates.find((c) => c.id !== source.defaultFundingId)?.id ?? candidates[0]?.id);
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(eligible.map((s) => s.id)));
  const [syncDefault, setSyncDefault] = useState(fromChannel || defaultingChannels.length > 0);

  const switchMode = (next: 'source' | 'channel') => {
    if (next === rebindMode) return;
    const nextElig = next === 'channel' ? channelEligible : sourceEligible;
    const nextCands = next === 'channel' ? defaultFundingOptions(state.methods, source.id, source.parentId) : fundingCandidates(state.methods, source.id);
    setRebindMode(next);
    setPicked(new Set(nextElig.map((s) => s.id)));
    setTargetId((cur) =>
      cur && nextCands.some((c) => c.id === cur) ? cur : (nextCands.find((c) => c.id !== source.defaultFundingId)?.id ?? nextCands[0]?.id),
    );
    setSyncDefault(next === 'channel' || defaultingChannels.length > 0);
  };

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const channelIds = useMemo(() => new Set(state.methods.filter(isChannelMethod).map((m) => m.id)), [state.methods]);
  const canClearChannel =
    fromChannel &&
    (!!source.defaultFundingId ||
      eligible.some((s) => {
        if (!picked.has(s.id)) return false;
        const vs = bundleView(s, state.subscriptions);
        return [currentPhase(vs, today), ...activePhases(vs, today)].some((v) => {
          const rt = paymentRouteAt(v, today);
          return !!rt.fundingMethodId && rt.fundingMethodId !== source.id;
        });
      }));
  const canSubmit = picked.size > 0 && (!!targetId || canClearChannel);

  const submit = () =>
    run(
      async () => {
        const latest = getState();
        const updated = batchRebindFunding(
          latest.subscriptions,
          picked,
          effectiveDate,
          targetId,
          today,
          channelIds,
          fromChannel ? { channelId: source.id } : { cardId: source.id },
        );
        const updatedMethods: PaymentMethod[] = [];
        if (fromChannel && syncDefault) {
          const latestSource = latest.methods.find((m) => m.id === source.id) ?? source;
          if (latestSource.defaultFundingId !== targetId) {
            updatedMethods.push({ ...latestSource, defaultFundingId: targetId });
          }
        } else if (!fromChannel && syncDefault && targetId) {
          for (const ch of channelsDefaultingTo(latest.methods, source.id)) {
            if (ch.id !== targetId) updatedMethods.push({ ...ch, defaultFundingId: targetId });
          }
        }
        if (updated.length) {
          await saveSubsBatch(updated, {
            ...(updatedMethods.length ? { methods: updatedMethods } : {}),
            ...(latest.rev != null ? { preview: { expectedRev: latest.rev, expectedDay: today } } : {}),
          });
        } else {
          for (const pm of updatedMethods) await saveMethod(pm);
        }
        onClose();
      },
      t('wallet.rebind.saved', { count: picked.size }),
    );

  return (
    <Sheet
      narrow
      title={t('wallet.rebind.title')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!canSubmit} onClick={submit}>
            {t('wallet.rebind.submit', { count: picked.size })}
          </button>
        </>
      }
    >
      <div className="stack">
        {canSwitchMode && (
          <Seg
            small
            value={rebindMode}
            onChange={switchMode}
            options={[
              ['source', t('wallet.rebind.modeSource')],
              ['channel', t('wallet.rebind.modeChannel')],
            ]}
          />
        )}
        <Group foot={t('wallet.rebind.effectiveHint')}>
          <Cell label={t('wallet.rebind.target')}>
            <MethodPicker
              methods={candidates}
              allMethods={state.methods}
              value={targetId}
              onChange={setTargetId}
              noneLabel={fromChannel ? t('editor.field.fundingMethodNone') : undefined}
            />
          </Cell>
          <Cell label={t('wallet.rebind.effective')}>
            <DatePicker ariaLabel={t('wallet.rebind.effective')} value={effectiveDate} onChange={(v) => v && setEffectiveDate(v)} />
          </Cell>
          {fromChannel && (
            <Cell label={t('wallet.rebind.updateDefault', { name: methodName(source) })}>
              <Toggle label={t('wallet.rebind.updateDefault', { name: methodName(source) })} checked={syncDefault} onChange={setSyncDefault} />
            </Cell>
          )}
          {!fromChannel && defaultingChannels.length > 0 && (
            <Cell label={t('wallet.rebind.updateChannels', { count: defaultingChannels.length })}>
              <Toggle label={t('wallet.rebind.updateChannels', { count: defaultingChannels.length })} checked={syncDefault} onChange={setSyncDefault} />
            </Cell>
          )}
        </Group>

        <Group title={t('wallet.rebind.subs', { count: picked.size })}>
          {eligible.length === 0 ? (
            <div className="cell muted">{t('wallet.rebind.none')}</div>
          ) : (
            eligible.map((s) => {
              const vs = bundleView(s, state.subscriptions);
              const cur = currentPhase(vs, today);
              const route = paymentRouteAt(cur, today);
              const hops = routeHops(route)
                .map((id) => state.methods.find((x) => x.id === id))
                .filter((x): x is PaymentMethod => !!x);
              const on = picked.has(s.id);
              const subLine = hops.map((m, i) => (i === hops.length - 1 ? methodWithLast4(m, methodName(m)) : methodName(m))).join(' → ');
              return (
                <button key={s.id} type="button" className="rebind-row" role="checkbox" aria-checked={on} onClick={() => toggle(s.id)}>
                  <span className={`rebind-check ${on ? 'on' : ''}`} aria-hidden="true">
                    {on && <Icon name="check" size={12} />}
                  </span>
                  <SubIcon sub={s} size={26} />
                  <span className="rebind-row-meta">
                    <b>{s.name}</b>
                    {subLine && <small>{subLine}</small>}
                  </span>
                  <span className="muted" style={{ fontSize: 'var(--fs-1)', fontVariantNumeric: 'tabular-nums' }}>
                    {money(currentPrice(vs, today), cur.currency)}
                  </span>
                </button>
              );
            })
          )}
        </Group>
      </div>
    </Sheet>
  );
}
