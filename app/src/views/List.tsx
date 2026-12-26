import { formatTotal, scaleTotal, sumTotals } from '../../../shared/fx-total.ts';
import { monthlyTotal } from '../../../shared/billing.ts';
import { isMarked, nextSort } from '../components/LtHead.tsx';
import { copyParts } from '../components/copy.tsx';
import { StopBadge, StopText, stopDescription, stopLabel } from '../components/StopPanel.tsx';
import { base } from '../base.ts';
import { useEffect, useState } from 'react';
import {
  activePhases,
  currentPhase,
  currentPrice,
  diffDays,
  effectiveStatus,
  isManual,
  manualDue,
  monthlyMine,
  nextRenewals,
  priceAt,
  upcomingPhase,
  upcomingPriceChange,
  isStopped,
  type UpcomingPriceChange,
} from '../../../shared/billing.ts';
import { bundleSource, bundleView, childrenOf, displayCycle, followsParent, isFreeBundlePhase } from '../../../shared/bundle.ts';
import { detailHistoryEnd } from './detail-data.ts';
import { cnDate, cnDateAuto, money, nearDate, relDays } from '../../../shared/format.ts';
import { toBaseOrNaN } from '../../../shared/fx.ts';
import { registrarIcon } from '../../../shared/icon.ts';
import type { AppState, Perk, Subscription } from '../../../shared/types.ts';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { IconButton, Toolbar } from '../components/ui.tsx';
import { Amount, Seg } from '../components/inputs.tsx';
import { CatChip, CatIcon, MethodMark, PayBadge, RegionTag, FlagImg, SubIcon } from '../components/marks.tsx';
import { regionLabel, subRegion } from '../region.ts';
import { Icon } from '../components/icons.tsx';
import { Tag, TrendingDown, TrendingUp } from '../components/ui-icons.tsx';
import { proxyOwed } from './proxy/common.tsx';
import { locale, t } from '../../../shared/i18n.ts';
import { tx } from '../i18n.ts';
import { catColor, categories, isDomainCat, subImage, toBase } from '../derive.ts';
import { useIconPalette } from '../iconTint.ts';
import { useOrig } from '../display.ts';
import { Gantt } from './Gantt.tsx';
import { PerksView } from './PerksView.tsx';
import { hasPerksOrBundles, perksOf, perkStatus } from '../../../shared/perks.ts';
import { methodWithLast4, paymentRouteAt, sameRoute } from '../../../shared/payment-chain.ts';
import { priceChangeDeltaText, priceChangePctText, priceChangeTooltip, priceWithCycle } from '../../../shared/price-change.ts';
import { perLabel } from './Overview.tsx';
import { SortControl } from '../components/SortControl.tsx';
import { FacetRow } from '../components/FacetRow.tsx';
import { usePref } from '../prefs.ts';
import { scopeReport } from '../../../shared/scope-report.ts';
import { ScopeReport } from '../components/ScopeReport.tsx';
import { useTextSearch } from '../use-search.ts';
import {
  inListScope,
  listFundingMethod,
  listHaystack,
  listMatchesMethod,
  listMethod,
  listStatus,
  listWords,
  type ListFacet,
  type ListStatus,
} from '../../../shared/list-scope.ts';

type Filter = ListStatus;
type Sort = 'next' | 'cost' | 'name' | 'category' | 'method' | 'amount' | 'start';
type Dir = 'asc' | 'desc';
/** 各排序的默认方向：最近扣款在前、最贵在前、名称 A→Z、分类按设置里的顺序、最新开始在前 */
const DEFAULT_DIR: Record<Sort, Dir> = { next: 'asc', cost: 'desc', name: 'asc', category: 'asc', method: 'asc', amount: 'desc', start: 'desc' };
type View = 'grid' | 'list' | 'gantt' | 'perks';
const isSort = (v: string): v is Sort => ['next', 'cost', 'name', 'category', 'method', 'amount', 'start'].includes(v);
const isDir = (v: string): v is Dir => v === 'asc' || v === 'desc';
const isView = (v: string): v is View => ['grid', 'list', 'gantt', 'perks'].includes(v);

const FILTERS = (): Array<[Filter, string]> => [
  ['all', t('list.all')],
  ['live', t('list.status.active')],
  ['upcoming', t('list.status.upcoming')],
  ['trial', t('list.status.trialShort')],
  ['paused', t('list.status.paused')],
  ['lifetime', t('list.status.lifetime')],
  ['ended', t('list.status.ended')],
  ['terminated', t('list.status.terminated')],
];

export function List({
  state,
  today,
  onOpen,
  onAdd,
  category,
}: {
  state: AppState;
  today: string;
  onOpen: (s: Subscription) => void;
  onAdd: () => void;
  category?: string;
}) {
  // 全部订阅页的状态筛选记在服务端；分类页默认看全部状态，只在本页有效
  const [savedFilter, setSavedFilter] = usePref<Filter>('list-status', 'all', (v): v is Filter => FILTERS().some(([k]) => k === v));
  const [catFilter, setCatFilter] = useState<Filter>('all');
  const filter = category ? catFilter : savedFilter;
  const setFilter = (v: Filter) => (category ? setCatFilter(v) : setSavedFilter(v));
  // 分类、支付方式筛选同样记在服务端；已删掉的分类或支付方式退回「全部」。分类页的筛选只在本页有效；搜索词不保留
  const [savedCat, setSavedCat] = usePref<string>(
    'list-cat',
    'all',
    (v): v is string => v === 'all' || state.subscriptions.some((s) => !s.proxy && s.category === v),
  );
  const [pageCat, setPageCat] = useState<string>(category ?? 'all');
  useEffect(() => setPageCat(category ?? 'all'), [category]);
  const cat = category ? pageCat : savedCat;
  const setCat = (v: string) => (category ? setPageCat(v) : setSavedCat(v));
  const [savedPay, setSavedPay] = usePref<string>('list-pay', 'all', (v): v is string => v === 'all' || v === 'none' || state.methods.some((m) => m.id === v));
  const [pagePay, setPagePay] = useState<string>('all');
  const pay = category ? pagePay : savedPay;
  const setPay = (v: string) => (category ? setPagePay(v) : setSavedPay(v));
  const [q, setQ] = useState('');
  // 排序、方向、视图存在服务端，多台设备一致；切换到另一种排序时用它的默认方向，再点同一种则反转
  const [sort, setSort] = usePref<Sort>('list-sort', 'next', isSort);
  const [dir, setDir] = usePref<Dir>('list-dir', DEFAULT_DIR[sort], isDir);
  const chooseSort = (k: Sort) => {
    setSort(k);
    setDir(DEFAULT_DIR[k]);
  };
  // 表头三态：该列默认方向、反向、回到默认（按下次扣款）；默认排序不标箭头，与合租、代付、人员表一致
  const toggleSort = (k: Sort) => {
    const [ns, nd] = nextSort(k, sort, dir, DEFAULT_DIR, 'next');
    setSort(ns);
    setDir(nd);
  };
  const marked = (k: Sort) => isMarked(k, sort, dir, ['next', DEFAULT_DIR.next]);
  const [view, setView] = usePref<View>('list-view', 'grid', isView);
  // 零侵入：仅当整本账存在至少 1 条权益或关联订阅、且不在分类页时显示第 4 格「权益」；无权益时派生回落为 grid，绝不覆写同步偏好
  const showPerksTab = !category && hasPerksOrBundles(state.subscriptions);
  const activeView: View = view === 'perks' && !showPerksTab ? 'grid' : view;
  // 金额显示：原币，或折算成侧边栏选的货币（大字为折算后，小字为原币）
  const orig = useOrig();
  const money2 = orig ? 'orig' : state.settings.baseCurrency;
  // 显示今天生效的那一段与当天价格：与月均同一口径，未来调价或首期优惠到期另用角标/变更行提示
  const shown = (s: Subscription): { value: number; ccy: string; sub?: string } => {
    const cur = currentPhase(s, today);
    const price = currentPrice(s, today);
    const live = !['lifetime', 'ended', 'terminated'].includes(effectiveStatus(s, today));
    if (money2 === 'orig' || cur.currency === money2) {
      return {
        value: price,
        ccy: cur.currency,
        sub: cur.proxy
          ? t('list.proxyExcluded')
          : live && (cur.currency !== base || cur.cycle.unit !== 'month' || cur.cycle.every !== 1)
            ? t('list.perMonthApprox', { amount: money(mo(s), base, { compact: true }) })
            : undefined,
      }; // 外币或不是按月付的，都折成每月多少
    }
    return {
      value: toBaseOrNaN(state, price, cur.currency, undefined, money2),
      ccy: money2,
      sub: t('list.originalPrice', { amount: money(price, cur.currency) }),
    };
  };
  const base = state.settings.baseCurrency;

  // 多维筛选：状态、分类、支付方式；每个选项的数字按「其他维度已选条件」计算
  // 代付是替别人付的，不进「全部订阅」，在「代付」页单独管
  const viewOf = (s: Subscription) => bundleView(s, state.subscriptions);
  const mine = state.subscriptions.filter((s) => !s.proxy);
  const payOf = (s: Subscription) => listMethod(viewOf(s), today, state.methods);
  // 排序、相对天数和显示日期使用同一个事件，避免并行阶段中较晚的手动到期盖过扣款。
  const nextDates = new Map<string, string | undefined>();
  const nextOf = (s: Subscription) => {
    if (!nextDates.has(s.id)) nextDates.set(s.id, nextRenewals(viewOf(s), today, undefined, !state.readonly)[0]?.date);
    return nextDates.get(s.id);
  };
  // 搜索也是一个筛选条件：名称、分类、标签、备注、地区、支付方式、网址、关联主订阅名都能搜，各维度的计数随之变化
  const words = listWords(q);
  const methodName = new Map(state.methods.map((m) => [m.id, m.name]));
  const matches = useTextSearch(mine.map((s) => listHaystack(state, s, today)));
  // 与 MCP scope_report 共用 shared/list-scope.ts 的判定；网页额外支持拼音
  const scope = { status: filter, category: cat === 'all' ? undefined : cat, method: pay === 'all' ? undefined : pay, words };
  const hit = (s: Subscription, skip?: ListFacet) => inListScope(state, s, today, scope, skip, matches);
  const match = (s: Subscription) => hit(s);
  const facet = <K extends string>(skip: ListFacet, key: (s: Subscription) => K) => {
    const n = new Map<string, number>();
    let all = 0;
    for (const s of mine) {
      if (!hit(s, skip)) continue;
      all++;
      n.set(key(s), (n.get(key(s)) ?? 0) + 1);
    }
    n.set('all', all);
    return n;
  };
  const statusN = facet('status', (s) => listStatus(viewOf(s), today));
  const catN = facet('cat', (s) => s.category);
  // 选某张资金卡时同时计入直刷与经通道扣到该卡的订阅，与筛选结果同口径
  const payN = (() => {
    const n = new Map<string, number>();
    let all = 0;
    for (const s of mine) {
      if (!hit(s, 'pay')) continue;
      all++;
      const vs = viewOf(s);
      const primary = listMethod(vs, today, state.methods);
      n.set(primary, (n.get(primary) ?? 0) + 1);
      const funding = listFundingMethod(vs, today, state.methods);
      if (funding && funding !== primary && listMatchesMethod(vs, today, funding, state.methods)) {
        n.set(funding, (n.get(funding) ?? 0) + 1);
      }
    }
    n.set('all', all);
    return n;
  })();
  // 按分类表的顺序（设置里可拖动调整）
  const cats = categories()
    .map((c) => c.name)
    .filter((c) => mine.some((s) => s.category === c));
  const dirty = filter !== 'all' || cat !== (category ?? 'all') || pay !== 'all' || !!q;
  const mo = (s: Subscription) => monthlyMine(state, s, today);
  const catOrder = categories().map((c) => c.name);
  const catRank = (s: Subscription) => {
    const i = catOrder.indexOf(s.category);
    return i < 0 ? catOrder.length : i;
  };
  // 金额列显示的是「当前生效价格」折算后的值，排序也用同一个数
  const amountOf = (s: Subscription) => {
    const vs = viewOf(s);
    const cur = currentPhase(vs, today);
    return toBase(state, currentPrice(vs, today), cur.currency);
  };
  // 排序时缺汇率（NaN）按 0 比较，与显示无关，保持原有顺序
  const n0 = (v: number) => (Number.isFinite(v) ? v : 0);
  // 先按升序比较，再按方向翻转；没有下次扣款的始终排在最后
  const asc = (a: Subscription, b: Subscription) => {
    if (sort === 'name') return a.name.localeCompare(b.name, locale());
    // 分类按设置里的顺序，同类里最贵的在前
    if (sort === 'category') return catRank(a) - catRank(b) || n0(mo(b)) - n0(mo(a)) || a.name.localeCompare(b.name, locale());
    if (sort === 'cost') return n0(mo(a)) - n0(mo(b)) || n0(toBase(state, a.price, a.currency)) - n0(toBase(state, b.price, b.currency));
    // 支付方式按设置里的顺序，未指定的排最后
    if (sort === 'method') {
      const rank = (s: Subscription) => {
        const i = state.methods.findIndex((m) => m.id === payOf(s));
        return i < 0 ? state.methods.length : i;
      };
      return rank(a) - rank(b) || a.name.localeCompare(b.name, locale());
    }
    // 金额按列里显示的那个数（当前阶段、下次扣款日的价格）折算成本位币，跨币种才比得准
    if (sort === 'amount') return n0(amountOf(a)) - n0(amountOf(b));
    if (sort === 'start') return a.start.localeCompare(b.start);
    const da = nextOf(a) ?? '';
    const db = nextOf(b) ?? '';
    return da.localeCompare(db);
  };
  const rows = mine.filter(match).sort((a, b) => {
    if (sort === 'next') {
      const na = nextOf(a);
      const nb = nextOf(b);
      if (!na || !nb) return na ? -1 : nb ? 1 : 0;
    }
    return dir === 'asc' ? asc(a, b) : asc(b, a);
  });
  const sum = sumTotals(rows.filter((s) => !isStopped(effectiveStatus(viewOf(s), today))).map((s) => monthlyTotal(state, s, today)));
  // 只按筛选范围识别报告，排序、视图及时间轴窗口不影响报告。
  const reportKey = JSON.stringify([category ?? null, filter, cat, pay, words.join(' ')]);
  const [reportPref] = usePref<string>('list-report', '');
  const reportVisible = dirty && rows.length > 0 && readReportPref(reportPref, reportKey)?.open;
  const reportScope = [
    cat !== 'all' && cat,
    filter !== 'all' && filter !== 'live' && FILTERS().find(([k]) => k === filter)?.[1],
    pay !== 'all' && (pay === 'none' ? t('list.unassigned') : methodName.get(pay)),
    q.trim() && t('scope.search', { query: q.trim().replace(/\s+/g, ' ') }),
  ]
    .filter(Boolean)
    .join('\n');

  const empty = mine.length === 0;

  return (
    <>
      <Toolbar
        title={category ?? t('list.title')}
        sub={
          empty || reportVisible
            ? undefined
            : t('list.summary', {
                count: rows.length,
                monthly: formatTotal(sum, base, { direction: -1, compact: true }),
                yearly: formatTotal(scaleTotal(sum, 12), base, { direction: -1, compact: true }),
              })
        }
      >
        {!empty && (
          <label className="tb-search">
            <Icon name="search" />
            <input
              type="search"
              value={q}
              placeholder={t('list.search')}
              aria-label={t('list.search')}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && q && (e.stopPropagation(), setQ(''))}
            />
            {q && (
              <IconButton type="button" className="tb-search-x" onClick={() => setQ('')} aria-label={t('common.clear')}>
                <Icon name="x" size={15} />
              </IconButton>
            )}
          </label>
        )}
        {/* 三种视图顶部一致；列表视图另可点表头排序，两处共用同一排序状态 */}
        {!empty && activeView !== 'perks' && (
          <SortControl
            value={sort}
            dir={dir}
            onSort={chooseSort}
            onDir={setDir}
            options={[
              { value: 'next', label: t('list.sort.next') },
              { value: 'cost', label: t('list.sort.cost') },
              { value: 'amount', label: t('list.sort.amount') },
              { value: 'name', label: t('list.sort.name') },
              { value: 'category', label: t('list.sort.category') },
              { value: 'method', label: t('list.sort.method') },
              { value: 'start', label: t('list.sort.start') },
            ]}
          />
        )}
        {!state.readonly && (
          <IconButton className="accent d-only page-add" onClick={onAdd} aria-label={t('list.add')}>
            <Icon name="plus" />
          </IconButton>
        )}
        {/* 视图切换固定在右上角最后一个，各页一致 */}
        {!empty && (
          <Seg
            small
            value={activeView}
            onChange={setView}
            options={[
              ['grid', t('list.view.grid')],
              ['list', t('list.view.list')],
              ['gantt', t('list.view.gantt')],
              ...(showPerksTab ? ([['perks', t('list.view.perks')]] as Array<[View, string]>) : []),
            ]}
          />
        )}
      </Toolbar>
      <div className="page fade-in">
        {!empty && activeView !== 'perks' && (
          <div className="facets">
            {dirty && (
              <button
                className="facet-clear"
                onClick={() => {
                  setFilter('all');
                  setCat(category ?? 'all');
                  setPay('all');
                  setQ('');
                }}
              >
                <Icon name="x" size={12} />
                {t('list.clear')}
              </button>
            )}
            <FacetRow
              label={t('list.facet.status')}
              value={filter}
              onChange={(v) => setFilter(v as Filter)}
              options={FILTERS().map(([k, l]) => ({ key: k, label: l, n: statusN.get(k) ?? 0 }))}
            />
            <FacetRow
              label={t('list.facet.category')}
              value={cat}
              onChange={setCat}
              options={[
                { key: 'all', label: t('list.all'), n: catN.get('all') ?? 0 },
                ...cats.map((c) => ({ key: c, label: c, icon: <CatIcon cat={c} size={13} active={cat === c} />, n: catN.get(c) ?? 0 })),
              ]}
            />
            <FacetRow
              label={t('list.facet.pay')}
              value={pay}
              onChange={setPay}
              options={[
                { key: 'all', label: t('list.all'), n: payN.get('all') ?? 0 },
                ...state.methods.map((m) => ({ key: m.id, label: m.name, icon: <MethodMark m={m} size={16} />, n: payN.get(m.id) ?? 0 })),
                { key: 'none', label: t('list.unassigned'), n: payN.get('none') ?? 0 },
              ]}
            />
          </div>
        )}
        {empty ? (
          <EmptyState kind="subscriptions" size="hero" title={t('list.empty')} />
        ) : (
          activeView !== 'perks' && rows.length === 0 && <EmptyState kind="search" size="md" body={t('list.empty')} />
        )}
        {activeView === 'perks' ? (
          <PerksView state={state} today={today} query={q} onOpen={onOpen} />
        ) : activeView === 'gantt' ? (
          rows.length > 0 && <Gantt rows={rows} state={state} today={today} onOpen={onOpen} />
        ) : activeView === 'grid' ? (
          <div className="sgrid">
            {rows.map((s) => {
              const vs = viewOf(s);
              const st = effectiveStatus(vs, today);
              const md = manualDue(vs, today);
              const n = nextOf(s);
              const d = n ? diffDays(today, n) : undefined;
              const cur = currentPhase(vs, today);
              const histEnd = isStopped(st)
                ? detailHistoryEnd(vs, today).date
                : (vs.end ?? (st === 'ending' && cur.bundleAvail?.ended && cur.bundleAvail.ended.kind !== 'undated' ? cur.bundleAvail.ended.date : undefined));
              // 不续订且已无扣款时按停止日算临近
              const left = d ?? (st === 'ending' && histEnd ? diffDays(today, histEnd) : undefined);
              const v = shown(vs);
              const curRoute = paymentRouteAt(cur, today);
              const m = state.methods.find((x) => x.id === curRoute.methodId);
              const via = curRoute.viaMethodId ? state.methods.find((x) => x.id === curRoute.viaMethodId) : undefined;
              const funding = state.methods.find((x) => x.id === listFundingMethod(vs, today, state.methods));
              const explicitStore = !!m && state.methods.filter((x) => x.kind === m.kind).length > 1;
              const region = subRegion(cur, m);
              const badges = cardBadges(state, s, today);
              const freeBundle = isFreeBundlePhase(cur);
              const parentInfo = cur.bundle?.parentId ? bundleSource(s, state.subscriptions, today) : undefined;
              const subText = freeBundle ? (parentInfo ? t('detail.bundle.withParent', { name: parentInfo.parent.name }) : undefined) : v.sub;
              const footText =
                st === 'lifetime'
                  ? s.start.slice(0, 7)
                  : !state.readonly && md?.state === 'overdue'
                    ? t('list.manualOverdue', { count: md.overdueDays })
                    : !state.readonly && md?.state === 'due'
                      ? t('list.manualDueToday')
                      : n && !isStopped(st)
                        ? nearDate(n, today)
                        : histEnd && isStopped(st)
                          ? cnDateAuto(histEnd, today)
                          : histEnd && st === 'ending'
                            ? t('list.serviceUntil', { date: cnDateAuto(histEnd, today) })
                            : freeBundle && followsParent(cur) && !isStopped(st)
                              ? t('list.bundle.followsParent')
                              : '';
              return (
                <button key={s.id} className={`scard st-${st}`} onClick={() => onOpen(s)}>
                  <CardGlow sub={s} />
                  <div className="sc-top">
                    <SubIcon sub={s} size={48} parent={parentInfo?.parent} />
                    <span className="sc-flags">
                      {/* 右上角：国旗始终锁定在最右侧；标签按优先级排在左侧，手机窄卡只露最优先的 1 个，其余折成 +N */}
                      {badges.length > 0 && (
                        <span className="sc-badges">
                          {badges.map((b) => b.node)}
                          {badges.length > 1 && (
                            <span
                              className="badge sc-more"
                              data-tip-instant=""
                              title={badges
                                .slice(1)
                                .map((b) => b.tip ?? b.label)
                                .join('\n')}
                            >
                              +{badges.length - 1}
                            </span>
                          )}
                        </span>
                      )}
                      {region && (
                        <span className="sc-region" title={regionLabel(region)}>
                          <FlagImg cc={region} />
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="sc-name">
                    <span>{s.name}</span>
                    {s.intro && s.intro.until > today && <Icon name="leaf" size={13} />}
                  </div>
                  <div className="sc-meta">
                    <CatChip cat={s.category} />
                    <PayBadge m={m} via={via} funding={funding} explicitName={explicitStore} />
                  </div>
                  <div className="sc-price-row">
                    <div className="sc-price">
                      {freeBundle ? (
                        <>
                          <span className="sc-included">{t('list.badge.included')}</span>
                          <span className="sc-per">/{perLabel({ cycle: displayCycle(cur, today) })}</span>
                        </>
                      ) : (
                        <>
                          <Amount plain value={v.value} ccy={v.ccy} />
                          <span className="sc-per">/{perLabel(cur)}</span>
                        </>
                      )}
                    </div>
                    {subText && <div className="sc-sub">{subText}</div>}
                  </div>
                  <div className="sc-foot">
                    <span className={left != null && left <= 3 ? 'soon' : ''}>{footText || '\u00a0'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="ltable-wrap">
            <div className="ltable" role="table">
              <div className="lt-row lt-head table-head" role="row">
                {(
                  [
                    ['name', t('list.col.name')],
                    ['category', t('list.col.category')],
                    ['method', t('list.col.method')],
                    ['amount', t('list.col.amount')],
                    ['cost', t('list.col.monthly')],
                    ['start', t('list.col.start')],
                    ['next', t('list.col.next')],
                  ] as Array<[Sort, string]>
                ).map(([k, l]) => (
                  // 每列都可排序；默认排序不显示箭头，悬停/聚焦渐显双向排序图标，激活后显示单支箭头
                  <button
                    key={k}
                    type="button"
                    className={`lt-sort ${marked(k) ? 'on' : ''}`}
                    onClick={() => toggleSort(k)}
                    aria-sort={sort === k ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    title={t(`list.sort.${k}`)}
                  >
                    {l}
                    <Icon name={marked(k) ? (dir === 'asc' ? 'arrow-up' : 'arrow-down') : 'updown'} size={12} className="lt-sort-ico" />
                  </button>
                ))}
              </div>
              {rows.map((s) => {
                const vs = viewOf(s);
                const st = effectiveStatus(vs, today);
                const md = manualDue(vs, today);
                const n = nextOf(s);
                const d = n ? diffDays(today, n) : undefined;
                const cur = currentPhase(vs, today);
                const histEnd = isStopped(st)
                  ? detailHistoryEnd(vs, today).date
                  : (vs.end ??
                    (st === 'ending' && cur.bundleAvail?.ended && cur.bundleAvail.ended.kind !== 'undated' ? cur.bundleAvail.ended.date : undefined));
                // 不续订且已无扣款时按停止日算临近
                const left = d ?? (st === 'ending' && histEnd ? diffDays(today, histEnd) : undefined);
                const up = upcomingPhase(vs, today);
                const priceCh = upcomingPriceChange(vs, today);
                const curRoute = paymentRouteAt(cur, today);
                const m = state.methods.find((x) => x.id === curRoute.methodId);
                const via = curRoute.viaMethodId ? state.methods.find((x) => x.id === curRoute.viaMethodId) : undefined;
                const funding = state.methods.find((x) => x.id === listFundingMethod(vs, today, state.methods));
                const explicitStore = !!m && state.methods.filter((x) => x.kind === m.kind).length > 1;
                const v = shown(vs);
                const live = !['lifetime', 'ended', 'terminated'].includes(st);
                const freeBundle = isFreeBundlePhase(cur);
                const parentInfo = cur.bundle?.parentId ? bundleSource(s, state.subscriptions, today) : undefined;
                return (
                  <button key={s.id} className={`lt-row st-${st}`} role="row" onClick={() => onOpen(s)}>
                    <span className="lt-name">
                      <SubIcon sub={s} size={28} parent={parentInfo?.parent} />
                      <span className="lt-title">
                        <span className="nm">
                          <b>{s.name}</b>
                          {s.intro && s.intro.until > today && <Icon name="leaf" size={13} />}
                          <RegionTag cc={subRegion(cur, m)} />
                          <SubBadges state={state} s={s} today={today} />
                        </span>
                        {/* 退款情况单独一行，窄屏不挤掉名称 */}
                        {!state.readonly && stopLabel(cur, today) && (
                          <small className="lt-stop" title={stopDescription(cur, today)}>
                            <StopText sub={cur} today={today} />
                          </small>
                        )}
                        {priceCh && priceCh.kind !== 'phase' && <PriceChangeNote ch={priceCh} />}
                        {up && <ChangeNote cur={cur} up={up} st={st} today={today} state={state} priceCh={priceCh?.kind === 'phase' ? priceCh : undefined} />}
                        <ParallelNote sub={vs} cur={cur} today={today} />
                      </span>
                    </span>
                    <span className="lt-cat">
                      <CatChip cat={s.category} />
                    </span>
                    <span className="lt-pay">
                      <PayBadge m={m} via={via} funding={funding} explicitName={explicitStore} />
                    </span>
                    <span className="lt-amt">
                      {freeBundle ? (
                        <>
                          <span>
                            {t('list.badge.included')}
                            <small>/{perLabel({ cycle: displayCycle(cur, today) })}</small>
                          </span>
                          {parentInfo && <small>{t('detail.bundle.withParent', { name: parentInfo.parent.name })}</small>}
                        </>
                      ) : (
                        <>
                          <span>
                            <Amount plain value={v.value} ccy={v.ccy} />
                            <small>/{perLabel(cur)}</small>
                          </span>
                          {money2 !== 'orig' && s.currency !== money2 && <small>{v.sub}</small>}
                        </>
                      )}
                    </span>
                    <span className="lt-mo">
                      {s.proxy ? (
                        <small>{t('list.notCounted')}</small>
                      ) : freeBundle ? (
                        '—'
                      ) : live ? (
                        cur.cycle.unit === 'month' && cur.cycle.every === 1 && v.ccy === base && Math.abs(mo(s) - v.value) < 0.005 ? (
                          <small>{t('list.monthlySame')}</small>
                        ) : (
                          money(mo(s), base, { compact: true })
                        )
                      ) : (
                        '—'
                      )}
                    </span>
                    <span className="lt-start">
                      {cnDate(s.start)}
                      <small>{s.start.slice(0, 4)}</small>
                    </span>
                    <span className={`lt-next ${left != null && left <= 3 ? 'soon' : ''}`}>
                      {st === 'lifetime' ? (
                        t('list.status.lifetime')
                      ) : isStopped(st) ? (
                        <>{tx('list.endedOn', { date: <small>{histEnd ? cnDateAuto(histEnd, today) : '—'}</small> })}</>
                      ) : !state.readonly && md?.state === 'overdue' ? (
                        <>
                          {cnDate(md.date)}
                          <small>{t('list.manualOverdue', { count: md.overdueDays })}</small>
                        </>
                      ) : !state.readonly && md?.state === 'due' ? (
                        <>
                          {cnDate(md.date)}
                          <small>{t('list.manualDueToday')}</small>
                        </>
                      ) : n ? (
                        <>
                          {cnDate(n)}
                          <small>{relDays(d!)}</small>
                        </>
                      ) : st === 'ending' && histEnd ? (
                        // 不续订、已无下次扣款时显示停止日（含当天的最后服务日），与网格卡片一致
                        <>{tx('list.serviceUntil', { date: <small>{cnDateAuto(histEnd, today)}</small> })}</>
                      ) : freeBundle && followsParent(cur) ? (
                        <small>{t('list.bundle.followsParent')}</small>
                      ) : (
                        '—'
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {dirty && activeView !== 'perks' && rows.length > 0 && (
          <ListReport
            key={reportKey}
            reportKey={reportKey}
            state={state}
            rows={rows}
            today={today}
            onOpen={onOpen}
            // 有搜索词时标题就是「DMIT 相关订阅」，订阅数在报告首卡里
            title={q.trim() ? reportScope : t('scope.selectionTitle', { scope: reportScope || FILTERS().find(([k]) => k === filter)![1], count: rows.length })}
          />
        )}
      </div>
    </>
  );
}

/** 换范围时重置本次生成动画；匹配服务端偏好时直接恢复报告及折叠状态。 */
function ListReport({
  reportKey,
  state,
  rows,
  today,
  onOpen,
  title,
}: {
  reportKey: string;
  state: AppState;
  rows: Subscription[];
  today: string;
  onOpen: (s: Subscription) => void;
  title: string;
}) {
  const [pref, setPref] = usePref<string>('list-report', '');
  const [animate, setAnimate] = useState(false);
  const saved = readReportPref(pref, reportKey);
  return (
    <div className="list-report">
      {saved ? (
        <ScopeReport
          report={scopeReport(state, rows, today)}
          state={state}
          today={today}
          onOpen={onOpen}
          title={title}
          animate={animate}
          open={saved.open}
          onToggle={() => {
            setAnimate(false);
            setPref(JSON.stringify({ key: reportKey, open: !saved.open }));
          }}
        />
      ) : (
        <button
          type="button"
          className="scope-trigger"
          onClick={() => {
            setAnimate(true);
            setPref(JSON.stringify({ key: reportKey, open: true }));
          }}
        >
          {t('scope.generate')}
        </button>
      )}
    </div>
  );
}

function readReportPref(pref: string, key: string): { key: string; open: boolean } | undefined {
  try {
    const value = JSON.parse(pref);
    if (value && value.key === key && typeof value.open === 'boolean') return value;
  } catch {
    // 未生成或旧偏好损坏时保留生成入口。
  }
}

/** 待生效变更的简短说明（卡片右上角标签）与完整说明（悬停提示），和 ChangeNote 同一口径 */
function changeSummary(cur: Subscription, up: Subscription, st: string, today: string, state: AppState, priceCh?: UpcomingPriceChange) {
  const when = nearDate(up.start, today);
  const curRoute = paymentRouteAt(cur, today);
  const upRoute = paymentRouteAt(up, up.start);
  const m = state.methods.find((x) => x.id === upRoute.methodId);
  const v = upRoute.viaMethodId ? state.methods.find((x) => x.id === upRoute.viaMethodId) : undefined;
  const f = upRoute.fundingMethodId ? state.methods.find((x) => x.id === upRoute.fundingMethodId) : undefined;
  const routeText = m
    ? v && f
      ? `${m.name} → ${v.name} → ${methodWithLast4(f)}`
      : f
        ? `${m.name} → ${methodWithLast4(f)}`
        : m.name
    : t('list.change.noMethod');
  const short = t(st === 'upcoming' ? 'list.change.starts' : 'list.change.from', { when });
  const curPrice = currentPrice(cur, today);
  const upPrice = priceAt(up, up.start);
  const delta = priceCh ? priceChangeDeltaText(priceCh) : undefined;
  const parts = [
    up.planned ? t('list.change.planned').trim() : '',
    short,
    up.region && up.region !== cur.region ? up.region : '',
    st === 'upcoming' || Math.abs(upPrice - curPrice) > 1e-9 || up.currency !== cur.currency ? `${money(upPrice, up.currency)}/${perLabel(up)}` : '',
    delta ?? '',
    !sameRoute(upRoute, curRoute) || st === 'upcoming' ? routeText : '',
  ].filter(Boolean);
  return { short, full: parts.join('\n') };
}

/** 换区后旧的那段还在付：卡片右上角只标「并行」，详细放在提示里 */
function parallelSummary(sub: Subscription, cur: Subscription, today: string): string {
  if (!sub.phases?.length) return '';
  return activePhases(sub, today)
    .filter((v) => v.start !== cur.start)
    .map((v) =>
      t('list.overlap.note', { what: v.region && v.region !== cur.region ? v.region : `${money(v.price, v.currency)}/${perLabel(v)}`, date: cnDate(v.end!) }),
    )
    .join('\n');
}

/** 待生效变更的一行提示：「10月27日起 🇺🇸 $9.99/月 支付方式」，未来才开始的订阅写「10月27日开始」 */
function ChangeNote({
  cur,
  up,
  st,
  today,
  state,
  priceCh,
}: {
  cur: Subscription;
  up: Subscription;
  st: string;
  today: string;
  state: AppState;
  priceCh?: UpcomingPriceChange;
}) {
  const when = nearDate(up.start, today);
  const curRoute = paymentRouteAt(cur, today);
  const upRoute = paymentRouteAt(up, up.start);
  const m = state.methods.find((x) => x.id === upRoute.methodId);
  const v = upRoute.viaMethodId ? state.methods.find((x) => x.id === upRoute.viaMethodId) : undefined;
  const f = upRoute.fundingMethodId ? state.methods.find((x) => x.id === upRoute.fundingMethodId) : undefined;
  const routeText = m
    ? v && f
      ? `${m.name} → ${v.name} → ${methodWithLast4(f)}`
      : f
        ? `${m.name} → ${methodWithLast4(f)}`
        : m.name
    : t('list.change.noMethod');
  const curPrice = currentPrice(cur, today);
  const upPrice = priceAt(up, up.start);
  const pctText = priceCh ? priceChangePctText(priceCh) : undefined;
  const pctBadge = pctText ? `(${pctText})` : undefined;
  const parts = [
    up.region && up.region !== cur.region ? up.region : '',
    st === 'upcoming' || Math.abs(upPrice - curPrice) > 1e-9 || up.currency !== cur.currency
      ? `${money(upPrice, up.currency, { compact: true })}/${perLabel(up)}`
      : '',
    pctBadge ?? '',
    !sameRoute(upRoute, curRoute) || st === 'upcoming' ? routeText : '',
  ].filter(Boolean);
  const cls = priceCh && priceCh.direction > 0 ? 'loss' : priceCh && priceCh.direction < 0 ? 'gain' : '';
  return (
    <div className="change-note" data-tip-instant={priceCh ? '' : undefined} title={priceCh ? priceChangeTooltip(priceCh) : undefined}>
      {priceCh && priceCh.direction > 0 ? (
        <TrendingUp size={12} className="loss" />
      ) : priceCh && priceCh.direction < 0 ? (
        <TrendingDown size={12} className="gain" />
      ) : (
        <Icon name="right" size={12} />
      )}
      <span className={cls}>
        {copyParts(up.planned ? t('list.change.planned') : '')}
        {t(st === 'upcoming' ? 'list.change.starts' : 'list.change.from', { when })}
        {copyParts(parts.length ? `\n${parts.join('\n')}` : '')}
      </span>
    </div>
  );
}

/** 同阶段即将调价或首期优惠到期的一行提示：与 ChangeNote 同一版式，悬停展示完整涨跌明细 */
function PriceChangeNote({ ch }: { ch: UpcomingPriceChange }) {
  const nextText = priceWithCycle(ch.nextPrice, ch.nextCurrency, ch.nextCycle);
  const pctText = priceChangePctText(ch);
  const pct = pctText ? ` (${pctText})` : '';
  const cls = ch.direction > 0 ? 'loss' : ch.direction < 0 ? 'gain' : '';
  return (
    <div className="change-note" data-tip-instant="" title={priceChangeTooltip(ch)}>
      {ch.direction > 0 ? (
        <TrendingUp size={12} className="loss" />
      ) : ch.direction < 0 ? (
        <TrendingDown size={12} className="gain" />
      ) : (
        <Icon name="right" size={12} />
      )}
      <span className={cls}>
        {t('list.priceChange.renewsAt', { price: nextText })}
        {pct}
      </span>
    </div>
  );
}

/** 换区后旧的那段还没到期、两边都在付钱：标出它是哪一段、用到哪天 */
function ParallelNote({ sub, cur, today }: { sub: Subscription; cur: Subscription; today: string }) {
  if (!sub.phases?.length) return null;
  const vs = activePhases(sub, today).filter((v) => v.start !== cur.start);
  if (!vs.length) return null;
  return (
    <div className="change-note parallel">
      <Icon name="copy" size={12} />
      <span>
        {copyParts(
          vs
            .map((v) =>
              t('list.overlap.note', {
                what: v.region && v.region !== cur.region ? v.region : `${money(v.price, v.currency)}/${perLabel(v)}`,
                date: cnDate(v.end!),
              }),
            )
            .join('\n'),
        )}
      </span>
    </div>
  );
}

/** 只在代付仍有待收时显示状态角标。 */
function ProxyBadge({ state, s, today }: { state: AppState; s: Subscription; today: string }) {
  const n = proxyOwed(state, s, today);
  const name = s.proxy?.forName;
  if (!n) return null;
  const key = `list.proxyBadge.owed${name ? 'For' : ''}`;
  return (
    <span className="badge orange" title={s.proxy?.note}>
      {t(key, { count: n, name })}
    </span>
  );
}

/**
 * 卡片顶部的背景渐变：取图标里的两三种主色铺开，再用蒙版向下淡出
 * （白底图标模糊后只剩一片白，所以不直接铺图片）。方向、颜色顺序、中间色位置和淡出深度
 * 由订阅 id 决定：每张卡各不相同，同一张卡每次一样。
 * 域名类用注册商图标（默认 Cloudflare）；取不到颜色时退回分类色的单色光晕
 */
function CardGlow({ sub }: { sub: Subscription }) {
  const src = isDomainCat(sub.category) ? base(registrarIcon(sub.icon)) : sub.icon?.startsWith('/') ? sub.icon : subImage(sub);
  const palette = useIconPalette(src);
  if (!palette) return <div className="sc-glow" style={{ '--glow': catColor(sub.category) } as Record<string, string>} />;
  let h = 0;
  for (const ch of sub.id) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  const shift = (h >>> 8) % palette.length;
  const [g1, g2 = g1, g3 = g2] = [...palette.slice(shift), ...palette.slice(0, shift)];
  // 方向避开接近竖直的角度：竖直铺色会被蒙版吃掉，只剩一种颜色
  const angle = 30 + (h % 120) + (h & 0x10000 ? 180 : 0);
  const style = { '--g1': g1, '--g2': g2, '--g3': g3, '--ga': `${angle}deg`, '--gm': `${30 + ((h >>> 12) % 41)}%`, '--gf': `${62 + ((h >>> 20) % 21)}%` };
  return <div className="sc-glow mesh" style={style as Record<string, string>} />;
}

/** 卡片与列表视图共用的状态徽章（试用、买断、即将到期、暂停、已结束、被停用）；未开始、合租、代付由 SubBadges 统一判定 */
function StatusBadges({ st }: { st: string }) {
  return (
    <>
      {st === 'trial' && <span className="badge green">{t('list.status.trialShort')}</span>}
      {st === 'lifetime' && (
        <span className="badge green icon-text">
          <Icon name="infinity" size={12} />
          {t('list.status.lifetime')}
        </span>
      )}
      {st === 'ending' && <span className="badge orange">{t('list.status.ending')}</span>}
      {st === 'paused' && <span className="badge">{t('list.status.pausedShort')}</span>}
      {st === 'ended' && <span className="badge">{t('list.status.ended')}</span>}
      {st === 'terminated' && <span className="badge red">{t('list.status.terminated')}</span>}
    </>
  );
}

/** 汇总关联子订阅与未开通成子订阅的在用附带权益，卡片与列表行共用 */
function linkedBenefits(s: Subscription, subs: Subscription[], today: string) {
  const kids = childrenOf(s.id, subs, today);
  const kidIds = new Set(kids.map((k) => k.sub.id));
  const perks = perksOf(s).filter((pk) => {
    if (pk.linkedSubId && kidIds.has(pk.linkedSubId)) return false;
    const pst = perkStatus(s, pk, today);
    return pst === 'active' || pst === 'paused';
  });
  return { kids, perks, count: kids.length + perks.length };
}

/** 关联权益悬停提示：分列关联订阅与附带权益名称 */
function benefitsTitle(kids: ReturnType<typeof childrenOf>, perks: Perk[]): string {
  const blocks: string[] = [];
  if (kids.length) blocks.push(`${t('detail.bundle.title', { count: kids.length })}\n${kids.map((k) => k.sub.name).join('\n')}`);
  if (perks.length) blocks.push(`${t('detail.perk.title', { count: perks.length })}\n${perks.map((p) => p.name).join('\n')}`);
  return blocks.join('\n\n');
}

/** Both list layouts use the same relationship and upcoming-state rules. */
function SubBadges({ state, s, today, children }: { state: AppState; s: Subscription; today: string; children?: React.ReactNode }) {
  const subs = state.subscriptions ?? [];
  const vs = bundleView(s, subs);
  const st = effectiveStatus(vs, today);
  const cur = currentPhase(vs, today);
  const md = manualDue(vs, today);
  const up = upcomingPhase(vs, today);
  const freeBundle = isFreeBundlePhase(cur);
  const benefits = linkedBenefits(s, subs, today);
  return (
    <>
      {st === 'upcoming' && !up && <span className="badge blue">{t('list.status.upcoming')}</span>}
      <StatusBadges st={st} />
      {!state.readonly && md?.state === 'overdue' ? (
        <span className="badge orange">{t('list.status.manualOverdue', { count: md.overdueDays })}</span>
      ) : !state.readonly && md?.state === 'due' ? (
        <span className="badge orange">{t('list.status.manualDueToday')}</span>
      ) : isManual(cur) && !isStopped(st) ? (
        <span className="badge">{t('list.badge.manual')}</span>
      ) : null}
      {children}
      {freeBundle && <span className="badge blue">{t('list.badge.included')}</span>}
      {!freeBundle && cur.bundle?.parentId && <span className="badge">{t('list.badge.addon')}</span>}
      {benefits.count > 0 && (
        <span className="badge icon-text" data-tip-instant="" title={benefitsTitle(benefits.kids, benefits.perks)}>
          <Tag size={11} />+{benefits.count}
        </span>
      )}
      {s.share?.role === 'owner' && s.share.members.length > 0 && <span className="badge blue">{t('list.badge.share')}</span>}
      {s.share?.role === 'member' && <span className="badge blue">{t('list.badge.joined')}</span>}
      {s.proxy && <ProxyBadge state={state} s={s} today={today} />}
    </>
  );
}

/**
 * 订阅卡片右上角标签按决策重要度排成 5 档：
 * 1. 当前生命周期状态（被停用 / 已退订 / 不续订 / 暂停 / 试用 / 买断 / 未开始）
 * 2. 待生效变动（将调价或换方案 > 并行）
 * 3. 停用退款明细
 * 4. 共享或套餐角色（合租 / 拼车 > 含在套餐 / 附加）
 * 5. 关联权益数（子订阅 + 在用附带权益，放最后避免与窄卡折叠计数「+N」相邻撞车）
 */
function cardBadges(state: AppState, s: Subscription, today: string): Array<{ key: string; label: string; tip?: string; node: React.ReactNode }> {
  const subs = state.subscriptions ?? [];
  const vs = bundleView(s, subs);
  const st = effectiveStatus(vs, today);
  const cur = currentPhase(vs, today);
  const md = manualDue(vs, today);
  const up = upcomingPhase(vs, today);
  const priceCh = upcomingPriceChange(vs, today);
  const freeBundle = isFreeBundlePhase(cur);
  const benefits = linkedBenefits(s, subs, today);
  const out: Array<{ key: string; label: string; tip?: string; node: React.ReactNode }> = [];

  if (!state.readonly && md?.state === 'overdue') {
    const label = t('list.status.manualOverdue', { count: md.overdueDays });
    out.push({
      key: 'manual-due',
      label,
      node: (
        <span key="manual-due" className="badge orange">
          {label}
        </span>
      ),
    });
  } else if (!state.readonly && md?.state === 'due') {
    const label = t('list.status.manualDueToday');
    out.push({
      key: 'manual-due',
      label,
      node: (
        <span key="manual-due" className="badge orange">
          {label}
        </span>
      ),
    });
  }

  if (st === 'terminated') {
    const label = t('list.status.terminated');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge red">
          {label}
        </span>
      ),
    });
  } else if (st === 'ended') {
    const label = t('list.status.ended');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge">
          {label}
        </span>
      ),
    });
  } else if (st === 'ending') {
    const label = t('list.status.ending');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge orange">
          {label}
        </span>
      ),
    });
  } else if (st === 'paused') {
    const label = t('list.status.pausedShort');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge">
          {label}
        </span>
      ),
    });
  } else if (st === 'trial') {
    const label = t('list.status.trialShort');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge green">
          {label}
        </span>
      ),
    });
  } else if (st === 'lifetime') {
    const label = t('list.status.lifetime');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge green icon-text">
          <Icon name="infinity" size={12} />
          {label}
        </span>
      ),
    });
  } else if (st === 'upcoming' && !up) {
    const label = t('list.status.upcoming');
    out.push({
      key: 'st',
      label,
      node: (
        <span key="st" className="badge blue">
          {label}
        </span>
      ),
    });
  }

  const manualUrgent = !state.readonly && (md?.state === 'overdue' || md?.state === 'due');
  if (isManual(cur) && !isStopped(st) && !manualUrgent) {
    const label = t('list.badge.manual');
    out.push({
      key: 'manual',
      label,
      node: (
        <span key="manual" className="badge">
          {label}
        </span>
      ),
    });
  }

  const pushPriceBadge = (ch: UpcomingPriceChange) => {
    const label = priceWithCycle(ch.nextPrice, ch.nextCurrency, ch.nextCycle, true);
    const tip = priceChangeTooltip(ch);
    const tone = ch.direction > 0 ? 'loss' : ch.direction < 0 ? 'gain' : 'blue';
    out.push({
      key: 'price-change',
      label,
      tip,
      node: (
        <span key="price-change" className={`badge ${tone} icon-text`} data-tip-instant="" title={tip}>
          {ch.direction > 0 ? <TrendingUp size={11} /> : ch.direction < 0 ? <TrendingDown size={11} /> : null}
          {label}
        </span>
      ),
    });
  };

  if (priceCh && priceCh.kind !== 'phase') {
    pushPriceBadge(priceCh);
  }

  if (up) {
    const purePricePhase =
      st !== 'upcoming' &&
      !up.planned &&
      priceCh?.kind === 'phase' &&
      priceCh.direction !== 0 &&
      up.methodId === cur.methodId &&
      up.region === cur.region &&
      up.currency === cur.currency &&
      sameRoute(paymentRouteAt(up, up.start), paymentRouteAt(cur, today));
    if (purePricePhase && priceCh) {
      pushPriceBadge(priceCh);
    } else {
      const phasePriceCh = priceCh?.kind === 'phase' ? priceCh : undefined;
      const ch = changeSummary(cur, up, st, today, state, phasePriceCh);
      const tone = !up.planned && phasePriceCh && phasePriceCh.direction !== 0 ? (phasePriceCh.direction > 0 ? 'loss' : 'gain') : 'blue';
      out.push({
        key: 'up',
        label: ch.short,
        tip: ch.full,
        node: (
          <span key="up" className={`badge ${tone}`} data-tip-instant="" title={ch.full}>
            {ch.short}
          </span>
        ),
      });
    }
  }
  const parallel = parallelSummary(vs, cur, today);
  if (parallel) {
    const label = t('list.badge.parallel');
    out.push({
      key: 'parallel',
      label,
      tip: parallel,
      node: (
        <span key="parallel" className="badge" title={parallel}>
          {label}
        </span>
      ),
    });
  }

  const stop = stopLabel(cur, today);
  if (stop) {
    out.push({
      key: 'stop',
      label: stop,
      node: <StopBadge key="stop" sub={vs} today={today} />,
    });
  }

  if (s.share?.role === 'owner' && s.share.members.length > 0) {
    const label = t('list.badge.share');
    out.push({
      key: 'share',
      label,
      node: (
        <span key="share" className="badge blue">
          {label}
        </span>
      ),
    });
  } else if (s.share?.role === 'member') {
    const label = t('list.badge.joined');
    out.push({
      key: 'share',
      label,
      node: (
        <span key="share" className="badge blue">
          {label}
        </span>
      ),
    });
  }
  if (freeBundle) {
    const label = t('list.badge.included');
    out.push({
      key: 'bundle',
      label,
      node: (
        <span key="bundle" className="badge blue">
          {label}
        </span>
      ),
    });
  } else if (cur.bundle?.parentId) {
    const label = t('list.badge.addon');
    out.push({
      key: 'bundle',
      label,
      node: (
        <span key="bundle" className="badge">
          {label}
        </span>
      ),
    });
  }

  if (benefits.count > 0) {
    const label = `+${benefits.count}`;
    const tip = benefitsTitle(benefits.kids, benefits.perks);
    out.push({
      key: 'kids',
      label,
      tip,
      node: (
        <span key="kids" className="badge" data-tip-instant="" title={tip}>
          <span className="icon-text">
            <Tag size={11} />
            {label}
          </span>
        </span>
      ),
    });
  }

  return out;
}
