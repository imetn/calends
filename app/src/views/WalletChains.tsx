import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { activePhases, currentPhase, currentPrice, cycleLabel, diffDays, monthlyTotalByBasis, type Runway } from '../../../shared/billing.ts';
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
  methodWithLast4,
  paymentRouteAt,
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

interface FundingNode {
  card: PaymentMethod;
  direct: Subscription[];
  viaChannels: Array<{ channel: PaymentMethod; subs: Subscription[] }>;
}

interface ChainRoute {
  key: string;
  sub: Subscription;
  cardId?: string;
  channelId?: string;
  monthlyBase: number;
  subPriceText: string;
  hasHistory: boolean;
}

type FocusNode = { kind: 'card' | 'channel' | 'sub'; id: string } | null;

const DIRECT_CH_ID = '__direct__';

/** 品牌支付通道未自定义颜色时的默认语义色（与图标色相一致，避免微信图标配红线等违和感） */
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
  kind: 'card-ch' | 'ch-sub' | 'direct-in' | 'direct-out';
  fromNode: string;
  toNode: string;
  cardId?: string;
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

/** 精确计算资金卡/通道在未来 30 天内的最大余额缺口（复用两阶段瀑布流 forecast，绝不双计） */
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

/** 钱包「链路」视图：顶部 4 枚资金雷达 KPI + 宽屏交互式三列资金拓扑图（支持悬停高亮与图片导出）+ 移动端/列表分组视图 */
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
  const narrow = boardW < 680;
  const [mode, setMode] = useState<'graph' | 'list'>('graph');
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const byId = useMemo(() => new Map(state.methods.map((m) => [m.id, m])), [state.methods]);

  const methodColor = useMemo(() => {
    const map = new Map<string, string>();
    state.methods.forEach((m, i) => {
      const brand = !m.color ? KIND_TOPO_COLOR[m.kind] : undefined;
      map.set(m.id, brand ?? tint(methodTint(m, i), 9));
    });
    return map;
  }, [state.methods]);

  const { nodes, standalone, routes, kpi } = useMemo(() => {
    const directMap = new Map<string, Subscription[]>();
    const viaMap = new Map<string, Map<string, Subscription[]>>();
    const unbackedChannelMap = new Map<string, Subscription[]>();
    const seen = new Set<string>();
    const routeList: ChainRoute[] = [];
    const seenRoute = new Set<string>();

    const pushMap = (map: Map<string, Subscription[]>, key: string, sub: Subscription) => {
      const list = map.get(key);
      if (list) {
        if (!list.some((x) => x.id === sub.id)) list.push(sub);
      } else {
        map.set(key, [sub]);
      }
    };

    const entries: Array<{ sub: Subscription; v: Subscription; route: ReturnType<typeof paymentRouteAt> }> = [];
    for (const s of live) {
      if (s.proxy) continue;
      const vs = bundleView(s, state.subscriptions);
      const phases = [currentPhase(vs, today), ...activePhases(vs, today)];
      for (const v of phases) {
        const route = paymentRouteAt(v, today);
        if (!route.methodId || !byId.has(route.methodId)) continue;
        entries.push({ sub: s, v, route });
      }
    }

    // 按真实资金流向把每个支付方式严格划入左列「资金来源」或中列「支付通道」（sourceIds ∩ channelIds = ∅），彻底杜绝同一方式分裂重复
    const roles = classifyTopologyRoles(
      state.methods,
      entries.map((e) => e.route),
    );

    for (const { sub: s, v, route } of entries) {
      const mId = route.methodId!;
      const hasFunding = !!route.fundingMethodId && byId.has(route.fundingMethodId) && route.fundingMethodId !== mId;
      let cardId: string | undefined;
      let channelId: string | undefined;

      if (hasFunding && route.fundingMethodId) {
        cardId = roles.sourceRootOf(route.fundingMethodId);
        channelId = mId;
        if (cardId) {
          let chMap = viaMap.get(cardId);
          if (!chMap) {
            chMap = new Map();
            viaMap.set(cardId, chMap);
          }
          pushMap(chMap, mId, s);
          seen.add(cardId);
        } else {
          pushMap(unbackedChannelMap, mId, s);
        }
        seen.add(mId);
      } else if (roles.sourceIds.has(mId)) {
        // 终端卡以及未挂上游卡的微信/支付宝/余额商店：直接归位第 1 列「资金来源」，直付走底部「直接付款」枢纽
        cardId = mId;
        channelId = undefined;
        pushMap(directMap, mId, s);
        seen.add(mId);
      } else {
        // 罕见混合通道：同通道下既有挂底卡订阅又有未挂底卡订阅，通道只留在第 2 列，不向第 1 列复制
        cardId = undefined;
        channelId = mId;
        pushMap(unbackedChannelMap, mId, s);
        seen.add(mId);
      }

      const rKey = `${cardId ?? ''}\u0001${channelId ?? ''}\u0001${s.id}`;
      if (!seenRoute.has(rKey)) {
        seenRoute.add(rKey);
        const monthly = monthlyTotalByBasis(state, v, today, cardId ?? channelId ?? '', cardId ? 'funding' : 'channel', false, base);
        const curPrice = currentPrice(v, today);
        routeList.push({
          key: rKey,
          sub: s,
          cardId,
          channelId,
          monthlyBase: Number.isFinite(monthly.value) ? Math.max(0, monthly.value) : Math.max(0, toBaseAt(state, curPrice, v.currency, today, base) || 0),
          subPriceText: `${money(curPrice, v.currency)} ${cycleLabel(v.cycle)}`,
          hasHistory: (v.paymentHistory?.length ?? 0) > 1,
        });
      }
    }

    const built: FundingNode[] = state.methods
      .filter((m) => roles.sourceIds.has(m.id))
      .map((card) => {
        const chMap = viaMap.get(card.id);
        const viaChannels: Array<{ channel: PaymentMethod; subs: Subscription[] }> = [];
        for (const m of state.methods) {
          const subs = chMap?.get(m.id);
          if (subs?.length) viaChannels.push({ channel: m, subs });
        }
        for (const m of state.methods) {
          if (roles.channelIds.has(m.id) && roles.sourceRootOf(m.defaultFundingId ?? '') === card.id && !viaChannels.some((x) => x.channel.id === m.id)) {
            viaChannels.push({ channel: m, subs: [] });
          }
        }
        return {
          card,
          direct: directMap.get(card.id) ?? [],
          viaChannels,
        };
      })
      .filter((n) => n.direct.length > 0 || n.viaChannels.length > 0 || seen.has(n.card.id));

    // 仅在混合通道（同通道同时存在挂卡与未挂卡订阅）时保留未挂卡分组，普通独立账户已统一归位第 1 列
    const alone = state.methods
      .filter((m) => roles.channelIds.has(m.id) && (unbackedChannelMap.get(m.id)?.length ?? 0) > 0)
      .map((channel) => ({ channel, subs: unbackedChannelMap.get(channel.id) ?? [] }));

    // 顶部 4 枚 KPI 统计：与拓扑图各列及资金来源口径严格一致，绝不双计
    const cardMonthlyTotals: FxTotal[] = [];
    let trackedCards = 0;
    let gapCardCount = 0;
    const gapTotals: FxTotal[] = [];
    for (const n of built) {
      const uniq = [...new Map([...n.direct, ...n.viaChannels.flatMap((x) => x.subs)].map((s) => [s.id, s])).values()];
      for (const s of uniq) {
        cardMonthlyTotals.push(monthlyTotalByBasis(state, s, today, n.card.id, 'funding', false, base));
      }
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
      for (const s of a.subs) {
        cardMonthlyTotals.push(monthlyTotalByBasis(state, s, today, a.channel.id, 'channel', false, base));
      }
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
    const col2Channels = new Set<string>();
    for (const n of built) {
      for (const vc of n.viaChannels) col2Channels.add(vc.channel.id);
    }
    for (const a of alone) col2Channels.add(a.channel.id);
    for (const r of routeList) {
      if (r.channelId) col2Channels.add(r.channelId);
    }
    for (const m of state.methods) {
      if (!roles.channelIds.has(m.id)) continue;
      const r = runways.get(m.id);
      if (r && r.current > 0) {
        bufferTotals.push(convertedTotal(state, r.current, m.currency, today, base));
      }
    }

    const viaSubIds = new Set(routeList.filter((r) => !!r.channelId).map((r) => r.sub.id));
    const directSubIds = new Set(routeList.filter((r) => r.cardId && !r.channelId).map((r) => r.sub.id));

    return {
      nodes: built,
      standalone: alone,
      routes: routeList,
      kpi: {
        monthlyTotal: sumTotals(cardMonthlyTotals),
        cardCount: built.length,
        channelCount: col2Channels.size,
        viaSubCount: viaSubIds.size,
        directSubCount: directSubIds.size,
        bufferTotal: sumTotals(bufferTotals),
        hasBuffer: bufferTotals.length > 0,
        trackedCards,
        gapCardCount,
        gapTotal: sumTotals(gapTotals),
      },
    };
  }, [state, live, today, byId, runways, base]);

  const hasAnyChain = nodes.some((n) => n.viaChannels.length > 0);
  if (!nodes.length && !standalone.length) {
    return <EmptyState kind="wallet" size="hero" title={t('wallet.chain.empty')} />;
  }

  const showGraph = !narrow && mode === 'graph';
  const canRebind = !ro && state.methods.length > 1;

  return (
    <div className="chain-board" ref={boardBox}>
      {/* 顶部 4 枚资金雷达指标：复用全站原生 MetricCards */}
      <MetricCards>
        <Metric
          label={t('wallet.chain.kpiSpend')}
          value={<FxAmount total={kpi.monthlyTotal} direction={-1} ccy={base} compact />}
          note={t('wallet.chain.kpiSubsSplit', { via: kpi.viaSubCount, direct: kpi.directSubCount })}
        />
        <Metric
          label={t('wallet.chain.kpiTopology')}
          value={t('wallet.chain.kpiTopologySub', { cards: kpi.cardCount, channels: kpi.channelCount })}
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
          nodes={nodes}
          standalone={standalone}
          routes={routes}
          runways={runways}
          methodColor={methodColor}
          onOpenMethod={onOpenMethod}
          onOpenSub={onOpenSub}
          onRebind={canRebind ? onRebind : undefined}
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
          {!narrow && (
            <div className="chain-bar">
              <div className="group-t" style={{ margin: 0 }}>
                {t('wallet.chain.cards')}
              </div>
              <Seg
                small
                value={mode}
                onChange={setMode}
                options={[
                  ['graph', t('wallet.chain.modeGraph')],
                  ['list', t('wallet.chain.modeList')],
                ]}
              />
            </div>
          )}
          <ChainListCards
            state={state}
            today={today}
            nodes={nodes}
            standalone={standalone}
            runways={runways}
            ro={!canRebind}
            hideCardsHeading={!narrow}
            onOpenMethod={onOpenMethod}
            onOpenSub={onOpenSub}
            onRebind={onRebind}
          />
        </>
      )}
    </div>
  );
}

/**
 * 宽屏交互式三列资金拓扑图（资金卡 → 支付通道 → 活跃订阅）：
 * - 每个真实支付通道只渲染一个节点，精准还原「同一 Apple Pay / 微信挂多张底卡」的多对多拓扑；
 * - SVG 三次贝塞尔连线按月流量缩放粗细并做端口微分散，直刷订阅用细虚线直接跨列连接；
 * - 悬停任意节点按真实路径表精确点亮整条资金链，不误亮同通道下其他资金卡的订阅。
 */
function WalletFlowMap({
  state,
  today,
  nodes,
  standalone,
  routes,
  runways,
  methodColor,
  onOpenMethod,
  onOpenSub,
  onRebind,
  modeSwitch,
  snapshotMode = false,
}: {
  state: AppState;
  today: string;
  nodes: FundingNode[];
  standalone: Array<{ channel: PaymentMethod; subs: Subscription[] }>;
  routes: ChainRoute[];
  runways: Map<string, Runway>;
  methodColor: Map<string, string>;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  onRebind?: (m: PaymentMethod, mode?: 'source' | 'channel') => void;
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
      nodes={nodes}
      standalone={standalone}
      routes={routes}
      runways={runways}
      methodColor={methodColor}
      onOpenMethod={onOpenMethod}
      onOpenSub={onOpenSub}
      snapshotMode
    />
  ));

  // 构建去重、交叉最少的 3 列有序节点与有向边
  const graph = useMemo(() => {
    const byId = new Map(state.methods.map((m) => [m.id, m]));

    // 第 1 列：挂接通道的资金源排前、纯直付资金源排后（就近对齐底部「直接付款」枢纽），组内按月支出降序
    const cardMonthly = new Map<string, number>();
    for (const r of routes) {
      if (r.cardId) cardMonthly.set(r.cardId, (cardMonthly.get(r.cardId) ?? 0) + r.monthlyBase);
    }
    const cardList = [...nodes].sort(
      (a, b) => Number(b.viaChannels.length > 0) - Number(a.viaChannels.length > 0) || (cardMonthly.get(b.card.id) ?? 0) - (cardMonthly.get(a.card.id) ?? 0),
    );
    const cardRank = new Map(cardList.map((n, i) => [n.card.id, i]));

    // 第 2 列：合并所有活跃通道 + 仅作默认指向的通道 + 独立通道（每个通道唯一出现一次）
    const channelMap = new Map<
      string,
      { channel: PaymentMethod; standalone: boolean; cardWeights: Map<string, number>; subCount: number; monthlyBase: number }
    >();
    const ensureChannel = (ch: PaymentMethod, isStandalone: boolean) => {
      let item = channelMap.get(ch.id);
      if (!item) {
        item = { channel: ch, standalone: isStandalone, cardWeights: new Map(), subCount: 0, monthlyBase: 0 };
        channelMap.set(ch.id, item);
      } else if (!isStandalone) {
        item.standalone = false;
      }
      return item;
    };
    for (const n of cardList) {
      for (const vc of n.viaChannels) {
        const item = ensureChannel(vc.channel, false);
        if (!item.cardWeights.has(n.card.id)) item.cardWeights.set(n.card.id, 0);
      }
    }
    for (const a of standalone) ensureChannel(a.channel, true);
    for (const r of routes) {
      if (!r.channelId) continue;
      const ch = byId.get(r.channelId);
      if (!ch) continue;
      const item = ensureChannel(ch, !r.cardId);
      item.subCount++;
      item.monthlyBase += r.monthlyBase;
      if (r.cardId) item.cardWeights.set(r.cardId, (item.cardWeights.get(r.cardId) ?? 0) + Math.max(1, r.monthlyBase));
    }

    // 通道按上游资金卡重心排序（重心靠上的排前，独立通道排末），大幅减少交叉
    const barycenter = (weights: Map<string, number>) => {
      let num = 0;
      let den = 0;
      for (const [cid, w] of weights) {
        const idx = cardRank.get(cid);
        if (idx === undefined) continue;
        const wt = Math.max(1, w);
        num += idx * wt;
        den += wt;
      }
      return den > 0 ? num / den : 999;
    };
    const channelList = [...channelMap.values()].sort((a, b) => {
      if (a.standalone !== b.standalone) return a.standalone ? 1 : -1;
      return barycenter(a.cardWeights) - barycenter(b.cardWeights) || b.monthlyBase - a.monthlyBase;
    });
    const channelRank = new Map(channelList.map((c, i) => [c.channel.id, i]));

    // 第 3 列：订阅节点（同订阅去重，优先跟所属通道对齐聚类，直刷订阅集中在底部并按资金卡序排列）
    const subMap = new Map<string, { sub: Subscription; routes: ChainRoute[]; totalBase: number; sortGroup: number; sortPrimary: number }>();
    for (const r of routes) {
      const existing = subMap.get(r.sub.id);
      if (existing) {
        existing.routes.push(r);
        existing.totalBase += r.monthlyBase;
      } else {
        const isVia = !!r.channelId;
        subMap.set(r.sub.id, {
          sub: r.sub,
          routes: [r],
          totalBase: r.monthlyBase,
          sortGroup: isVia ? 0 : 1,
          sortPrimary: isVia ? (channelRank.get(r.channelId!) ?? 999) : (cardRank.get(r.cardId ?? '') ?? 999),
        });
      }
    }
    const subList = [...subMap.values()].sort((a, b) => a.sortGroup - b.sortGroup || a.sortPrimary - b.sortPrimary || b.totalBase - a.totalBase);

    // 构造边：card->channel、channel->sub；直刷订阅经中列底部的轻量虚线「直接刷卡」中转枢纽，彻底避免跨列穿卡
    const edges: TopoEdge[] = [];
    const directCardAgg = new Map<string, number>();
    const directSubs = new Set<string>();
    const cardChAgg = new Map<string, { cardId: string; channelId: string; weight: number }>();
    for (const r of routes) {
      if (r.cardId && r.channelId) {
        const k = `${r.cardId}\u0001${r.channelId}`;
        const cur = cardChAgg.get(k);
        if (cur) cur.weight += r.monthlyBase;
        else cardChAgg.set(k, { cardId: r.cardId, channelId: r.channelId, weight: r.monthlyBase });
      } else if (r.cardId && !r.channelId) {
        directCardAgg.set(r.cardId, (directCardAgg.get(r.cardId) ?? 0) + r.monthlyBase);
        directSubs.add(r.sub.id);
      }
    }
    const useDirectHub = channelList.length > 0 && directSubs.size > 0;
    // 仅有 defaultFundingId 指向、尚无订阅的通道也补一条柔和连线，展示配置关系
    for (const n of cardList) {
      for (const vc of n.viaChannels) {
        const k = `${n.card.id}\u0001${vc.channel.id}`;
        if (!cardChAgg.has(k)) cardChAgg.set(k, { cardId: n.card.id, channelId: vc.channel.id, weight: 0 });
      }
    }
    for (const { cardId, channelId, weight } of cardChAgg.values()) {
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
          key: `cs:${r.channelId}:${r.sub.id}:${r.cardId ?? ''}`,
          kind: 'ch-sub',
          fromNode: `ch:${r.channelId}`,
          toNode: `sub:${r.sub.id}`,
          cardId: r.cardId,
          channelId: r.channelId,
          subId: r.sub.id,
          weight: r.monthlyBase,
          color: (r.cardId ? methodColor.get(r.cardId) : methodColor.get(r.channelId)) ?? 'var(--indigo-9)',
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
      cardList,
      channelList,
      subList,
      edges,
      useDirectHub,
      directSubCount: directSubs.size,
      directCardCount: directCardAgg.size,
    };
  }, [state.methods, nodes, standalone, routes, methodColor]);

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
    const fanOffset = (idx: number, total: number, h: number) => {
      if (total <= 1) return 0;
      const spread = Math.min(26, h * 0.38);
      return (idx / (total - 1) - 0.5) * 2 * spread;
    };

    const nextEdges: MeasuredEdge[] = valid.map((e) => {
      const a = rects.get(e.fromNode)!;
      const b = rects.get(e.toNode)!;
      const outList = outByNode.get(e.fromNode)!;
      const inList = inByNode.get(e.toNode)!;
      const x1 = a.right;
      const y1 = a.midY + fanOffset(outList.indexOf(e), outList.length, a.height);
      const x2 = b.left;
      const y2 = b.midY + fanOffset(inList.indexOf(e), inList.length, b.height);
      const dx = Math.max(24, (x2 - x1) * 0.44);
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const ratio = e.weight > 0 ? Math.sqrt(e.weight / maxWeight) : 0;
      const isDirectEdge = e.kind === 'direct-in' || e.kind === 'direct-out';
      const strokeWidth = isDirectEdge ? 1.6 + ratio * 1.4 : 1.6 + ratio * 2.8;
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

  // 按真实路由表计算精确的跨三列联动高亮集合
  const lit = useMemo(() => {
    if (!focus) return null;
    const cards = new Set<string>();
    const channels = new Set<string>();
    const subs = new Set<string>();
    const edgeKeys = new Set<string>();

    if (focus.kind === 'card') cards.add(focus.id);
    if (focus.kind === 'channel') channels.add(focus.id);
    if (focus.kind === 'sub') subs.add(focus.id);

    for (const r of routes) {
      const hit =
        (focus.kind === 'card' && r.cardId === focus.id) ||
        (focus.kind === 'channel' && (focus.id === DIRECT_CH_ID ? !!r.cardId && !r.channelId : r.channelId === focus.id)) ||
        (focus.kind === 'sub' && r.sub.id === focus.id);
      if (!hit) continue;
      if (r.cardId) cards.add(r.cardId);
      if (r.channelId) channels.add(r.channelId);
      else if (r.cardId && graph.useDirectHub) channels.add(DIRECT_CH_ID);
      subs.add(r.sub.id);
      if (r.cardId && r.channelId) {
        edgeKeys.add(`cc:${r.cardId}:${r.channelId}`);
        edgeKeys.add(`cs:${r.channelId}:${r.sub.id}:${r.cardId}`);
      } else if (r.channelId) {
        edgeKeys.add(`cs:${r.channelId}:${r.sub.id}:`);
      } else if (r.cardId) {
        if (graph.useDirectHub) edgeKeys.add(`di:${r.cardId}`);
        edgeKeys.add(`ds:${r.cardId}:${r.sub.id}`);
      }
    }
    // 仅有默认资金卡指向、无订阅的边也同步点亮
    for (const e of graph.edges) {
      if (e.kind !== 'card-ch' || e.weight > 0) continue;
      if ((focus.kind === 'card' && e.cardId === focus.id) || (focus.kind === 'channel' && e.channelId === focus.id)) {
        if (e.cardId) cards.add(e.cardId);
        if (e.channelId) channels.add(e.channelId);
        edgeKeys.add(e.key);
      }
    }

    return { cards, channels, subs, edgeKeys };
  }, [focus, routes, graph.edges, graph.useDirectHub]);

  // 顶部聚焦洞察（结构化分段 + 30 天缺口预警色，杜绝数字串读）
  const insightParts = useMemo<InsightPart[]>(() => {
    if (!focus) return [{ text: t('wallet.chain.hintHover') }];
    const byId = new Map(state.methods.map((m) => [m.id, m]));
    if (focus.kind === 'card') {
      const m = byId.get(focus.id);
      if (!m) return [{ text: t('wallet.chain.hintHover') }];
      const r = runways.get(m.id);
      const gap = shortfall30d(r, today);
      const matched = routes.filter((x) => x.cardId === m.id);
      const viaCount = new Set(matched.filter((x) => !!x.channelId).map((x) => x.sub.id)).size;
      const parts: InsightPart[] = [
        { text: methodWithLast4(m, methodName(m)), tone: 'strong' },
        { text: t('wallet.card.subs', { count: new Set(matched.map((x) => x.sub.id)).size }) },
      ];
      if (viaCount > 0) parts.push({ text: t('wallet.chain.viaTag', { count: viaCount }) });
      if (r) {
        parts.push({ text: `${t('wallet.card.balance')} ${formatTotal(r.partial.current, m.currency, { compact: true })}` });
        if (gap > 0) parts.push({ text: t('wallet.chain.needTopup', { amount: money(gap, m.currency) }), tone: 'warn' });
      }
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
      if (cards.length > 0) parts.push({ text: cards.map((id) => methodName(byId.get(id)!)).join(' + ') });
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
    const ch = first.channelId ? byId.get(first.channelId) : undefined;
    const card = first.cardId ? byId.get(first.cardId) : undefined;
    const chainStr =
      card && ch
        ? `${methodWithLast4(card, methodName(card))} → ${methodName(ch)} → ${first.sub.name}`
        : card
          ? `${methodWithLast4(card, methodName(card))} → ${first.sub.name}`
          : ch
            ? `${methodName(ch)} → ${first.sub.name}`
            : first.sub.name;
    return [{ text: chainStr, tone: 'strong' }, { text: first.subPriceText }];
  }, [focus, state.methods, runways, routes, today, graph.directSubCount, graph.directCardCount]);

  const hasCards = graph.cardList.length > 0;
  const hasChannels = graph.channelList.length > 0;
  const twoCol = !hasCards || !hasChannels;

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
            {modeSwitch}
            <CopyImageButton render={() => snapshotCard(captureRef.current!, 960)} />
          </div>
        )}
      </div>

      <div className={`topo-cols-head ${twoCol ? 'two-col' : ''}`}>
        {hasCards && (
          <span>
            {t('wallet.chain.colCards')} <b>{graph.cardList.length}</b>
          </span>
        )}
        {hasChannels && (
          <span>
            {t('wallet.chain.colChannels')} <b>{graph.channelList.length}</b>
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

        <div className={`topo-grid ${twoCol ? 'two-col' : ''}`}>
          {/* 第 1 列：底层资金卡 */}
          {hasCards && (
            <div className="topo-col">
              {graph.cardList.map(({ card, direct, viaChannels }) => {
                const r = runways.get(card.id);
                const gap = shortfall30d(r, today);
                const fillPct = runwayFillPct(r);
                const allSubs = [...new Map([...direct, ...viaChannels.flatMap((x) => x.subs)].map((s) => [s.id, s])).values()];
                const monthly = sumTotals(allSubs.map((s) => monthlyTotalByBasis(state, s, today, card.id, 'funding', false, card.currency)));
                const accent = methodColor.get(card.id) ?? 'var(--indigo-9)';
                const dim = !snapshotMode && !!lit && !lit.cards.has(card.id);
                const on = !snapshotMode && !!lit && lit.cards.has(card.id);
                const viaSubs = viaChannels.reduce((acc, x) => acc + x.subs.length, 0);
                const isStandaloneChannel = isChannelMethod(card) && viaChannels.length === 0;
                const cardSubtitle = card.last4
                  ? `•••• ${card.last4}`
                  : isChannelMethod(card) && card.balance != null
                    ? t('wallet.sheet.selfFunded')
                    : card.currency;
                return (
                  <div
                    key={card.id}
                    data-node-id={`card:${card.id}`}
                    data-snapshot-keep=""
                    role={snapshotMode ? undefined : 'button'}
                    tabIndex={snapshotMode ? undefined : 0}
                    className={`topo-node topo-card-node ${dim ? 'dim' : ''} ${on ? 'lit' : ''}`}
                    style={{ '--node-c': accent } as Record<string, string>}
                    onMouseEnter={snapshotMode ? undefined : () => setFocus({ kind: 'card', id: card.id })}
                    onFocus={snapshotMode ? undefined : () => setFocus({ kind: 'card', id: card.id })}
                    onClick={snapshotMode ? undefined : () => onOpenMethod(card.id)}
                    onKeyDown={
                      snapshotMode
                        ? undefined
                        : (e) => {
                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              onOpenMethod(card.id);
                            }
                          }
                    }
                  >
                    <div className="topo-node-top">
                      <MethodMark m={card} size={28} />
                      <div className="topo-node-id">
                        <b>{methodName(card)}</b>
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
                              onRebind(card, 'source');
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
                        <div className={`topo-meter ${gap > 0 ? 'warn' : ''}`}>
                          <span style={{ width: `${fillPct}%` }} />
                        </div>
                        <div className="topo-meter-meta">
                          <span>{formatTotal(r.partial.current, card.currency, { compact: true })}</span>
                          {gap > 0 ? (
                            <span className="topo-gap">{t('wallet.chain.needTopup', { amount: money(gap, card.currency) })}</span>
                          ) : r.shortfall ? (
                            <span>{cnDateAuto(r.shortfall.date, today)}</span>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 第 2 列：支付通道（多卡共用同一通道时仅出现一次，直刷走底部轻质虚线枢纽，零穿卡） */}
          {hasChannels && (
            <div className="topo-col">
              {graph.channelList.map(({ channel, standalone: isAlone, subCount, cardWeights }) => {
                const r = runways.get(channel.id);
                const fillPct = runwayFillPct(r);
                // 多底卡汇流到同一通道时使用中性高亮边框，避免边框偏心某一张卡色
                const multiCard = [...cardWeights.values()].filter((w) => w > 0).length > 1;
                const dim = !snapshotMode && !!lit && !lit.channels.has(channel.id);
                const on = !snapshotMode && !!lit && lit.channels.has(channel.id);
                const hoverCardColor = on && focus?.kind === 'card' ? methodColor.get(focus.id) : undefined;
                const accent = hoverCardColor ?? (multiCard ? 'var(--label)' : (methodColor.get(channel.id) ?? 'var(--gray-9)'));
                const chSubs = [...new Map(routes.filter((x) => x.channelId === channel.id).map((x) => [x.sub.id, x.sub])).values()];
                const monthly = sumTotals(chSubs.map((s) => monthlyTotalByBasis(state, s, today, channel.id, 'channel', false, channel.currency)));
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
                      {!snapshotMode && isAlone && onRebind && chSubs.length > 0 && (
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
                    {chSubs.length > 0 && (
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

          {/* 第 3 列：活跃订阅 */}
          <div className="topo-col topo-col-subs">
            {graph.subList.map(({ sub, routes: subRoutes }) => {
              const primary = subRoutes[0];
              const accent =
                (primary.cardId ? methodColor.get(primary.cardId) : primary.channelId ? methodColor.get(primary.channelId) : undefined) ?? 'var(--indigo-9)';
              const dim = !snapshotMode && !!lit && !lit.subs.has(sub.id);
              const on = !snapshotMode && !!lit && lit.subs.has(sub.id);
              const isDirect = !primary.channelId;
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

/** 移动端与桌面列表模式：按资金卡分组的清晰层级卡片 */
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
  standalone: Array<{ channel: PaymentMethod; subs: Subscription[] }>;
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
          {nodes.map(({ card, direct, viaChannels }) => {
            const r = runways.get(card.id);
            const gap = shortfall30d(r, today);
            const allSubs = [...direct, ...viaChannels.flatMap((x) => x.subs)];
            const uniqueSubs = [...new Map(allSubs.map((s) => [s.id, s])).values()];
            const monthly = sumTotals(uniqueSubs.map((s) => monthlyTotalByBasis(state, s, today, card.id, 'funding', false, card.currency)));
            const daysLeft = r?.runsOutOn ? diffDays(today, r.runsOutOn) : Infinity;
            const tone = r?.shortfall ? (daysLeft <= 7 ? 'red' : daysLeft <= 30 ? 'orange' : undefined) : undefined;
            const viaSubCount = viaChannels.reduce((acc, x) => acc + x.subs.length, 0);
            const isStandaloneChannel = isChannelMethod(card) && viaChannels.length === 0;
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
                      <span>{methodWithLast4(card, methodName(card))}</span>
                      {tone && <span className={`badge ${tone}`}>{t('wallet.card.low')}</span>}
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

                {(direct.length > 0 || viaChannels.length > 0) && (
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
                    {viaChannels.map(({ channel, subs }) => {
                      const chRunway = runways.get(channel.id);
                      const chHint = chRunway
                        ? chRunway.depletesOn
                          ? t('wallet.runway.depletesShort', { date: cnDateAuto(chRunway.depletesOn, today), card: methodName(card) })
                          : `${t('wallet.card.balance')} ${formatTotal(chRunway.partial.current, channel.currency, { compact: true })}`
                        : t('wallet.card.subs', { count: subs.length });
                      return (
                        <div key={channel.id} className="chain-branch">
                          <button type="button" className="chain-via" onClick={() => onOpenMethod(channel.id)}>
                            <MethodMark m={channel} size={22} />
                            <span className="chain-via-text">
                              <b>{t('wallet.sheet.viaChannel', { name: methodName(channel) })}</b>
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
          {standalone.map(({ channel, subs }) => {
            const r = runways.get(channel.id);
            const monthly = sumTotals(subs.map((s) => monthlyTotalByBasis(state, s, today, channel.id, 'channel', false, channel.currency)));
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
 * 批量换绑资金卡弹窗：
 * - 从通道（如美区 App Store A）发起：列出该通道下所有活跃订阅，统一切换底层 fundingMethodId，可选同步更新 defaultFundingId；
 * - 从资金卡（如即将过期的虚拟卡 X）发起：列出直刷与经各通道扣到此卡的全部活跃订阅，自生效日起迁到新卡，历史统计零篡改。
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
        if (route.methodId === source.id) onCh = true;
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
  }, [live, state.subscriptions, today, source.id, defaultingChannels.length]);

  // 混合账户（如同时直付又给商店兜底的微信）支持切换「替换付款来源」与「给此通道绑底卡」两种操作
  const canSwitchMode = isCh && hasFundedVia && channelEligible.length > 0;
  const [rebindMode, setRebindMode] = useState<'source' | 'channel'>(() => initialMode ?? (isCh && !hasFundedVia ? 'channel' : 'source'));
  const fromChannel = rebindMode === 'channel';
  const eligible = fromChannel ? channelEligible : sourceEligible;
  const candidates = useMemo(
    () => (fromChannel ? defaultFundingOptions(state.methods, source.id) : fundingCandidates(state.methods, source.id)),
    [state.methods, source.id, fromChannel],
  );
  const [targetId, setTargetId] = useState<string | undefined>(() => candidates.find((c) => c.id !== source.defaultFundingId)?.id ?? candidates[0]?.id);
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(eligible.map((s) => s.id)));
  const [syncDefault, setSyncDefault] = useState(fromChannel || defaultingChannels.length > 0);

  const switchMode = (next: 'source' | 'channel') => {
    if (next === rebindMode) return;
    const nextElig = next === 'channel' ? channelEligible : sourceEligible;
    const nextCands = next === 'channel' ? defaultFundingOptions(state.methods, source.id) : fundingCandidates(state.methods, source.id);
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
        return [currentPhase(vs, today), ...activePhases(vs, today)].some((v) => !!paymentRouteAt(v, today).fundingMethodId);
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
              const ch = state.methods.find((x) => x.id === route.methodId);
              const fm = state.methods.find((x) => x.id === route.fundingMethodId);
              const on = picked.has(s.id);
              const subLine =
                ch && fm ? t('detail.field.fundingVia', { channel: methodName(ch), card: methodWithLast4(fm, methodName(fm)) }) : ch ? methodName(ch) : '';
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
