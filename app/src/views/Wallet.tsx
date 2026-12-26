import { missingMethods } from '../../../shared/payment-methods.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { formatTotal, sumTotals, totalNote } from '../../../shared/fx-total.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { copyParts } from '../components/copy.tsx';
import { CARD_KINDS, CardFace, faceClass } from '../components/PayCardFace.tsx';
import { base } from '../base.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  activePhases,
  addDays,
  currentPhase,
  currentPrice,
  cycleLabel,
  diffDays,
  effectiveStatus,
  monthlyTotal,
  monthlyTotalByBasis,
  editedBalance,
  liveExpiry,
  runwayFor,
  runwaysFor,
  uid,
  type Runway,
  isStopped,
} from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { flow, cnDate, cnDateAuto, cnDateFull, money, relDays } from '../../../shared/format.ts';
import { toBaseAt } from '../../../shared/fx.ts';
import { intlLocale } from '../../../shared/i18n.ts';
import {
  BALANCE_KINDS,
  KIND_LAYER,
  METHOD_LAYERS,
  type AppState,
  type CardNetwork,
  type MethodKind,
  type MethodLayer,
  type PaymentMethod,
  type Subscription,
  type TopUp,
} from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { IconButton, Cell, Group, Toolbar } from '../components/ui.tsx';
import { ClearablePreview, LinkInput, NoteInput, NumInput, MoneyInput, Seg, Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Icon } from '../components/icons.tsx';
import { MethodMark, NetworkMark, SubIcon } from '../components/marks.tsx';
import { bankOf, brandOf, domainOf, KIND_BG, KIND_LABEL, liveSubs, methodName, NETWORKS } from '../derive.ts';
import { deleteMethod, getState, mergeEdits, reorderMethods, saveMethod, saveSubsBatch, today } from '../store.ts';
import { rerouteSubs } from '../../../shared/phases.ts';
import { run } from '../toast.ts';
import { compressLogo } from '../handoff.ts';
import { useRemoteImagePaste } from '../remote-icon.ts';
import { IconStudioSheet } from '../components/IconStudioSheet.tsx';
import type { StudioInput } from '../icon-studio.ts';
import type { IconFormatState } from '../../../shared/icon-format.ts';
import { faviconOf, isImageIcon } from '../../../shared/icon.ts';
import { methodReferences } from '../../../shared/ledger-edit.ts';
import {
  accountLayers,
  canHaveDefaultFunding,
  defaultFundingFor,
  defaultFundingOptions,
  isChannelKind,
  isChannelMethod,
  layerError,
  isCreditPool,
  isStoredBalancePool,
  isWalletContainerKind,
  layerLinks,
  layerOf,
  methodLabel,
  parentWalletOf,
  paymentRouteAt,
  rerouteChannel,
  resolveDefaultRoute,
  routeHops,
  routeLabel,
  routeStops,
  routeUsesMethod,
  stopLabel,
  sourceOptions,
  subPocketsOf,
  terminalFundingId,
} from '../../../shared/payment-chain.ts';
import { go } from '../router.ts';
import { FlowMap, type FlowItem } from './wallet/FlowMap.tsx';
import { FundCard, Shelf, StoreTile, WalletTile, type AccountStat, type TileTrace } from './wallet/Layers.tsx';
import { RerouteSheet } from './wallet/RerouteSheet.tsx';
import { RouteSheet } from '../components/RouteSheet.tsx';
import { SourcePicker } from '../components/MethodPicker.tsx';
import { BANKS } from '../../../shared/banks.ts';
import { CurrencySelect, CurrencyTag, Picker, RegionSelect } from '../components/Picker.tsx';
import { t } from '../../../shared/i18n.ts';
import { tx } from '../i18n.ts';
import { useMoneyPair } from '../components/MoneyPair.tsx';

function RunwayCard({ r, today, state, flat, detailsOnly }: { r: Runway; today: string; state: AppState; flat?: boolean; detailsOnly?: boolean }) {
  // 大字 / 小字金额跟随显示货币设置
  const pair = useMoneyPair(state);
  const m = r.method;
  const targetCard = r.depletesToMethodId ? state.methods.find((x) => x.id === r.depletesToMethodId) : undefined;
  const endDay = r.runsOutOn ?? r.depletesOn;
  const daysLeft = endDay ? diffDays(today, endDay) : Infinity;
  const pct = r.incomplete || (r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn) ? 0 : Math.min(100, (Math.min(daysLeft, 365) / 365) * 100);
  const tone = r.shortfall ? (daysLeft <= 7 ? 'out' : daysLeft <= (m.lowRunwayDays ?? 30) ? 'low' : '') : r.depletesOn ? 'deplete' : '';
  const bal = pair(r.current, m.currency, { plain: true });
  const body = (
    <div className="runway">
      <div className="rw-top">
        <MethodMark m={m} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>{methodLabel(state.methods, { ...m, last4: undefined })}</div>
          {!detailsOnly && !(r.monthlyDrain <= 0 && r.depletesOn) && (
            <div className="muted" style={{ fontSize: 'var(--fs-1)' }}>
              {t('wallet.runway.drain', { amount: formatTotal(r.partial.monthlyDrain, m.currency, { direction: -1, compact: true }) })}
            </div>
          )}
        </div>
        {!detailsOnly && (
          <div style={{ textAlign: 'right' }}>
            <div className="rw-bal">{r.partial.current.incomplete ? formatTotal(r.partial.current, m.currency) : bal.main}</div>
            {!r.partial.current.incomplete && bal.alt && (
              <div className="soft" style={{ fontSize: 'var(--fs-1)' }}>
                {bal.alt}
              </div>
            )}
          </div>
        )}
      </div>
      <div className={`rw-track ${tone}`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="rw-scale">
        <span>{t('wallet.runway.scale.today')}</span>
        <span>{t('wallet.runway.scale.m3')}</span>
        <span>{t('wallet.runway.scale.m6')}</span>
        <span>{t('wallet.runway.scale.m9')}</span>
        <span>{t('wallet.runway.scale.y1')}</span>
      </div>
      <div className="rw-note">
        {/* 缺汇率时月消耗、余额推演算不出：说明不完整，不说「够用」 */}
        {r.incomplete ? (
          totalNote(r.partial.topUp12m)
        ) : r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn ? (
          t('wallet.runway.noSubs')
        ) : r.shortfall && r.coveredCharges === 0 ? (
          <>
            {tx('wallet.runway.shortNow', {
              date: <b>{cnDateAuto(r.shortfall.date, today)}</b>,
              rel: relDays(daysLeft),
              name: r.shortfall.sub.name,
              amount: money(r.shortfall.amount, r.shortfall.currency),
              topup: <b>{money(r.topUp12m, m.currency, { compact: true })}</b>,
            })}
          </>
        ) : r.shortfall && r.topUp12m > 0 ? (
          <>
            {tx('wallet.runway.shortLater', {
              periods: <b>{t('wallet.runway.periods', { count: r.coveredCharges })}</b>,
              date: <b>{cnDateAuto(r.shortfall.date, today)}</b>,
              rel: relDays(daysLeft),
              name: r.shortfall.sub.name,
              topup: <b>{money(r.topUp12m, m.currency, { compact: true })}</b>,
            })}
          </>
        ) : r.depletesOn && r.depletesCharge && targetCard ? (
          <>
            {tx(r.depletesMode === 'whole' ? 'wallet.runway.skipsWhole' : 'wallet.runway.depletes', {
              date: <b>{cnDateAuto(r.depletesOn, today)}</b>,
              rel: relDays(daysLeft),
              name: r.depletesCharge.sub.name,
              card: <b>{methodLabel(state.methods, targetCard)}</b>,
            })}
          </>
        ) : (
          <>{tx('wallet.runway.ok', { periods: <b>{t('wallet.runway.periods', { count: r.coveredCharges })}</b> })}</>
        )}
      </div>
    </div>
  );
  return flat ? body : <div className="card">{body}</div>;
}

/** 扣款推演只列到余额第一次变成负数的那一期，之后都不够扣，没必要再列 */
function projRows(r: Runway) {
  const first = r.upcoming.findIndex((c) => c.balanceAfter < 0);
  return first < 0 ? r.upcoming.slice(0, 10) : r.upcoming.slice(0, Math.min(first + 1, 10));
}
function projFoot(r: Runway, m: PaymentMethod): string | undefined {
  // 列表截断在不足那一期之前（如余额到期后才断供）时，不能说「之后都不够扣」
  const rows = projRows(r);
  if (!r.shortfall || !(rows[rows.length - 1]?.balanceAfter < 0)) return undefined;
  return t('wallet.runway.projFoot', { amount: money(r.topUp12m, m.currency, { compact: true }) });
}

/** 正在付的各段（同时有几段在付时都算）；代付是替别人付的，不计入 */
function payingViews(s: Subscription, state: AppState, today: string): Subscription[] {
  if (s.proxy) return [];
  const v = bundleView(s, state.subscriptions);
  return [...new Map([currentPhase(v, today), ...activePhases(v, today)].map((p) => [p.start, p])).values()];
}

/** 账户连同它里面的各项余额 */
const accountIds = (methods: readonly PaymentMethod[], m: PaymentMethod) => new Set([m.id, ...subPocketsOf(methods, m.id).map((p) => p.id)]);

/** 这条路径的钱由这个账户出：最终从它（或它里面的余额）扣，或者先扣它自己的余额、不够再往下 */
const paysFrom = (route: ReturnType<typeof paymentRouteAt>, ids: ReadonlySet<string>, runways: ReadonlyMap<string, Runway>) =>
  ids.has(terminalFundingId(route) ?? '') || routeHops(route).some((id) => ids.has(id) && runways.has(id));

/** 路径经过这个账户（或它里面的余额） */
const touches = (route: ReturnType<typeof paymentRouteAt>, ids: ReadonlySet<string>) => routeHops(route).some((id) => ids.has(id));

/** 卡面右下角的小字：设了余额的说还够扣几期，没设的显示卡号尾号 */
function cardHint(m: PaymentMethod, r: Runway | undefined, day: string): string {
  if (r) {
    if (r.incomplete) return totalNote(r.partial.current.incomplete ? r.partial.current : r.partial.topUp12m);
    if (r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn) return t('wallet.card.noCharges');
    if (r.depletesOn && r.depletesToMethodId) {
      return r.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.flow.short', { date: cnDateAuto(r.depletesOn, day) });
    }
    if (!r.shortfall) return t('wallet.card.enough');
    return r.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.card.low');
  }
  if (m.last4) return `•••• ${m.last4}`;
  return BALANCE_KINDS.includes(m.kind) ? t('wallet.card.noBalance') : '';
}

interface PocketPreset {
  key: string;
  name: string;
  role: 'stored' | 'credit';
  shortfall?: 'split' | 'whole';
  migrateParentBalance?: boolean;
}

/** 钱包里常见的余额与额度，点一下就能添加 */
function walletPocketPresets(kind: MethodKind): PocketPreset[] {
  if (kind === 'wechat') {
    return [
      { key: 'cash', name: t('wallet.pocket.preset.wechatCash'), role: 'stored', shortfall: 'whole', migrateParentBalance: true },
      { key: 'lqt', name: t('wallet.pocket.preset.wechatMiniFund'), role: 'stored', shortfall: 'whole' },
      { key: 'fenfu', name: t('wallet.pocket.preset.wechatFenfu'), role: 'credit' },
    ];
  }
  if (kind === 'alipay') {
    return [
      { key: 'bal', name: t('wallet.pocket.preset.alipayBalance'), role: 'stored', shortfall: 'whole', migrateParentBalance: true },
      { key: 'yeb', name: t('wallet.pocket.preset.alipayYuebao'), role: 'stored', shortfall: 'whole' },
      { key: 'hb', name: t('wallet.pocket.preset.alipayHuabei'), role: 'credit' },
    ];
  }
  if (kind === 'paypal') {
    return [
      { key: 'bal', name: t('wallet.pocket.preset.paypalBalance'), role: 'stored', shortfall: 'split', migrateParentBalance: true },
      { key: 'credit', name: t('wallet.pocket.preset.paypalCredit'), role: 'credit' },
    ];
  }
  return [];
}

/** 新建某一层的账户时先选中哪个类型：钱包优先选还没有的那个平台 */
function firstKind(layer: MethodLayer, methods: readonly PaymentMethod[]): MethodKind {
  const kinds = (Object.keys(KIND_LABEL) as MethodKind[]).filter((k) => KIND_LAYER[k] === layer);
  return (layer === 'wallet' && kinds.find((k) => !methods.some((m) => m.kind === k))) || kinds[0];
}

export function Wallet({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const [edit, setEdit] = useState<PaymentMethod | null>(null);
  const [topup, setTopup] = useState<{ m: PaymentMethod; current: number } | null>(null);
  const [reroute, setReroute] = useState<PaymentMethod | null>(null);
  const [changing, setChanging] = useState<Subscription | null>(null);
  // 从一个账户点进它的来源或余额时叠着开，返回时回到上一个
  const [openStack, setOpenStack] = useState<string[]>([]);
  const ro = !!state.readonly;
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const runways = useMemo(() => runwaysFor(state, today), [state, today]);
  const rows = useMemo(
    () => live.flatMap((sub) => payingViews(sub, state, today).map((view) => ({ route: paymentRouteAt(view, today), item: { sub, view } as FlowItem }))),
    [live, state, today],
  );
  // 有钱经商店或钱包转手才画资金去向；都是直接刷卡时卡片和余额续航已经说清楚
  const flowing = useMemo(() => rows.some((r) => routeHops(r.route).length > 1), [rows]);
  const unassigned = useMemo(() => missingMethods(state, today), [state, today]);
  const sharedCount = state.subscriptions.filter((s) => s.share).length;
  const [shelfHover, setShelfHover] = useState<string | null>(null);
  const [flowHover, setFlowHover] = useState<string | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const onShelfHover = (id: string | null) => {
    if (hoverTimer.current != null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    if (id) setShelfHover(id);
    else hoverTimer.current = window.setTimeout(() => setShelfHover(null), 90);
  };
  useEffect(
    () => () => {
      if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current);
    },
    [],
  );
  const hovered = shelfHover ?? flowHover;

  const pushOpen = (id: string) => setOpenStack((prev) => (prev.at(-1) === id ? prev : [...prev.filter((x) => x !== id), id]));
  const popOpen = () => setOpenStack((prev) => prev.slice(0, -1));
  const add = (layer: MethodLayer = 'fund') => setEdit({ id: uid(), name: '', kind: firstKind(layer, state.methods), currency: state.settings.baseCurrency });
  const layers = useMemo(() => accountLayers(state.methods), [state.methods]);
  const accountCount = layers.reduce((n, g) => n + g.accounts.length, 0);
  const links = useMemo(
    () =>
      layerLinks(
        state.methods,
        rows.map((r) => r.route),
      ),
    [state.methods, rows],
  );
  const related = useMemo(() => {
    const out = new Set<string>();
    const walk = (id: string, next: (id: string) => string[]) => {
      for (const x of next(id)) {
        if (out.has(x)) continue;
        out.add(x);
        walk(x, next);
      }
    };
    if (hovered) {
      walk(hovered, (id) => (links.get(id) ?? []).map((l) => l.stop.method.id));
      walk(hovered, (id) => [...links].flatMap(([to, list]) => (list.some((l) => l.stop.method.id === id) ? [to] : [])));
    }
    return out;
  }, [hovered, links]);
  const traceOf = (id: string): TileTrace => ({
    active: hovered === id,
    related: related.has(id),
    dimmed: !!hovered && related.size > 0 && hovered !== id && !related.has(id),
    hoveredId: hovered,
    onHover: onShelfHover,
  });
  // 钱包和商城：流过它的钱都算，与资金去向里同一个数；全由它自己出时不写「经手」
  const statOf = (m: PaymentMethod): AccountStat => {
    const ids = accountIds(state.methods, m);
    const used = rows.filter((x) => touches(x.route, ids));
    return {
      monthly: sumTotals(used.map((x) => monthlyTotal(state, x.item.view, today, undefined, false, m.currency))),
      count: new Set(used.map((x) => x.item.sub.id)).size,
      pays: used.every((x) => ids.has(terminalFundingId(x.route) ?? '')),
    };
  };
  const hintOf = (m: PaymentMethod) => {
    const r = runways.get(m.id);
    return r && (r.shortfall || r.depletesOn || r.incomplete) ? cardHint(m, r, today) : undefined;
  };
  // 层内换了顺序，别的层和钱包里的余额留在原来的位置
  const reorder = (ids: string[]) => {
    const moved = [...ids];
    run(() => reorderMethods(state.methods.map((m) => (ids.includes(m.id) ? moved.shift()! : m.id))), t('wallet.orderSaved'));
  };
  const bare = layers.length === 1 && layers[0].layer === 'fund';

  const fundFace = (m: PaymentMethod) => {
    const ids = accountIds(state.methods, m);
    const r = runways.get(m.id);
    // 只数钱从这里出的，与旁边的每月金额对得上；借道微信支付、刷别的卡的不算
    const count = new Set(rows.filter((x) => paysFrom(x.route, ids, runways)).map((x) => x.item.sub.id)).size;
    // 卡面角上写着卡的币种，没设余额的卡每月支出也按卡的币种写，与设了余额的卡一致
    const monthly = sumTotals(live.filter((s) => !s.proxy).map((s) => monthlyTotalByBasis(state, s, today, m.id, 'funding', false, m.currency)));
    const balance = r?.partial.current;
    const drain = r && r.monthlyDrain > 0 ? r.partial.monthlyDrain : undefined;
    const subs = t('wallet.card.subs', { count });
    return (
      <CardFace
        m={m}
        // 设了余额的账户主数字是余额，右下是每月扣多少、还能扣几期；没有余额的卡主数字是每月支出
        label={balance ? t('wallet.card.balance') : t('wallet.card.monthlySpend')}
        value={balance ? <FxAmount plain total={balance} ccy={m.currency} /> : <FxAmount total={monthly} direction={-1} ccy={m.currency} />}
        right={drain ? t('wallet.runway.drain', { amount: formatTotal(drain, m.currency, { direction: -1, compact: true }) }) : subs}
        rightSub={!balance && monthly.incomplete ? totalNote(monthly) : drain ? subs : cardHint(m, r, today)}
      />
    );
  };

  return (
    <>
      <Toolbar
        title={t('wallet.title')}
        sub={accountCount > 0 ? t('wallet.sub', { count: accountCount }) : undefined}
        onAdd={ro ? undefined : () => add()}
        addLabel={t('wallet.add')}
      >
        {!ro && (
          <button className="btn primary d-only" onClick={() => add()}>
            <Icon name="plus" /> {t('wallet.add')}
          </button>
        )}
      </Toolbar>
      <div className="page fade-in stack">
        {state.methods.length === 0 ? (
          <EmptyState kind="wallet" size="hero" title={t('wallet.sub', { count: 0 })} />
        ) : (
          layers.map(({ layer, accounts }) => (
            <Shelf
              key={layer}
              layer={layer}
              bare={bare}
              ids={accounts.map((m) => m.id)}
              onAdd={ro ? undefined : () => add(layer)}
              onReorder={ro ? undefined : reorder}
            >
              {accounts.map((m) => {
                if (layer === 'fund')
                  return (
                    <FundCard key={m.id} m={m} trace={traceOf(m.id)} onOpen={() => pushOpen(m.id)}>
                      {fundFace(m)}
                    </FundCard>
                  );
                const Tile = layer === 'wallet' ? WalletTile : StoreTile;
                return (
                  <Tile
                    key={m.id}
                    m={m}
                    methods={state.methods}
                    links={links.get(m.id) ?? []}
                    stat={statOf(m)}
                    runways={runways}
                    hintOf={hintOf}
                    trace={traceOf(m.id)}
                    onOpen={pushOpen}
                    onBind={ro ? undefined : () => setEdit(m)}
                  />
                );
              })}
              {/* 手机端工具栏不放新建：分层时每层标题右边有加号，只有一层时最后一张卡的位置留一个虚线占位 */}
              {bare && !ro && (
                <button type="button" className="wallet-add" onClick={() => add()}>
                  <Icon name="plus" />
                  {t('wallet.add')}
                </button>
              )}
            </Shelf>
          ))
        )}

        {flowing && (
          <FlowMap
            rows={rows}
            state={state}
            today={today}
            runways={runways}
            linkedAccount={shelfHover}
            onAccountHover={setFlowHover}
            onOpenMethod={pushOpen}
            onOpenSub={onOpen}
            onChange={ro ? undefined : setChanging}
            onTopup={ro ? undefined : (m, current) => setTopup({ m, current })}
          />
        )}

        {/* 只列有关联计费订阅的余额；空着的账户（比如还没用上的美国区）不占位置 */}
        {!flowing &&
          state.methods.some((m) => {
            const r = runways.get(m.id);
            const drain = r?.monthlyDrain ?? 0;
            return drain > 0 || !Number.isFinite(drain) || !!r?.depletesOn;
          }) && (
            <Group title={t('wallet.runwayGroup')}>
              {state.methods
                .map((m) => runways.get(m.id))
                .filter((r): r is NonNullable<typeof r> => r != null && (r.monthlyDrain > 0 || !Number.isFinite(r.monthlyDrain) || !!r.depletesOn))
                .map((r) => (
                  <div key={r.method.id} className="cell" style={{ display: 'block', padding: '14px 16px' }}>
                    <RunwayCard r={r} today={today} state={state} flat detailsOnly />
                  </div>
                ))}
            </Group>
          )}

        {/* 没有合租时不占位置，入口仍在侧栏 */}
        {sharedCount > 0 && (
          <Group>
            <Cell
              label={
                <span className="row">
                  <Icon name="car" />
                  {t('wallet.family')}
                </span>
              }
              onClick={() => go('family')}
            >
              {t('wallet.familyCount', { count: sharedCount })}
            </Cell>
          </Group>
        )}

        {unassigned.length > 0 && (
          <Group title={t('wallet.unassigned', { count: unassigned.length })}>
            {unassigned.map(({ sub: s, phases }) => (
              <Cell
                key={s.id}
                label={
                  <span className="row">
                    <SubIcon sub={s} size={28} />
                    {s.name}
                  </span>
                }
                sub={s.account}
                onClick={() => onOpen(s)}
              >
                <span className="assign-charges">
                  {phases.map((p) => (
                    <span key={p.start}>
                      {cnDateAuto(p.date, today)} <strong>{money(p.amount, p.currency)}</strong>
                    </span>
                  ))}
                </span>
              </Cell>
            ))}
          </Group>
        )}
      </div>

      {openStack
        .map((id) => state.methods.find((m) => m.id === id))
        .filter((m): m is PaymentMethod => !!m)
        .map((m) => (
          <MethodSheet
            key={m.id}
            m={m}
            state={state}
            today={today}
            runway={runways.get(m.id)}
            runways={runways}
            boundBy={[...links].flatMap(([id, list]) =>
              list.some(({ stop }) => stop.method.id === m.id || stop.pocket?.id === m.id) ? (state.methods.find((x) => x.id === id) ?? []) : [],
            )}
            onClose={popOpen}
            onEdit={() => setEdit(m)}
            onAddPocket={(preset) => setEdit(preset)}
            onTopup={(current) => setTopup({ m, current })}
            onReroute={() => setReroute(m)}
            onOpenMethod={pushOpen}
            onOpen={(s) => {
              setOpenStack([]);
              onOpen(s);
            }}
          />
        ))}
      {edit && <MethodEditor m={edit} state={state} onClose={() => setEdit(null)} />}
      {topup && <TopupSheet m={topup.m} current={topup.current} today={today} onClose={() => setTopup(null)} />}
      {reroute && <RerouteSheet source={reroute} state={state} today={today} onClose={() => setReroute(null)} />}
      {changing && <RouteSheet sub={changing} state={state} today={today} onClose={() => setChanging(null)} />}
    </>
  );
}

/** 渠道平时从哪里扣款；没设默认来源时为空 */
function sourceLabel(methods: PaymentMethod[], m: PaymentMethod): string | undefined {
  const { viaMethodId, fundingMethodId } = resolveDefaultRoute(methods, m.id);
  const own = subPocketsOf(methods, m.id).find((p) => p.id === fundingMethodId);
  if (own) return own.name;
  return fundingMethodId ? routeLabel(methods, { methodId: viaMethodId ?? fundingMethodId, fundingMethodId }) : undefined;
}

function MethodSheet({
  m,
  state,
  today,
  runway,
  runways,
  boundBy,
  onClose,
  onEdit,
  onAddPocket,
  onTopup,
  onReroute,
  onOpenMethod,
  onOpen,
}: {
  m: PaymentMethod;
  state: AppState;
  today: string;
  runway?: Runway;
  runways: Map<string, Runway>;
  /** 后一层里绑着它的钱包和商城 */
  boundBy: PaymentMethod[];
  onClose: () => void;
  onEdit: () => void;
  onAddPocket: (preset: PaymentMethod) => void;
  onTopup: (current: number) => void;
  onReroute: () => void;
  onOpenMethod: (id: string) => void;
  onOpen: (s: Subscription) => void;
}) {
  const r = runway ?? runwayFor(m, state, today);
  const parent = parentWalletOf(state.methods, m);
  const pockets = subPocketsOf(state.methods, m.id);
  const ids = accountIds(state.methods, m);
  const canBalance = isStoredBalancePool(m) && pockets.length === 0;
  // 关联订阅：还在用的（含买断）在前，已退订、被停用的排到后面；同组内保持原有顺序
  const stopped = (s: Subscription) => isStopped(effectiveStatus(bundleView(s, state.subscriptions), today));
  const routeOf = (s: Subscription) => paymentRouteAt(currentPhase(bundleView(s, state.subscriptions), today), today);
  const subs = state.subscriptions.filter((s) => touches(routeOf(s), ids)).sort((a, b) => Number(stopped(a)) - Number(stopped(b)));
  const liveCount = liveSubs(state, today).filter((s) => payingViews(s, state, today).some((v) => touches(paymentRouteAt(v, today), ids))).length;
  const from = canHaveDefaultFunding(m) ? sourceLabel(state.methods, m) : undefined;
  const fallback = parent && m.defaultFundingId ? state.methods.find((x) => x.id === m.defaultFundingId) : undefined;
  const showPocketsGroup = !parent && (pockets.length > 0 || isWalletContainerKind(m.kind));
  const missingPresets = showPocketsGroup
    ? walletPocketPresets(m.kind).filter((p) => !pockets.some((ex) => ex.name.toLowerCase() === p.name.toLowerCase()))
    : [];
  const ro = !!state.readonly;
  const live = liveSubs(state, today).filter((s) => !s.proxy);
  const pays = (s: Subscription) => paysFrom(routeOf(s), ids, runways);
  const linked = (s: Subscription) => {
    const vs = bundleView(s, state.subscriptions);
    const cur = currentPhase(vs, today);
    const stops = routeStops(state.methods, routeOf(s)).map(stopLabel);
    const own = stops.join(' › ') === methodLabel(state.methods, m);
    return (
      <Cell
        key={s.id}
        label={
          <span className="row" style={{ opacity: stopped(s) ? 0.45 : 1 }}>
            <SubIcon sub={s} size={28} />
            {/* 直接用它付的不用再说；还经过别处的写出整条路径，换行只在两站之间 */}
            <span className="proj-name wide">
              {s.name}
              {!own && (
                <small className="route-stops">
                  {stops.map((name, i) => (
                    <span key={name}>
                      {i > 0 && '› '}
                      {name.replace('•••• ', '••••\u00a0')}
                    </span>
                  ))}
                </small>
              )}
            </span>
          </span>
        }
        onClick={() => onOpen(s)}
      >
        {money(currentPrice(vs, today), cur.currency)} <span className="copy-gap" aria-hidden="true" /> {cycleLabel(cur.cycle)}
      </Cell>
    );
  };
  const startPresetPocket = (preset?: PocketPreset) => {
    const migrateBal = preset?.migrateParentBalance && m.balance != null ? m.balance : undefined;
    onAddPocket({
      id: uid(),
      name: preset?.name ?? '',
      kind: m.kind,
      currency: m.currency,
      parentId: m.id,
      poolRole: preset?.role ?? 'stored',
      ...(preset?.shortfall ? { balanceShortfallMode: preset.shortfall } : {}),
      ...(migrateBal != null ? { balance: migrateBal, balanceAsOf: m.balanceAsOf ?? today } : {}),
    });
  };
  return (
    <Sheet
      narrow
      title={methodLabel(state.methods, { ...m, last4: undefined })}
      onClose={onClose}
      actions={
        !ro && (
          <>
            {liveCount > 0 && state.methods.length > 1 && (
              <IconButton onClick={onReroute} title={t('wallet.rebind.title')} aria-label={t('wallet.rebind.title')}>
                <Icon name="swap" />
              </IconButton>
            )}
            <IconButton onClick={onEdit} title={t('wallet.sheet.edit')} aria-label={t('wallet.sheet.edit')}>
              <Icon name="edit" />
            </IconButton>
            {m.url && !BALANCE_KINDS.includes(m.kind) && (
              <a className="icon-btn" href={m.url} target="_blank" rel="noreferrer" title={t('wallet.sheet.site')} aria-label={t('wallet.sheet.site')}>
                <Icon name="link" />
              </a>
            )}
            {(r || canBalance) && (
              <IconButton
                className="accent"
                onClick={() => onTopup(r?.current ?? 0)}
                title={r ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
                aria-label={r ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
              >
                <Icon name="plus" />
              </IconButton>
            )}
          </>
        )
      }
    >
      <div className="stack" style={{ gap: 18 }}>
        {r && (
          <div className="card">
            <RunwayCard r={r} today={today} state={state} flat />
          </div>
        )}
        {r && liveExpiry(m, today) && (
          <Group>
            <Cell label={t('wallet.editor.expires')}>{cnDateAuto(m.balanceExpires!, today)}</Cell>
            {r.expiring && <Cell label={t('wallet.sheet.forfeit')}>{money(r.expiring.amount, m.currency, { compact: true })}</Cell>}
          </Group>
        )}
        {(parent || from) && (
          <Group>
            {parent && (
              <Cell label={t('wallet.pocket.parent')} onClick={() => onOpenMethod(parent.id)}>
                <span className="row">
                  <MethodMark m={parent} size={20} flag={false} />
                  {parent.name}
                </span>
              </Cell>
            )}
            {fallback ? (
              <Cell label={t('wallet.pocket.fallback')} onClick={() => onOpenMethod(fallback.id)}>
                {methodLabel(state.methods, fallback)}
              </Cell>
            ) : (
              from && (
                <Cell label={t('editor.field.source')} onClick={() => onOpenMethod(m.defaultFundingId!)}>
                  {from}
                </Cell>
              )
            )}
          </Group>
        )}
        {showPocketsGroup && (pockets.length > 0 || !ro) && (
          <Group title={t('wallet.pocket.group')} foot={pockets.length === 0 ? t('wallet.pocket.emptyHint') : undefined}>
            {pockets.map((p) => {
              const pr = runways.get(p.id);
              const next = p.defaultFundingId ? state.methods.find((x) => x.id === p.defaultFundingId) : undefined;
              return (
                <Cell
                  key={p.id}
                  label={p.name}
                  sub={
                    next
                      ? t('wallet.pocket.fallbackHint', { card: methodLabel(state.methods, next).replace('•••• ', '••••\u00a0') })
                      : isCreditPool(p)
                        ? t('wallet.pocket.roleCredit')
                        : undefined
                  }
                  onClick={() => onOpenMethod(p.id)}
                >
                  {pr ? (
                    <b>{formatTotal(pr.partial.current, p.currency, { compact: true })}</b>
                  ) : (
                    <FxAmount
                      total={sumTotals(live.map((s) => monthlyTotalByBasis(state, s, today, p.id, 'funding', false, p.currency)))}
                      direction={-1}
                      ccy={p.currency}
                    />
                  )}
                </Cell>
              );
            })}
            {!ro && (
              <div className="cell">
                <div className="pocket-presets">
                  {missingPresets.map((preset) => (
                    <button key={preset.key} type="button" className="chip-btn" onClick={() => startPresetPocket(preset)}>
                      + {preset.name}
                    </button>
                  ))}
                  <button type="button" className="chip-btn" onClick={() => startPresetPocket()}>
                    + {t('wallet.pocket.addCustom')}
                  </button>
                </div>
              </div>
            )}
          </Group>
        )}
        {boundBy.length > 0 && (
          <Group title={t('wallet.layer.boundBy')}>
            {boundBy.map((x) => (
              <Cell
                key={x.id}
                label={
                  <span className="row">
                    <MethodMark m={x} size={28} />
                    <span className="proj-name wide">{x.name}</span>
                  </span>
                }
                onClick={() => onOpenMethod(x.id)}
              >
                {t(`wallet.layer.${layerOf(x)}`)}
              </Cell>
            ))}
          </Group>
        )}
        {r && r.upcoming.length > 0 && (
          <Group title={t('wallet.sheet.projection')} foot={projFoot(r, m)}>
            {projRows(r).map((c, i) => {
              const viaNames = (c.viaChain?.length ? c.viaChain : c.fromChannelId ? [c.fromChannelId] : [])
                .map((id) => state.methods.find((x) => x.id === id))
                .filter((x): x is PaymentMethod => !!x)
                .map((x) => methodName(x));
              const viaLabel = viaNames.join(' › ');
              const spillTarget = c.spilledTo ? state.methods.find((x) => x.id === c.spilledTo!.methodId) : undefined;
              const subNote =
                c.channelCovered && viaLabel
                  ? `${t('wallet.runway.viaTag', { name: viaLabel })} (${t('wallet.runway.splitNote', { covered: money(c.channelCovered.amount, c.channelCovered.currency, { compact: true }) })})`
                  : viaLabel
                    ? t('wallet.runway.viaTag', { name: viaLabel })
                    : c.spilledTo && spillTarget
                      ? t('wallet.runway.spillToNote', {
                          amount: money(c.spilledTo.amount, m.currency, { compact: true }),
                          card: methodLabel(state.methods, spillTarget),
                        })
                      : undefined;
              return (
                <Cell
                  key={c.sub.id + c.date + i}
                  label={
                    <span className="row">
                      <SubIcon sub={c.sub} size={28} />
                      <span className={`proj-name ${subNote ? 'wide' : ''}`}>
                        {c.sub.name}
                        <small>{cnDate(c.date)}</small>
                        {subNote && <small>{subNote}</small>}
                      </span>
                    </span>
                  }
                  onClick={() => onOpen(state.subscriptions.find((x) => x.id === c.sub.id) ?? c.sub)}
                >
                  <span className={c.amountInMethod < 0 ? 'green' : undefined}>{formatTotal(c.partial, m.currency, { direction: -1, compact: true })}</span>
                  {/* 两个金额并排时写明右边是扣后余额，手机上也分得清 */}
                  <b style={{ color: c.balanceAfter < 0 ? 'var(--red)' : 'var(--label)', fontWeight: 600, minWidth: 80 }}>
                    <small className="soft" style={{ fontSize: 'var(--fs-1)', fontWeight: 400 }}>
                      {t('wallet.card.balance')}
                    </small>{' '}
                    {formatTotal(c.balancePartial, m.currency, { compact: true })}
                  </b>
                </Cell>
              );
            })}
          </Group>
        )}
        {/* 钱从这里出的和只是借道的分开列：第一组的数与卡面、每月约扣同一口径。已停的淡显排在后面 */}
        {(subs.some(pays) || !subs.length) && (
          <Group title={t('wallet.sheet.linked', { count: subs.filter((s) => pays(s) && !stopped(s)).length })}>
            {!subs.length && <div className="cell muted">{t('wallet.sheet.none')}</div>}
            {subs.filter(pays).map(linked)}
          </Group>
        )}
        {!subs.every(pays) && (
          <Group title={t('wallet.sheet.passing', { count: subs.filter((s) => !pays(s) && !stopped(s)).length })}>
            {subs.filter((s) => !pays(s)).map(linked)}
          </Group>
        )}
        {m.notes && (
          <Group title={t('wallet.sheet.notes')}>
            <div className="cell" style={{ fontSize: 'var(--fs-2)' }}>
              {m.notes}
            </div>
          </Group>
        )}
      </div>
    </Sheet>
  );
}

/**
 * 充值 / 校准余额。充值时可以顺便记下实际花了多少（比如买土耳其区礼品卡花的人民币），
 * 下面列出历次充值和实际汇率，对比市价看溢价多少。
 */
/** 校准前说清楚：校准后已扣了多少，近几天还有哪笔要从这个余额扣 */
function calibrationNote(after: Runway | undefined, m: PaymentMethod, today: string, included: Runway['dueToday'] = []) {
  if (!after) return undefined;
  const notes: string[] = [];
  // 已过期作废的钱不算「已扣」，单独写出来，校准值 = 已扣 + 作废 + 现在
  const gone = after.expiring && after.expiring.date < today ? after.expiring : undefined;
  const spent = (after.method.balance ?? 0) - after.current - (gone?.amount ?? 0);
  if (gone)
    notes.push(
      t('wallet.editor.spentForfeit', {
        spent: money(Math.max(0, spent), m.currency),
        date: cnDateAuto(gone.date, today),
        forfeit: money(gone.amount, m.currency),
        current: money(after.current, m.currency),
      }),
    );
  else if (spent > 0.005) notes.push(t('wallet.editor.spentSince', { spent: money(spent, m.currency), current: money(after.current, m.currency) }));
  const includedTotal = included.reduce((a, c) => a + c.amountInMethod, 0);
  if (included.length && Number.isFinite(includedTotal))
    notes.push(
      t('wallet.editor.todayIncluded', {
        name: new Intl.ListFormat(intlLocale()).format(included.map((c) => c.sub.name)),
        amount: money(includedTotal, m.currency),
      }),
    );
  const next = after.forecast.find((c) => !c.kind && c.amountInMethod > 0);
  if (next && Number.isFinite(next.balanceAfter) && diffDays(today, next.date) <= 7)
    notes.push(
      t('wallet.editor.nextCharge', {
        date: cnDateAuto(next.date, today),
        name: next.sub.name,
        amount: money(next.amountInMethod, m.currency),
        after: money(next.balanceAfter, m.currency),
      }),
    );
  return notes.length ? notes.join(' ') : undefined;
}

/** 今天到期的那笔；和卡上原来的校准日无关，第一次填余额时也要提示 */
const dueTodayOf = (m: PaymentMethod, balance: number, state: AppState, today: string) =>
  runwayFor({ ...m, balance, balanceAsOf: addDays(today, -1) }, state, today)?.dueToday;

function TopupSheet({ m, current, today, onClose }: { m: PaymentMethod; current: number; today: string; onClose: () => void }) {
  const state = getState();
  const [mode, setMode] = useState<'add' | 'set'>(m.balance == null || !Number.isFinite(current) ? 'set' : 'add');
  const [val, setVal] = useState('');
  const [date, setDate] = useState(today);
  const [cost, setCost] = useState('');
  const [costCcy, setCostCcy] = useState(state.settings.baseCurrency);
  const [note, setNote] = useState('');
  const [expires, setExpires] = useState(liveExpiry(m, today));
  const n = Number(val);
  const next = mode === 'add' ? current + (n || 0) : n || 0;
  const tops = (m.topUps ?? []).slice().sort((a, b) => b.date.localeCompare(a.date));
  const saved = Math.round(next * 100) / 100;
  // 汇率缺失时 next 是 NaN，不能预览也不能保存（存下去就成了空余额）
  const balanceNote =
    val && Number.isFinite(saved)
      ? calibrationNote(
          runwayFor({ ...m, balance: saved, balanceAsOf: today, balanceExpires: expires }, state, today),
          m,
          today,
          mode === 'set' ? dueTodayOf(m, saved, state, today) : undefined,
        )
      : undefined;
  // 实际成本折算：每 1 单位账户币种花了多少（成本币种），对比当天市价
  const rateOf = (tp: TopUp) => (tp.cost != null && tp.amount ? tp.cost / tp.amount : undefined);
  const market = (tp: TopUp) => toBaseAt(state, 1, m.currency, tp.date, tp.costCurrency ?? state.settings.baseCurrency);
  const save = () =>
    run(
      async () => {
        const top: TopUp | undefined =
          mode === 'add' && n > 0
            ? { date, amount: n, cost: cost === '' ? undefined : Number(cost), costCurrency: cost === '' ? undefined : costCcy, note: note.trim() || undefined }
            : undefined;
        await saveMethod({ ...m, balance: saved, balanceAsOf: today, balanceExpires: expires, topUps: top ? [...(m.topUps ?? []), top] : m.topUps });
        onClose();
      },
      mode === 'add' ? t('wallet.topup.toastAdd') : t('wallet.topup.toastSet'),
    );
  const removeTop = (tp: TopUp) => run(() => saveMethod({ ...m, topUps: (m.topUps ?? []).filter((x) => x !== tp) }), t('wallet.topup.removed'));
  return (
    <Sheet
      narrow
      title={m.name}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('wallet.topup.cancel')}
          </button>
          <button className="btn primary" disabled={!val || !Number.isFinite(n) || !Number.isFinite(next)} onClick={save}>
            {t('wallet.topup.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Seg
          value={mode}
          onChange={setMode}
          options={[
            ['add', t('wallet.topup.modeAdd')],
            ['set', t('wallet.topup.modeSet')],
          ]}
        />
        <Group foot={balanceNote}>
          <Cell label={mode === 'add' ? t('wallet.topup.amount') : t('wallet.topup.actual')}>
            <span className="contact-field">
              <MoneyInput
                ccy={m.currency}
                className="num"
                autoFocus
                value={val}
                onChange={(e) => setVal((e.target as HTMLInputElement).value)}
                placeholder="0.00"
              />
              <CurrencyTag code={m.currency} />
            </span>
          </Cell>
          <Cell label={t('wallet.topup.estimate')}>{money(current, m.currency)}</Cell>
          <Cell label={t('wallet.topup.after')}>
            <b style={{ color: 'var(--label)' }}>{money(next, m.currency)}</b>
          </Cell>
          <Cell label={t('wallet.editor.expires')}>
            <DatePicker value={expires} onChange={setExpires} clearable />
          </Cell>
        </Group>
        {mode === 'add' && (
          <Group title={t('wallet.topup.optional')}>
            <Cell label={t('wallet.topup.date')}>
              <DatePicker value={date} onChange={(v) => setDate(v ?? today)} />
            </Cell>
            <Cell label={t('wallet.topup.cost')}>
              <span className="contact-field">
                <MoneyInput
                  ccy={costCcy}
                  className="num"
                  value={cost}
                  placeholder={t('wallet.topup.costPh')}
                  onChange={(e) => setCost((e.target as HTMLInputElement).value)}
                />
                <CurrencySelect value={costCcy} onChange={setCostCcy} ariaLabel={t('wallet.topup.costCcy')} />
              </span>
            </Cell>
            <Cell label={t('wallet.topup.note')}>
              <NoteInput value={note} placeholder={t('wallet.topup.notePh')} onValue={setNote} />
            </Cell>
          </Group>
        )}
        {tops.length > 0 && (
          <Group title={t('wallet.topup.history', { count: tops.length })}>
            {tops.map((tp, i) => {
              const r = rateOf(tp);
              const mk = market(tp);
              const premium = r && mk ? r / mk - 1 : undefined;
              return (
                <div key={i} className="cell topup-row">
                  <span className="cell-l">
                    <span className="green">{flow(tp.amount, m.currency)}</span>
                    <small>
                      {cnDateFull(tp.date)}
                      {copyParts(
                        tp.cost != null ? `\n${t('wallet.topup.spent', { amount: flow(-tp.cost, tp.costCurrency ?? state.settings.baseCurrency) })}` : '',
                      )}
                      {copyParts(tp.note ? `\n${tp.note}` : '')}
                    </small>
                  </span>
                  <span className="cell-r">
                    {r != null && (
                      <span className="topup-rate">
                        1 {m.currency} = {r.toFixed(r < 0.1 ? 4 : 3)} {tp.costCurrency}
                        {premium != null && Math.abs(premium) >= 0.005 && (
                          <em className={premium > 0 ? 'up' : 'down'}>
                            {premium > 0
                              ? t('wallet.topup.premium', { pct: Math.round(premium * 100) })
                              : t('wallet.topup.below', { pct: Math.round(-premium * 100) })}
                          </em>
                        )}
                      </span>
                    )}
                    <IconButton aria-label={t('wallet.topup.removeAria')} onClick={() => removeTop(tp)}>
                      <Icon name="x" />
                    </IconButton>
                  </span>
                </div>
              );
            })}
          </Group>
        )}
      </div>
    </Sheet>
  );
}

/** 删除一张仍被引用的卡：引用迁到另一张卡，或清空（与 MCP 删卡同一套处理，见 deleteMethodData） */
function MethodDeleteSheet({ m, state, onClose, onDeleted }: { m: PaymentMethod; state: AppState; onClose: () => void; onDeleted: () => void }) {
  const others = state.methods.filter((x) => x.id !== m.id);
  const refs = methodReferences(state, m.id);
  // 与卡片「关联订阅」同一口径：当前方案用它的；只在历史阶段或单笔扣款里用过的另算
  const all = new Set(refs.flatMap((r) => ('subscription' in r ? [r.subscription] : [])));
  const subs = state.subscriptions.filter((s) => s.methodId === m.id && all.has(s.id)).length;
  const fundingSubs = state.subscriptions.filter((s) => s.fundingMethodId === m.id && s.methodId !== m.id && all.has(s.id)).length;
  const past = Math.max(0, all.size - subs - fundingSubs);
  const defaultChannels = refs.filter((r) => r.kind === 'default_funding').length;
  const isDefault = refs.some((r) => r.kind === 'default_method');
  // 空字符串表示清空引用
  const [target, setTarget] = useState(others[0]?.id ?? '');
  const usage = [
    subs ? t('wallet.delete.usedBy', { count: subs }) : '',
    fundingSubs ? t('wallet.delete.usedAsFunding', { count: fundingSubs }) : '',
    past ? t('wallet.delete.usedInHistory', { count: past }) : '',
    defaultChannels ? t('wallet.delete.usedAsDefaultFunding', { count: defaultChannels }) : '',
    isDefault ? t('wallet.delete.isDefault') : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <Sheet
      narrow
      title={t('wallet.delete.title', { name: m.name })}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <ConfirmButton
            hint={usage}
            onConfirm={() =>
              run(async () => {
                await deleteMethod(m.id, target || null);
                onDeleted();
              }, t('wallet.editor.deleted'))
            }
          >
            {t('wallet.editor.delete')}
          </ConfirmButton>
        </>
      }
    >
      <div className="stack">
        <p className="ask-msg" style={{ whiteSpace: 'pre-line' }}>
          {usage}
        </p>
        <Group foot={target ? undefined : t('wallet.delete.clearHint')}>
          <Cell label={t('wallet.delete.moveTo')}>
            <Picker
              value={target}
              onChange={setTarget}
              ariaLabel={t('wallet.delete.moveTo')}
              options={[
                ...others.map((x) => ({
                  value: x.id,
                  label: methodLabel(state.methods, { ...x, last4: undefined }),
                  hint: x.last4 ? `•••• ${x.last4}` : x.currency,
                  icon: <MethodMark m={x} size={20} flag={false} />,
                })),
                { value: '', label: t('wallet.delete.clear') },
              ]}
            />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

function MethodEditor({ m, state, onClose }: { m: PaymentMethod; state: AppState; onClose: () => void }) {
  // 已失效的到期日不带进表单：改早校准日时不会让它重新生效
  const [f, setF] = useState<PaymentMethod>(() => (m.balanceExpires && !liveExpiry(m, today()) ? { ...m, balanceExpires: undefined } : m));
  const [deleting, setDeleting] = useState(false);
  const [pickedAsOf, setPickedAsOf] = useState<string>();
  // 打开时决定：编辑期间这张卡在别处被删，保存时报错而不是当新卡建回来
  const [isNew] = useState(() => !state.methods.some((x) => x.id === m.id));
  const [logoBusy, setLogoBusy] = useState(false);
  const [syncLinked, setSyncLinked] = useState(false);
  const up = (p: Partial<PaymentMethod>) => setF((prev) => ({ ...prev, ...p }));
  const isPocket = !!f.parentId;
  const parentWallet = parentWalletOf(state.methods, f);
  const childPockets = subPocketsOf(state.methods, f.id);
  const creditPool = isCreditPool(f);
  const layer = KIND_LAYER[f.kind] ?? 'fund';
  const pickKind = (k: MethodKind) => {
    // 换到别的层后，原来的来源可能已不在它前面
    const source = state.methods.find((x) => x.id === f.defaultFundingId);
    const unbind = !f.parentId && (!isChannelKind(k) || (!!source && layerError(source, { kind: k })));
    up({
      kind: k,
      ...(f.parentId ? { poolRole: k === 'credit' ? ('credit' as const) : ('stored' as const) } : {}),
      ...(unbind ? { defaultFundingId: undefined, balanceShortfallMode: undefined } : {}),
    });
  };
  const balanceKind = isStoredBalancePool(f) && childPockets.length === 0;
  // 编辑中的这一份替换掉已存的，来源选项按它现在的类型列
  const drafts = state.methods.some((x) => x.id === f.id) ? state.methods.map((x) => (x.id === f.id ? f : x)) : [...state.methods, f];
  const day = today();
  const channelLinkedLive = useMemo(
    () =>
      isNew || !isChannelMethod(m)
        ? []
        : liveSubs(state, day).filter((s) => payingViews(s, state, day).some((v) => routeUsesMethod(paymentRouteAt(v, day), m.id))),
    [isNew, state, day, m],
  );
  const sourceChanged = !isNew && isChannelMethod(f) && f.defaultFundingId !== m.defaultFundingId;
  const parentCandidates = useMemo(() => state.methods.filter((x) => x.id !== f.id && !x.parentId && isWalletContainerKind(x.kind)), [state.methods, f.id]);
  const syncCellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sourceChanged && channelLinkedLive.length > 0) {
      syncCellRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [sourceChanged, channelLinkedLive.length]);
  const recalibrated = f.balanceAsOf === day && (f.balance !== m.balance || m.balanceAsOf !== day);
  const balanceFoot =
    balanceKind && f.balance != null
      ? calibrationNote(runwayFor(f, state, day), f, day, recalibrated ? dueTodayOf(f, f.balance, state, day) : undefined)
      : undefined;
  const val = (e: { target: EventTarget | null }) => (e.target as HTMLInputElement).value;
  return (
    <Sheet
      narrow
      title={
        isNew ? (parentWallet ? t('wallet.pocket.titleNew', { parent: methodName(parentWallet) }) : t('wallet.editor.titleNew')) : t('wallet.editor.titleEdit')
      }
      onClose={onClose}
      foot={
        <>
          {!isNew &&
            (methodReferences(state, m.id).length ? (
              <button className="btn confirm-btn" onClick={() => setDeleting(true)}>
                {t('wallet.editor.delete')}
              </button>
            ) : (
              <ConfirmButton
                onConfirm={() => {
                  // 编辑期间新增了引用时，仍须先选择迁移目标。
                  if (methodReferences(getState(), m.id).length) return setDeleting(true);
                  return run(async () => {
                    await deleteMethod(m.id);
                    onClose();
                  }, t('wallet.editor.deleted'));
                }}
              >
                {t('wallet.editor.delete')}
              </ConfirmButton>
            ))}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={!f.name.trim() || logoBusy}
            onClick={() =>
              run(async () => {
                const edited: PaymentMethod = {
                  ...f,
                  name: f.name.trim(),
                  ...(!canHaveDefaultFunding(f) ? { defaultFundingId: undefined, balanceShortfallMode: undefined } : {}),
                  ...(isCreditPool(f) ? { balance: undefined, balanceAsOf: undefined, balanceExpires: undefined } : {}),
                };
                const latest = getState();
                const merged = isNew
                  ? edited
                  : mergeEdits(
                      m,
                      edited,
                      latest.methods.find((x) => x.id === m.id),
                    );
                // 新建子池且把母钱包原有余额迁进子池时，同步清空母钱包自身余额，防止余额双计
                const migrateParent =
                  isNew &&
                  merged.parentId &&
                  merged.balance != null &&
                  m.balance != null &&
                  (() => {
                    const p = latest.methods.find((x) => x.id === merged.parentId);
                    return p && p.balance === m.balance ? { ...p, balance: undefined, balanceAsOf: undefined, balanceExpires: undefined } : undefined;
                  })();
                if (sourceChanged && syncLinked && channelLinkedLive.length > 0) {
                  const methods = latest.methods.map((x) => (x.id === merged.id ? merged : x));
                  const behind = resolveDefaultRoute(methods, merged.id);
                  const rebound = rerouteSubs(latest.subscriptions, new Set(channelLinkedLive.map((s) => s.id)), day, (r) => rerouteChannel(r, behind), day);
                  if (rebound.length) {
                    await saveSubsBatch(rebound, {
                      methods: migrateParent ? [merged, migrateParent] : [merged],
                      ...(latest.rev != null ? { preview: { expectedRev: latest.rev, expectedDay: day } } : {}),
                    });
                  } else {
                    await saveMethod(merged);
                    if (migrateParent) await saveMethod(migrateParent);
                  }
                } else {
                  await saveMethod(merged);
                  if (migrateParent) await saveMethod(migrateParent);
                }
                onClose();
              }, t('wallet.editor.saved'))
            }
          >
            {/* 新建写「添加」、编辑写「保存」，与人员、成员表单一致 */}
            {isNew ? t('common.add') : t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        {isNew && !isPocket && <p className="layer-note">{t(`wallet.layer.${layer}Note`)}</p>}
        <div className={`paycard preview ${faceClass(f)}`} style={{ '--card-bg': f.color || KIND_BG[f.kind] } as Record<string, string>}>
          <CardFace
            m={{ ...f, name: f.name || t('wallet.editor.newName') }}
            label={t(`wallet.layer.${layer}`)}
            value={f.currency}
            right={f.region ?? ''}
            rightSub={f.last4 ? `•••• ${f.last4}` : ''}
          />
        </div>
        <Group>
          {!isPocket && (
            <Cell label={t('wallet.layer.label')}>
              <Picker
                value={layer}
                onChange={(l) => l !== layer && pickKind(firstKind(l, isNew ? state.methods : []))}
                options={METHOD_LAYERS.map((l) => ({ value: l, label: t(`wallet.layer.${l}`) }))}
                ariaLabel={t('wallet.layer.label')}
              />
            </Cell>
          )}
          <Cell label={t('wallet.editor.name')}>
            <input value={f.name} placeholder={t('wallet.editor.namePh')} onChange={(e) => up({ name: val(e) })} />
          </Cell>
          <Cell label={t('wallet.editor.url')}>
            <input value={f.url ?? ''} placeholder={t('wallet.editor.urlPh')} onChange={(e) => up({ url: val(e).trim() || undefined })} />
          </Cell>
          <Cell label={t('wallet.editor.kind')}>
            <Picker
              value={f.kind}
              onChange={pickKind}
              options={(Object.keys(KIND_LABEL) as MethodKind[])
                .filter((k) => isPocket || KIND_LAYER[k] === layer)
                .map((k) => ({ value: k, label: KIND_LABEL[k] }))}
              ariaLabel={t('wallet.editor.kind')}
            />
          </Cell>
          {(isPocket || (childPockets.length === 0 && parentCandidates.length > 0 && !isChannelKind(f.kind))) && (
            <Cell label={t('wallet.pocket.parent')}>
              <Picker
                value={f.parentId ?? ''}
                onChange={(v) => {
                  const p = v ? state.methods.find((x) => x.id === v) : undefined;
                  up({
                    parentId: v || undefined,
                    ...(v && !f.poolRole ? { poolRole: f.kind === 'credit' ? 'credit' : 'stored' } : {}),
                    ...(p && f.defaultFundingId === p.id ? { defaultFundingId: undefined } : {}),
                  });
                }}
                options={[
                  { value: '', label: t('wallet.pocket.standalone') },
                  ...parentCandidates.map((p) => ({
                    value: p.id,
                    label: methodName(p),
                    icon: <MethodMark m={p} size={20} flag={false} />,
                  })),
                ]}
                ariaLabel={t('wallet.pocket.parent')}
              />
            </Cell>
          )}
          {isPocket && (
            <Cell label={t('wallet.pocket.role')}>
              <Seg
                small
                value={creditPool ? 'credit' : 'stored'}
                onChange={(role) =>
                  up({
                    poolRole: role,
                    ...(role === 'credit'
                      ? { balance: undefined, balanceAsOf: undefined, balanceExpires: undefined, defaultFundingId: undefined, balanceShortfallMode: undefined }
                      : {}),
                  })
                }
                options={[
                  ['stored', t('wallet.pocket.roleStored')],
                  ['credit', t('wallet.pocket.roleCredit')],
                ]}
              />
            </Cell>
          )}
          {(f.kind === 'debit' || f.kind === 'credit') && (
            <Cell label={t('wallet.editor.bank')} sub={f.bank ? undefined : bankOf({ ...f, bank: undefined }) ? t('wallet.editor.bankDetected') : undefined}>
              <Picker
                value={f.bank ?? ''}
                onChange={(v) => up({ bank: v || undefined })}
                search
                options={[
                  { value: '', label: t('wallet.editor.bankAuto') },
                  ...[...BANKS]
                    .sort((x, y) => x[0].localeCompare(y[0], 'zh'))
                    .map(([name, code]) => ({ value: code, label: name, icon: <img className="pk-brand" src={base(`/banks/${code}-rect.svg`)} alt="" /> })),
                ]}
                ariaLabel={t('wallet.editor.bank')}
              />
            </Cell>
          )}
          {brandOf(f) ? (
            <Cell label="Logo" sub={t('wallet.editor.logoBuiltIn', { kind: KIND_LABEL[f.kind] })}>
              <MethodMark m={f} size={28} />
            </Cell>
          ) : (
            <LogoField f={f} up={up} onBusy={setLogoBusy} />
          )}
          <Cell label={t('wallet.editor.currency')}>
            <CurrencySelect value={f.currency} onChange={(c) => up({ currency: c })} />
          </Cell>
          {CARD_KINDS.includes(f.kind) && (
            <Cell label={t('wallet.editor.network')}>
              <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                <NetworkMark network={f.network} height={20} />
                <Picker
                  value={f.network ?? ''}
                  onChange={(n) => up({ network: (n || undefined) as CardNetwork | undefined })}
                  options={[
                    { value: '', label: t('wallet.editor.networkNone') },
                    ...(Object.keys(NETWORKS) as CardNetwork[]).map((n) => ({
                      value: n,
                      label: NETWORKS[n],
                      icon: <img className="pk-net" src={base(`/networks/${n}.svg`)} alt="" />,
                    })),
                  ]}
                  ariaLabel={t('wallet.editor.network')}
                />
              </span>
            </Cell>
          )}
          {(f.kind === 'debit' || f.kind === 'credit') && (
            <Cell label={t('wallet.editor.bankIcon')}>
              <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                {bankOf(f) ? <MethodMark m={f} size={22} /> : null}
                <span className="muted">{bankOf(f) ? (f.bank ? t('wallet.editor.bankSet') : t('wallet.editor.bankAuto')) : t('wallet.editor.bankHint')}</span>
              </span>
            </Cell>
          )}
          {CARD_KINDS.includes(f.kind) && (
            <Cell label={t('wallet.editor.last4')}>
              <input className="num" maxLength={4} value={f.last4 ?? ''} onChange={(e) => up({ last4: val(e).replace(/\D/g, '') || undefined })} />
            </Cell>
          )}
          <Cell label={t('wallet.editor.region')}>
            <RegionSelect
              value={f.region}
              onChange={(r) => up({ region: r })}
              common={
                getState()
                  .methods.map((m) => m.region)
                  .filter(Boolean) as string[]
              }
            />
          </Cell>
          {f.kind === 'phone' && (
            <Cell label={t('wallet.editor.phone')}>
              <input inputMode="tel" value={f.phone ?? ''} placeholder="+63 9xx xxx xxxx" onChange={(e) => up({ phone: val(e).trim() || undefined })} />
            </Cell>
          )}
          <Cell label={t('wallet.editor.cashback')}>
            <NumInput className="num" value={f.cashback} placeholder={t('wallet.editor.cashbackPh')} onValue={(n) => up({ cashback: n || undefined })} />
          </Cell>
        </Group>
        {canHaveDefaultFunding(f) && (isPocket || sourceOptions(drafts, f.id).length > 1) && (
          <Group
            foot={[
              !isPocket && !isNew && t(layer === 'store' ? 'wallet.layer.storeNote' : 'wallet.layer.walletNote'),
              !isPocket && t('wallet.editor.sourceFoot'),
              balanceKind && f.balance != null && f.defaultFundingId && t('wallet.editor.shortfallFoot'),
            ]
              .filter(Boolean)
              .join('\n')}
          >
            {isPocket ? (
              <Cell label={t('wallet.pocket.fallback')}>
                <Picker
                  value={f.defaultFundingId ?? ''}
                  onChange={(v) => up({ defaultFundingId: v || undefined })}
                  options={[
                    { value: '', label: t('editor.field.sourceNone') },
                    ...defaultFundingOptions(state.methods, f.id, f.parentId).map((x) => ({
                      value: x.id,
                      label: methodLabel(state.methods, x),
                      icon: <MethodMark m={x} size={20} flag={false} />,
                    })),
                  ]}
                  ariaLabel={t('wallet.pocket.fallback')}
                />
              </Cell>
            ) : (
              <Cell label={t('editor.field.source')}>
                <SourcePicker
                  methods={drafts}
                  route={resolveDefaultRoute(drafts, f.id)}
                  only={(r) => defaultFundingFor(drafts, r) !== undefined}
                  onChange={(r) => up({ defaultFundingId: defaultFundingFor(drafts, r) ?? undefined })}
                />
              </Cell>
            )}
            {sourceChanged && channelLinkedLive.length > 0 && (
              <div ref={syncCellRef}>
                <Cell label={t('wallet.editor.syncSubs', { count: channelLinkedLive.length })}>
                  <Toggle label={t('wallet.editor.syncSubs', { count: channelLinkedLive.length })} checked={syncLinked} onChange={setSyncLinked} />
                </Cell>
              </div>
            )}
            {balanceKind && f.balance != null && f.defaultFundingId && (
              <Cell label={t('wallet.editor.shortfallMode')}>
                <Seg
                  small
                  value={f.balanceShortfallMode ?? (isPocket ? 'whole' : 'split')}
                  onChange={(v) => up({ balanceShortfallMode: v })}
                  options={[
                    ['split', t('wallet.editor.shortfallSplit')],
                    ['whole', t('wallet.editor.shortfallWhole')],
                  ]}
                />
              </Cell>
            )}
          </Group>
        )}
        {balanceKind && (
          <Group title={t('wallet.editor.balanceGroup')} foot={balanceFoot}>
            <Cell label={t('wallet.editor.balance')}>
              <NumInput
                className="num"
                ccy={f.currency}
                value={f.balance}
                placeholder={t('wallet.editor.optional')}
                onValue={(n) => up({ ...editedBalance(m, n, day, pickedAsOf), ...(n == null ? { balanceExpires: undefined } : {}) })}
              />
            </Cell>
            <Cell label={t('wallet.editor.asOf')}>
              <DatePicker
                value={f.balanceAsOf}
                max={day}
                onChange={(v) => {
                  setPickedAsOf(v);
                  up({ balanceAsOf: v ?? (f.balance == null ? undefined : day) });
                }}
              />
            </Cell>
            {f.balance != null && (
              <Cell label={t('wallet.editor.expires')}>
                <DatePicker value={liveExpiry(f, day)} onChange={(v) => up({ balanceExpires: v })} clearable />
              </Cell>
            )}
            <Cell label={t('wallet.editor.lowAlert')}>
              <Picker
                value={f.lowRunwayDays ?? 30}
                onChange={(d) => up({ lowRunwayDays: d })}
                options={[7, 14, 30, 60].map((d) => ({ value: d, label: t('wallet.editor.lowAlertOpt', { count: d }) }))}
                ariaLabel={t('wallet.editor.lowAlertAria')}
              />
            </Cell>
          </Group>
        )}
        <Group title={t('wallet.editor.notes')}>
          <div className="cell">
            <span className="cell-r">
              <textarea value={f.notes ?? ''} onChange={(e) => up({ notes: (e.target as HTMLTextAreaElement).value || undefined })} />
            </span>
          </div>
        </Group>
      </div>
      {deleting && <MethodDeleteSheet m={m} state={getState()} onClose={() => setDeleting(false)} onDeleted={onClose} />}
    </Sheet>
  );
}

/**
 * 自定义 logo：上传图片（缩到 160px 存进数据里）、粘贴图片链接，或直接用官网图标。
 * 横向字标（如 BYBIT）勾上「横向字标」，卡面上会按宽版显示。
 */
function LogoField({ f, up, onBusy }: { f: PaymentMethod; up: (p: Partial<PaymentMethod>) => void; onBusy?: (busy: boolean) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<{
    original: StudioInput;
    sourceKey: string;
    appliedValue?: string;
    lastFmt?: IconFormatState;
    restoreValue?: string;
    restoreWide?: boolean;
  } | null>(null);
  const [studioState, setStudioState] = useState<{ input: StudioInput; original: StudioInput; initialState?: IconFormatState } | null>(null);
  const remote = useRemoteImagePaste({
    compress: async (blob) => {
      const logo = await compressLogo(blob);
      // 仅在压缩成功后再记住原始 Blob，避免坏文件或超大文件污染原图引用
      sessionRef.current = { original: { kind: 'blob', blob }, sourceKey: logo, restoreValue: logo, restoreWide: !!f.logoWide };
      return logo;
    },
    onSave: (logo) => up({ logo }),
    onFallback: (logo) => {
      sessionRef.current = { original: { kind: 'src', src: logo }, sourceKey: logo, restoreValue: logo, restoreWide: !!f.logoWide };
      up({ logo });
    },
  });
  useEffect(() => {
    onBusy?.(remote.busy);
    return () => onBusy?.(false);
  }, [remote.busy, onBusy]);
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target as HTMLInputElement;
    const fl = input.files?.[0];
    input.value = '';
    if (fl) void remote.runFile(fl);
  };
  const favicon = domainOf(f.url);
  const formatSrc = isImageIcon(f.logo) ? f.logo!.trim() : faviconOf(f.url);
  const openStudio = () => {
    if (!formatSrc) return;
    const prev = sessionRef.current;
    const matchesPrev = prev && (formatSrc === prev.sourceKey || formatSrc === prev.appliedValue);
    if (matchesPrev) {
      const nextInitial = prev.lastFmt ? { ...prev.lastFmt, aspect: f.logoWide ? ('wide' as const) : ('square' as const) } : undefined;
      setStudioState({ input: prev.original, original: prev.original, initialState: nextInitial });
      return;
    }
    const entry: StudioInput = { kind: 'src', src: formatSrc };
    sessionRef.current = { original: entry, sourceKey: formatSrc, restoreValue: f.logo?.trim() || undefined, restoreWide: !!f.logoWide };
    setStudioState({ input: entry, original: entry });
  };
  let source = t('wallet.logo.none');
  if (f.logo) source = f.logo.startsWith('data:') ? t('wallet.logo.uploaded') : t('wallet.logo.link');
  else if (favicon) source = t('wallet.logo.favicon');
  else if (bankOf(f)) source = t('wallet.logo.bank');
  return (
    <>
      <div className="cell logo-field">
        <span className="cell-l">
          Logo
          <small>{source}</small>
        </span>
        {/* 和订阅图标一样一行写完：链接输入与上传在左，实际图标固定在最右；上传的图片输入框里没有内容，悬停图标出现 × 清除 */}
        <span className="cell-r">
          <LinkInput
            value={f.logo?.startsWith('data:') ? '' : (f.logo ?? '')}
            placeholder={remote.busy ? t('editor.field.iconSaving') : undefined}
            aria-label={t('wallet.logo.link')}
            disabled={remote.busy}
            onChange={(e) => {
              remote.cancel();
              sessionRef.current = null;
              up({ logo: (e.target as HTMLInputElement).value.trim() || undefined });
            }}
            onPaste={remote.onPaste}
          />
          <button type="button" className="chip-btn" disabled={remote.busy} onClick={() => file.current?.click()}>
            {t('wallet.logo.upload')}
          </button>
          {formatSrc && (
            <button type="button" className="chip-btn" disabled={remote.busy} title={t('editor.iconStudio.triggerHelp')} onClick={openStudio}>
              {t('editor.iconStudio.trigger')}
            </button>
          )}
          <ClearablePreview
            label={t('wallet.logo.clear')}
            disabled={remote.busy}
            onClear={
              f.logo?.startsWith('data:')
                ? () => {
                    remote.cancel();
                    sessionRef.current = null;
                    up({ logo: undefined });
                  }
                : undefined
            }
          >
            <MethodMark m={f} size={32} />
          </ClearablePreview>
          <input ref={file} type="file" accept="image/*" hidden onChange={onFile} />
        </span>
      </div>
      {(f.logo || favicon) && (
        <Cell label={t('wallet.logo.wide')}>
          <Toggle label={t('wallet.logo.wide')} checked={!!f.logoWide} onChange={(v) => up({ logoWide: v || undefined })} />
        </Cell>
      )}
      {studioState &&
        createPortal(
          <IconStudioSheet
            input={studioState.input}
            originalInput={studioState.original}
            initialState={studioState.initialState}
            target="logo"
            initialWide={!!f.logoWide}
            onApply={({ dataUrl, state, wide, restoredOriginal }) => {
              const cur = sessionRef.current;
              if (restoredOriginal && cur) {
                cur.appliedValue = cur.restoreValue;
                cur.lastFmt = undefined;
                up({ logo: cur.restoreValue, logoWide: cur.restoreWide || undefined });
              } else {
                if (cur) {
                  cur.appliedValue = dataUrl;
                  cur.lastFmt = state;
                }
                up({ logo: dataUrl, logoWide: wide || undefined });
              }
              setStudioState(null);
            }}
            onClose={() => setStudioState(null)}
          />,
          document.body,
        )}
    </>
  );
}
