import { missingMethods } from '../../../shared/payment-methods.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { formatTotal, scaleTotal, sumTotals, totalNote, type FxTotal } from '../../../shared/fx-total.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { copyParts } from '../components/copy.tsx';
import { CARD_KINDS, CardFace, faceClass } from '../components/PayCardFace.tsx';
import { Act } from '../components/Act.tsx';
import { balanceOf, CardPile, type PileCard } from '../components/CardPile.tsx';
import { DetailHead, DetailSheet, Hero, Lead, Panel, Row, type LeadProps } from '../components/DetailKit.tsx';
import { base } from '../base.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  addDays,
  convert,
  currentPhase,
  currentPrice,
  cycleLabel,
  diffDays,
  effectiveStatus,
  nextCharge,
  priceAt,
  editedBalance,
  liveExpiry,
  monthlyTotal,
  runwayFor,
  runwaysFor,
  shortWithin,
  uid,
  type Runway,
  isStopped,
} from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { flow, cnDateAuto, cnDateFull, money, relDays } from '../../../shared/format.ts';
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
import { Amount, ClearablePreview, LinkInput, NoteInput, NumInput, MoneyInput, Seg, Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Icon } from '../components/icons.tsx';
import { MethodMark, NetworkMark, SubIcon } from '../components/marks.tsx';
import { bankOf, brandOf, domainOf, KIND_BG, KIND_LABEL, liveSubs, methodName, NETWORKS } from '../derive.ts';
import { deleteMethod, getState, mergeEdits, reorderMethods, saveMethod, saveSubsBatch, today } from '../store.ts';
import { rerouteSubs } from '../../../shared/phases.ts';
import { moveBalanceToPocket } from '../../../shared/pocket-balance.ts';
import { run } from '../toast.ts';
import { compressLogo } from '../handoff.ts';
import { useRemoteImagePaste } from '../remote-icon.ts';
import { IconStudioSheet } from '../components/IconStudioSheet.tsx';
import type { StudioInput } from '../icon-studio.ts';
import type { IconFormatState } from '../../../shared/icon-format.ts';
import { faviconOf, isImageIcon } from '../../../shared/icon.ts';
import { methodReferences } from '../../../shared/ledger-edit.ts';
import {
  canHaveDefaultFunding,
  defaultFundingFor,
  defaultFundingOptions,
  isChannelKind,
  isChannelMethod,
  layerError,
  isCreditPool,
  isStoredBalancePool,
  isWalletContainerKind,
  layerOf,
  methodLabel,
  parentWalletOf,
  paymentRouteAt,
  rerouteChannel,
  resolveDefaultRoute,
  routeUsesMethod,
  shortfallModeOf,
  sourceOptions,
  subPocketsOf,
  unbreakable,
} from '../../../shared/payment-chain.ts';
import { go } from '../router.ts';
import { OrderSheet } from './wallet/OrderSheet.tsx';
import { RerouteSheet } from './wallet/RerouteSheet.tsx';
import { Pockets } from './wallet/Pockets.tsx';
import { Spending } from './wallet/Spending.tsx';
import { accountFace, accountIds, payingViews, perMonth, sourceNote, stackLedger, touches } from './wallet/stack-data.ts';
import { Upcoming } from './wallet/Upcoming.tsx';
import { stackSources, type StackNode } from '../../../shared/wallet-stack.ts';
import { WalletStack } from './wallet/WalletStack.tsx';
import { RouteSheet } from '../components/RouteSheet.tsx';
import { SourcePicker } from '../components/MethodPicker.tsx';
import { BANKS } from '../../../shared/banks.ts';
import { CurrencySelect, CurrencyTag, Picker, RegionSelect } from '../components/Picker.tsx';
import { t } from '../../../shared/i18n.ts';
import { tx } from '../i18n.ts';
import { useMoneyPair } from '../components/MoneyPair.tsx';

/** 余额撑到哪天、要补多少，一句话说清 */
function runwayNote(r: Runway, today: string, state: AppState) {
  const targetCard = r.depletesToMethodId ? state.methods.find((x) => x.id === r.depletesToMethodId) : undefined;
  const endDay = r.runsOutOn ?? r.depletesOn;
  const daysLeft = endDay ? diffDays(today, endDay) : Infinity;
  const m = r.method;
  // 缺汇率时月消耗、余额推演算不出：说明不完整，不说「够用」
  return r.incomplete ? (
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
  ) : r.shortfall && r.topUp12m <= 0 ? (
    // 一年内都够，之后才不够：不用现在充值，也不能说「未来 3 年都够用」
    copyParts([t('wallet.card.periodsLeft', { count: r.coveredCharges }), t('wallet.flow.short', { date: cnDateAuto(r.shortfall.date, today) })].join('\n'))
  ) : r.shortfall ? (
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
  );
}

function RunwayCard({ r, today, state }: { r: Runway; today: string; state: AppState }) {
  // 大字 / 小字金额跟随显示货币设置
  const pair = useMoneyPair(state);
  const m = r.method;
  const endDay = r.runsOutOn ?? r.depletesOn;
  const daysLeft = endDay ? diffDays(today, endDay) : Infinity;
  const pct = r.incomplete || (r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn) ? 0 : Math.min(100, (Math.min(daysLeft, 365) / 365) * 100);
  const tone = r.shortfall ? (daysLeft <= 7 ? 'out' : daysLeft <= (m.lowRunwayDays ?? 30) ? 'low' : '') : r.depletesOn ? 'deplete' : '';
  const bal = pair(r.current, m.currency, { plain: true });
  return (
    <div className="runway">
      <div className="rw-top">
        <MethodMark m={m} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>{methodLabel(state.methods, { ...m, last4: undefined })}</div>
          {!(r.monthlyDrain <= 0 && r.depletesOn) && (
            <div className="muted" style={{ fontSize: 'var(--fs-1)' }}>
              {t('wallet.runway.drain', { amount: formatTotal(r.partial.monthlyDrain, m.currency, { direction: -1, compact: true }) })}
            </div>
          )}
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="rw-bal">{r.partial.current.incomplete ? formatTotal(r.partial.current, m.currency) : bal.main}</div>
          {!r.partial.current.incomplete && bal.alt && (
            <div className="soft" style={{ fontSize: 'var(--fs-1)' }}>
              {bal.alt}
            </div>
          )}
        </div>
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
      <div className="rw-note">{runwayNote(r, today, state)}</div>
    </div>
  );
}

/** 新建某一层的账户时先选中哪个类型：钱包优先选还没有的那个平台 */
function firstKind(layer: MethodLayer, methods: readonly PaymentMethod[]): MethodKind {
  const kinds = (Object.keys(KIND_LABEL) as MethodKind[]).filter((k) => KIND_LAYER[k] === layer);
  return (layer === 'wallet' && kinds.find((k) => !methods.some((m) => m.kind === k))) || kinds[0];
}

export function Wallet({
  state,
  today,
  onOpen,
  onOpenMethod,
}: {
  state: AppState;
  today: string;
  onOpen: (s: Subscription) => void;
  /** 打开一个账户的弹窗（见 AccountSheet） */
  onOpenMethod: (id: string) => void;
}) {
  const [edit, setEdit] = useState<PaymentMethod | null>(null);
  const [topup, setTopup] = useState<{ m: PaymentMethod; current: number } | null>(null);
  const [changing, setChanging] = useState<Subscription | null>(null);
  const ro = !!state.readonly;
  const [sorting, setSorting] = useState(false);
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const runways = useMemo(() => runwaysFor(state, today), [state, today]);
  const ledger = useMemo(() => stackLedger(state, live, today, runways), [state, live, today, runways]);
  const unassigned = useMemo(() => missingMethods(state, today), [state, today]);
  const sharedCount = state.subscriptions.filter((s) => s.share).length;
  const add = () => setEdit({ id: uid(), name: '', kind: firstKind('fund', state.methods), currency: state.settings.baseCurrency });
  const accountCount = state.methods.filter((m) => !parentWalletOf(state.methods, m)).length;
  // 有余额、而且有钱要从里面扣的账户，才写还能撑多久
  const draining = state.methods.flatMap((m) => {
    const r = runways.get(m.id);
    return r && (r.monthlyDrain > 0 || !Number.isFinite(r.monthlyDrain) || !!r.depletesOn) ? [r] : [];
  });
  // 层内换了顺序，别的层和钱包里的余额留在原来的位置
  const reorder = (ids: string[]) => {
    const moved = [...ids];
    run(() => reorderMethods(state.methods.map((m) => (ids.includes(m.id) ? moved.shift()! : m.id))), t('wallet.orderSaved'));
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
          <WalletStack
            state={state}
            today={today}
            live={live}
            ledger={ledger}
            runways={runways}
            onOpenMethod={onOpenMethod}
            onOpenSub={onOpen}
            onChange={ro ? undefined : setChanging}
            onBind={ro ? undefined : setEdit}
            onTopup={ro ? undefined : (m, current) => setTopup({ m, current })}
            onSort={ro ? undefined : () => setSorting(true)}
          />
        )}

        {draining.length > 0 && (
          <Group title={t('wallet.runwayGroup')}>
            {draining.map((r) => (
              <div key={r.method.id} className="cell" style={{ display: 'block', padding: '14px 16px' }}>
                <RunwayCard r={r} today={today} state={state} />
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

      {edit && <MethodEditor m={edit} state={state} onClose={() => setEdit(null)} />}
      {topup && <TopupSheet m={topup.m} current={topup.current} today={today} onClose={() => setTopup(null)} />}
      {sorting && <OrderSheet methods={state.methods} onOrder={reorder} onClose={() => setSorting(false)} />}
      {changing && <RouteSheet sub={changing} state={state} today={today} onClose={() => setChanging(null)} />}
    </>
  );
}

/**
 * 账户弹窗：在钱包里点一张卡、或在订阅详情里点付钱的卡打开。首屏是这张卡和它还能撑多久，
 * 下面依次是接下来的扣款、钱包里的余额、从它付的订阅
 */
export function AccountSheet({
  id,
  state,
  today,
  onOpen,
  onOpenMethod,
  onClose,
}: {
  id: string;
  state: AppState;
  today: string;
  onOpen: (s: Subscription) => void;
  onOpenMethod: (id: string) => void;
  onClose: () => void;
}) {
  const m = state.methods.find((x) => x.id === id)!;
  const [edit, setEdit] = useState<PaymentMethod | null>(null);
  const [topup, setTopup] = useState<{ m: PaymentMethod; current: number } | null>(null);
  const [rerouting, setRerouting] = useState(false);
  const [changing, setChanging] = useState<Subscription | null>(null);
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const runways = useMemo(() => runwaysFor(state, today), [state, today]);
  const ledger = useMemo(() => stackLedger(state, live, today, runways), [state, live, today, runways]);
  const root = useRef<HTMLDivElement>(null);
  // 卡面滚出去以后，头部才写它的名字：卡还在眼前时不重复
  useEffect(() => {
    const card = root.current?.querySelector('.dt-front');
    if (!card || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([x]) => root.current?.toggleAttribute('data-past', !x.isIntersecting), {
      root: card.closest('.sheet'),
      rootMargin: '-64px 0px 0px',
    });
    io.observe(card);
    return () => io.disconnect();
  }, []);

  const pair = useMoneyPair(state);
  const ro = !!state.readonly;
  const base = state.settings.baseCurrency;
  const r = runways.get(m.id);
  const parent = parentWalletOf(state.methods, m);
  const pockets = subPocketsOf(state.methods, m.id);
  // 钱包里几项余额合起来多少；币种不同就不加在一起
  const kept = pockets.flatMap((p) => runways.get(p.id) ?? []);
  const inPockets = kept.length > 1 && kept.every((x) => x.method.currency === m.currency) ? sumTotals(kept.map((x) => x.partial.current)) : undefined;
  const ids = accountIds(state.methods, m);
  const layer = layerOf(m);
  const stopped = (s: Subscription) => isStopped(effectiveStatus(bundleView(s, state.subscriptions), today));
  const routeOf = (s: Subscription) => paymentRouteAt(currentPhase(bundleView(s, state.subscriptions), today), today);
  // 正在扣款的都在「订阅」里；这里是走这个账户、但现在不从它扣钱的：买断、还没开始、替别人付的，已停的排在后面
  const charging = new Set([...ledger.entries.values()].map((e) => e.sub.id));
  const others = state.subscriptions.filter((s) => !charging.has(s.id) && touches(routeOf(s), ids)).sort((a, b) => Number(stopped(a)) - Number(stopped(b)));
  const used = [...ledger.entries.values()].filter((e) => touches(e.route, ids));
  const count = new Set(used.map((e) => e.sub.id)).size;
  const face = accountFace(state, ledger, live, today, m, runways);
  const inBase = sumTotals(used.map((e) => e.base));
  // 占全部订阅的多少：还没选支付方式的也算在全部里
  const all = sumTotals(live.filter((s) => !s.proxy).map((s) => monthlyTotal(state, s, today)));
  const share = !inBase.incomplete && !all.incomplete && all.value > 0 ? Math.round((inBase.value / all.value) * 100) : 0;
  /** 账户币种的数折成账本货币：直接折旁边写的那个数，代付也在里面 */
  const approx = (total: FxTotal) =>
    m.currency !== base && !total.incomplete && total.value > 0 ? `≈ ${money(-convert(total.value, m.currency, base, state.fx), base, { compact: true })}` : '';
  const spend = r && r.monthlyDrain > 0 ? r.partial.monthlyDrain : face.monthly;
  const spends = spend.incomplete || spend.value > 0;
  const next = used.flatMap((e) => (e.due ? [{ due: e.due, sub: e.sub, view: e.view }] : [])).sort((a, b) => a.due.localeCompare(b.due))[0];

  /* ---------- 首屏：左边是卡，给它出钱的插在后面 ---------- */
  const sources = stackSources(state.methods, ledger.paths, m.id);
  const back: PileCard[] = [];
  const behind = (n: StackNode) =>
    n.kids.forEach((k) => {
      const card = state.methods.find((x) => x.id === k.id);
      if (!card || back.some((x) => x.id === k.id)) return;
      back.unshift({
        id: k.id,
        m: card,
        note: sourceNote(k, ledger, state.methods),
        right: k.rel ? <span className="sk-tag">{t(`wallet.stack.${k.rel}`)}</span> : perMonth(sumTotals(k.keys.map((x) => ledger.entries.get(x)!.base)), base),
      });
      behind(k);
    });
  behind(sources);
  const unbound = !back.length && layer !== 'fund' && !parent && !r && !pockets.length;
  const balance = r && pair(r.current, m.currency, { plain: true });

  /* ---------- 首屏：右边先说还能撑多久；没记余额的说每月花多少 ---------- */
  const need = r?.shortfall ? shortWithin(r, today, Math.max(30, m.lowRunwayDays ?? 0)) : 0;
  const fallback = r?.depletesToMethodId ? state.methods.find((x) => x.id === r.depletesToMethodId) : undefined;
  const left = r?.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : '';
  const monthly = <FxAmount total={spend} direction={-1} ccy={m.currency} />;
  const lead: LeadProps = !r
    ? next
      ? {
          label: t('detail.ev.next'),
          value: cnDateAuto(next.due, today),
          amount: <Amount value={-priceAt(next.view, next.due)} ccy={next.view.currency} />,
          notes: [
            <button key="sub" type="button" className="dt-lead-go" data-snapshot-keep onClick={() => onOpen(next.sub)}>
              {next.sub.name}
            </button>,
          ],
        }
      : { label: t(face.pays ? 'wallet.card.monthlySpend' : 'wallet.sheet.monthlyThrough'), value: spends ? monthly : t('wallet.card.noCharges') }
    : r.incomplete
      ? { label: t('wallet.sheet.runway'), value: '—', notes: [totalNote(r.partial.topUp12m)] }
      : r.shortfall
        ? {
            label: t('wallet.sheet.runway'),
            value: left || t('wallet.card.low'),
            tone: left ? 'warn' : 'loss',
            notes: [
              need > 0
                ? t('wallet.flow.need', { amount: money(need, m.currency, { compact: true }) })
                : t('wallet.flow.short', { date: cnDateAuto(r.shortfall.date, today) }),
            ],
          }
        : r.depletesOn && fallback
          ? {
              label: t('wallet.sheet.runway'),
              value: left || cnDateAuto(r.depletesOn, today),
              notes: [
                r.depletesMode === 'whole' && r.depletesCharge
                  ? t('wallet.runway.skipsWholeShort', { date: cnDateAuto(r.depletesOn, today), name: r.depletesCharge.sub.name, card: fallback.name })
                  : t('wallet.runway.depletesShort', { date: cnDateAuto(r.depletesOn, today), card: fallback.name }),
              ],
            }
          : r.monthlyDrain > 0
            ? {
                label: t('wallet.sheet.runway'),
                value: t('wallet.card.enough'),
                tone: 'gain',
                notes: [t('wallet.runway.periods', { count: r.coveredCharges })],
              }
            : { label: t('wallet.sheet.runway'), value: t('wallet.card.noCharges'), notes: [] };
  const topupNow = () => setTopup({ m, current: r?.current ?? 0 });
  const urgent = !!r?.shortfall;
  const name = methodLabel(state.methods, { ...m, last4: undefined });
  const purse = (
    <Pockets
      m={m}
      pockets={pockets}
      state={state}
      today={today}
      live={live}
      runways={runways}
      onOpenMethod={onOpenMethod}
      onAdd={ro ? undefined : setEdit}
      onTopup={ro ? undefined : (p, current) => setTopup({ m: p, current })}
    />
  );
  const kind = parent ? t(isCreditPool(m) ? 'wallet.pocket.roleCredit' : 'wallet.pocket.roleStored') : t(`wallet.layer.${layer}`);

  return (
    <DetailSheet label={name} onClose={onClose}>
      <div className="dt wm-detail" ref={root}>
        <DetailHead
          title={
            <span className="wm-title">
              <span className="wm-kind">{kind} </span>
              <span className="wm-who">
                <MethodMark m={m} size={26} flag={false} />
                {unbreakable(name)}
              </span>
            </span>
          }
          onClose={onClose}
        />
        <div className="dt-body dt-flow">
          <Hero
            card={
              <CardPile
                label={t('wallet.sheet.chain')}
                back={back}
                front={{ id: m.id, m }}
                face={{
                  label: t(r ? 'wallet.card.balance' : face.pays ? 'wallet.card.monthlySpend' : 'wallet.sheet.monthlyThrough'),
                  value: r ? balanceOf(r) : <FxAmount total={face.monthly} direction={-1} ccy={m.currency} />,
                  right: r ? (!r.partial.current.incomplete && balance?.alt) || '' : approx(face.monthly),
                  rightSub: m.last4 ? `•••• ${m.last4}` : '',
                }}
                slot={
                  unbound && !ro ? (
                    <button type="button" className="dt-pile-slot" data-snapshot-hide onClick={() => setEdit(m)}>
                      <Icon name="link" size={14} />
                      {t('wallet.sheet.bindSource')}
                    </button>
                  ) : undefined
                }
                onOpen={onOpenMethod}
                still
              />
            }
          >
            <Lead {...lead} />
            <dl className="dt-kvs">
              {parent && (
                <Row k={t('wallet.pocket.parent')} onClick={() => onOpenMethod(parent.id)}>
                  {parent.name}
                </Row>
              )}
              {inPockets && (
                <Row k={t('wallet.sheet.pocketBalance')} hint={kept.map((x) => x.method.name).join('\n')}>
                  {formatTotal(inPockets, m.currency, { compact: true })}
                </Row>
              )}
              {r && spends && (
                <Row
                  k={t('wallet.card.monthlySpend')}
                  hint={[approx(spend), share > 0 ? t('wallet.flow.share', { pct: share }) : ''].filter(Boolean).join('\n')}
                >
                  {monthly}
                </Row>
              )}
              {r && next && (
                <Row
                  k={t('detail.ev.next')}
                  hint={[next.sub.name, money(priceAt(next.view, next.due), next.view.currency)].join('\n')}
                  onClick={() => onOpen(next.sub)}
                >
                  {cnDateAuto(next.due, today)}
                </Row>
              )}
              {spends && !spend.incomplete && (
                <Row
                  k={t('wallet.sheet.yearlyEst')}
                  hint={[approx(scaleTotal(spend, 12)), !r && share > 0 ? t('wallet.flow.share', { pct: share }) : ''].filter(Boolean).join('\n')}
                >
                  <FxAmount total={scaleTotal(spend, 12)} direction={-1} ccy={m.currency} />
                </Row>
              )}
              {m.cashback ? <Row k={t('wallet.editor.cashback')}>{m.cashback}%</Row> : null}
            </dl>
            {!ro && (
              <div className="dt-do" data-snapshot-hide>
                {(r || (isStoredBalancePool(m) && !pockets.length)) && (
                  <Act
                    primary={urgent}
                    icon={<Icon name="plus" size={15} />}
                    label={t(r ? 'wallet.topup.modeAdd' : 'wallet.sheet.setBalance')}
                    onClick={topupNow}
                  />
                )}
                <Act primary={!urgent} icon={<Icon name="edit" size={15} />} label={t('wallet.sheet.edit')} onClick={() => setEdit(m)} />
                {count > 0 && state.methods.length > 1 && (
                  <Act icon={<Icon name="swap" size={15} />} label={t('wallet.rebind.title')} onClick={() => setRerouting(true)} />
                )}
                {m.url && !BALANCE_KINDS.includes(m.kind) && <Act icon={<Icon name="link" size={15} />} label={t('wallet.sheet.site')} href={m.url} />}
              </div>
            )}
          </Hero>

          {r && <Upcoming r={r} state={state} today={today} note={runwayNote(r, today, state)} onOpen={onOpen} />}
          {!parent && pockets.length > 0 && purse}
          <Spending m={m} state={state} today={today} ledger={ledger} onOpen={onOpen} onOpenMethod={onOpenMethod} onChange={ro ? undefined : setChanging} />
          {others.length > 0 && (
            <Panel title={copyParts(t('wallet.sheet.others', { count: others.length }))}>
              <div className="wm-subs-list">
                {others.map((s) => {
                  const view = bundleView(s, state.subscriptions);
                  const st = effectiveStatus(view, today);
                  const cur = currentPhase(view, today);
                  const due = stopped(s) ? undefined : nextCharge(cur, today);
                  return (
                    <button key={s.id} type="button" className={`wm-sub-row ${stopped(s) ? 'stopped' : ''}`} onClick={() => onOpen(s)}>
                      <SubIcon sub={s} size={32} />
                      <span className="wm-row-main">
                        <b>{s.name}</b>
                        <span className="wm-row-meta">
                          {due && <span>{cnDateAuto(due, today)}</span>}
                          {st !== 'active' && <span>{t(`list.status.${st}`)}</span>}
                          {s.proxy && <span>{t('proxy.payFor', { name: s.proxy.forName || t('proxy.unset') })}</span>}
                        </span>
                      </span>
                      <span className="wm-sub-price">
                        <b>{money(currentPrice(view, today), cur.currency)}</b>
                        <small>{cycleLabel(cur.cycle)}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            </Panel>
          )}
          {/* 还没添加过余额时只是个入口，放在后面不挡着扣款 */}
          {!parent && !pockets.length && !ro && isWalletContainerKind(m.kind) && purse}
          {m.notes && (
            <Panel title={t('wallet.sheet.notes')}>
              <p className="wm-notes">{m.notes}</p>
            </Panel>
          )}
        </div>
      </div>
      {edit && createPortal(<MethodEditor m={edit} state={state} onClose={() => setEdit(null)} />, document.body)}
      {topup && createPortal(<TopupSheet m={topup.m} current={topup.current} today={today} onClose={() => setTopup(null)} />, document.body)}
      {rerouting && createPortal(<RerouteSheet source={m} state={state} today={today} onClose={() => setRerouting(false)} />, document.body)}
      {changing && createPortal(<RouteSheet sub={changing} state={state} today={today} onClose={() => setChanging(null)} />, document.body)}
    </DetailSheet>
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

export function TopupSheet({ m, current, today, onClose }: { m: PaymentMethod; current: number; today: string; onClose: () => void }) {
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
                // 从钱包带着余额新建的子余额：钱包清空、订阅改由它出，一次存完，不留下两份余额或没人扣的余额
                const wallet = isNew && m.balance != null ? latest.methods.find((x) => x.id === merged.parentId) : undefined;
                const moving = wallet && wallet.balance === m.balance && merged.balance != null;
                const methods = latest.methods.map((x) => (x.id === merged.id ? merged : x));
                const behind = resolveDefaultRoute(methods, merged.id);
                const edit = moving
                  ? moveBalanceToPocket(latest, merged, day)
                  : {
                      methods: [merged],
                      subscriptions:
                        sourceChanged && syncLinked
                          ? rerouteSubs(latest.subscriptions, new Set(channelLinkedLive.map((s) => s.id)), day, (r) => rerouteChannel(r, behind))
                          : [],
                    };
                if (edit.methods.length + edit.subscriptions.length > 1)
                  await saveSubsBatch(edit.subscriptions, {
                    methods: edit.methods,
                    ...(latest.rev != null ? { preview: { expectedRev: latest.rev, expectedDay: day } } : {}),
                  });
                else await saveMethod(merged);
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
                  value={shortfallModeOf(f)}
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
