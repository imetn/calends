import { useSnapshotRender } from '../snapshot-render.tsx';
import { PluginSlot } from '../plugins/CardSpecRenderer.tsx';
import type { SectionDef, SectionProps } from '../registry.ts';
import { chargeTotal, chargesTotal, formatTotal, scaleTotal, totalDifference, totalNote, totalRatio } from '../../../shared/fx-total.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { CopyImageButton } from '../components/CopyImageButton.tsx';
import { copyParts } from '../components/copy.tsx';
import { base as appPath } from '../base.ts';
import { type CSSProperties, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  activePhases,
  addDays,
  addMonths,
  currentPhase,
  cycleLabel,
  diffDays,
  perLabel,
  runwaysFor,
  totals,
  type Charge,
  chargeMethodId,
} from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { isStoredBalancePool, methodLabel, paymentRouteAt, routeUsesMethod, subPocketsOf, terminalFundingId } from '../../../shared/payment-chain.ts';
import { moneyTick, flow, cnDate, cnDateAuto, money, monthLabel, nearDate } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { chargeBaseOrNaN, chargeValue } from '../../../shared/fx.ts';
import { contributionOn, insights, isSpendingPeriod, spendingFocus, spendingMonths, SPENDING_PERIODS, type SpendingPeriod } from '../../../shared/metrics.ts';
import { RenewalBreakdown } from '../components/RenewalBreakdown.tsx';
import type { AppState, PaymentMethod, Subscription } from '../../../shared/types.ts';
import { Activity, packCircles, type Bucket } from '../components/charts.tsx';
import { Timeline, type TimelineGroup } from '../components/Timeline.tsx';
import { TailName } from '../components/TailName.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { MetricCards, Metric, IconButton, CardTitle, Toolbar } from '../components/ui.tsx';
import { Seg } from '../components/inputs.tsx';
import { Picker } from '../components/Picker.tsx';
import { CatIcon, MethodMark, SubIcon } from '../components/marks.tsx';
import { TipTable } from '../components/overlays.tsx';
import { Icon } from '../components/icons.tsx';
import { allCharges, catColor, sortValue, sumBaseOrNaN, firstStart } from '../derive.ts';
import { useMoneyPair } from '../components/MoneyPair.tsx';
import { ChartColumnStacked, Layers, Waves } from '../components/ui-icons.tsx';
import { usePref } from '../prefs.ts';

type Scale = 'month' | 'year';
const PROJ = '__proj';

/** 「近期扣款」与「钱包」两栏是一个整体 */
function DueAndWallet({ state, today, onOpen }: SectionProps) {
  return (
    <div className="grid g-2">
      <DueSoon state={state} today={today} onOpen={onOpen} />
      <WalletBrief state={state} today={today} />
    </div>
  );
}

export const OVERVIEW_SECTIONS: SectionDef[] = [
  { slot: 'overview.section', order: 10, component: Statement },
  { slot: 'overview.section', order: 20, component: ChargeTimeline },
  { slot: 'overview.section', order: 30, component: Spending },
  { slot: 'overview.section', order: 40, component: DueAndWallet },
  { slot: 'overview.section', order: 50, component: Tips },
];

export function Overview({
  state,
  today,
  onOpen,
  onAdd,
  sections,
}: {
  state: AppState;
  today: string;
  onOpen: (s: Subscription) => void;
  onAdd: () => void;
  sections: SectionDef[];
}) {
  const empty = state.subscriptions.length === 0 && state.methods.length === 0;
  return (
    <>
      <Toolbar title={t('overview.title')}>
        {!state.readonly && (
          <button className="btn primary d-only page-add" onClick={onAdd}>
            <Icon name="plus" /> {t('overview.add')}
          </button>
        )}
      </Toolbar>
      {empty ? (
        <div className="page fade-in">
          <EmptyState kind="overview" size="hero" title={t('overview.spending.empty')} />
        </div>
      ) : (
        <div className="page fade-in stack" style={{ gap: 20 }}>
          {sections.map(({ order, component: Section }) => (
            <Section key={order} state={state} today={today} onOpen={onOpen} />
          ))}
          <PluginSlot slot="overview.card" state={state} today={today} />
        </div>
      )}
    </>
  );
}

/** 扣款时间线：今天居中，左右滑动看前后的扣款 */
function ChargeTimeline({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const base = state.settings.baseCurrency;
  const past30 = useMemo(() => {
    // 缺汇率的一笔让合计为 NaN（显示「—」），不当作 0
    return chargesTotal(state, allCharges(state, addDays(today, -29), today, today));
  }, [state, today]);
  // 时间线按需加载：拖到哪段算哪段
  const load = useCallback(
    (from: string, to: string) => {
      const map = new Map<string, TimelineGroup>();
      const byDay = new Map<string, Charge[]>();
      // 扣款失败没有动钱，不画成一笔 ¥0
      for (const c of allCharges(state, from, to, today)) {
        if (c.kind === 'failed') continue;
        const g = map.get(c.date) ?? { date: c.date, items: [] };
        const real = state.subscriptions.find((x) => x.id === c.sub.id) ?? c.sub;
        g.items.push({
          key: `${c.sub.id}-${c.date}-${g.items.length}`,
          icon: <SubIcon sub={c.sub} size={30} />,
          name: c.sub.name,
          amount: flow(-c.amount, c.currency),
          kind: c.kind,
          value: chargeTotal(state, c).value,
          onClick: () => onOpen(real),
        });
        map.set(c.date, g);
        byDay.set(c.date, byDay.get(c.date)?.concat(c) ?? [c]);
      }
      // 当天合计：缺汇率时带「不完整」标记，不当作 0
      for (const g of map.values()) g.total = formatTotal(chargesTotal(state, byDay.get(g.date)!), base, { direction: -1 });
      return [...map.values()];
    },
    [state, today, onOpen, base],
  );
  return (
    <section className="card copy-card" data-copy-card>
      <div className="row tl-head" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <CardTitle className="sec-title">{t('overview.timeline.title')}</CardTitle>
        <div className="copy-tools">
          <CopyImageButton hover />
          <span className="sec-sub" style={{ marginTop: 0 }}>
            {copyParts(t('overview.timeline.past', { amount: formatTotal(past30, base, { direction: -1, compact: true }) }))}
          </span>
        </div>
      </div>
      <Timeline load={load} today={today} start={firstStart(state, today)} />
    </section>
  );
}

/** 主图：每月 / 每年花了多少，按分类堆叠 */
function Spending({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const base = state.settings.baseCurrency;
  const [scale, setScale] = useState<Scale>('month');
  // 柱状 / 河流：同一组区间与分类筛选，只换画法；不记偏好
  const [view, setView] = useState<'bars' | 'stream'>('bars');
  // 河流图高亮的分类：指针下的层，或悬停的分类图例
  const [hot, setHot] = useState<string>();
  // 时间范围随账本同步，换设备也保留；账本没有去年的扣款时不提供「去年」
  const [saved, setPeriod] = usePref<SpendingPeriod>('overview-period', 'extended', isSpendingPeriod);
  const hasLastYear = useMemo(() => {
    const year = Number(today.slice(0, 4)) - 1;
    return allCharges(state, `${year}-01-01`, `${year}-12-31`, today).some((c) => c.amount !== 0);
  }, [state, today]);
  const period = saved === 'lastYear' && !hasLastYear ? 'extended' : saved;
  // 图例筛选：空 = 全部；点分类先单选，再点其他分类多选，全选或全取消回到全部
  const [picked, setPicked] = useState<string[]>([]);
  const [selKey, setSelKey] = useState<string | undefined>();
  const first = firstStart(state, today);

  const ranges = useMemo(() => {
    const out: Array<{ key: string; label: string; yearLabel?: string; from: string; to: string }> = [];
    if (scale === 'month') {
      // 带不带年份由柱状图按实际显示的标签决定（见 spendingYearMark）
      for (const m of spendingMonths(today, period)) {
        out.push({
          key: m.slice(0, 7),
          label: monthLabel(m.slice(0, 7), { year: false }),
          yearLabel: t('overview.axis.yearMonth', { yy: m.slice(2, 4), m: Number(m.slice(5, 7)), mon: monthLabel(m.slice(0, 7), { year: false }) }),
          from: m,
          to: addDays(addMonths(m, 1), -1),
        });
      }
    } else {
      for (let yy = Number(first.slice(0, 4)); yy <= Number(today.slice(0, 4)) + 1; yy++)
        out.push({ key: String(yy), label: String(yy), from: `${yy}-01-01`, to: `${yy}-12-31` });
    }
    return out;
  }, [scale, period, today, first]);

  const allCs = useMemo(() => allRanges(state, ranges, today).flatMap((r) => r.cs), [state, ranges, today]);
  // 换窗口后，新窗口里没有扣款的分类没有图例可点，不能留着把图筛空；剩下的恰好全选时回到全部
  const active = useMemo(() => {
    const present = new Set(allCs.map((c) => c.sub.category));
    const kept = picked.filter((k) => present.has(k));
    return kept.length >= present.size ? [] : kept;
  }, [picked, allCs]);
  // 失效的选择直接清掉，否则切回原窗口时筛选会自己复活
  useEffect(() => {
    if (active.length !== picked.length) setPicked(active);
  }, [active, picked]);
  const data = useMemo(
    () =>
      ranges.map((r) => {
        const cs = allCharges(state, r.from, r.to, today).filter((c) => !active.length || active.includes(c.sub.category));
        return { r, cs };
      }),
    [state, ranges, active, today],
  );

  const curKey = scale === 'month' ? today.slice(0, 7) : today.slice(0, 4);
  // 河流图按分类分层（本月待扣不单列，归回各自分类）
  const streamColor = (k: string) => catColor(k, 8);
  const streamCols = useMemo(
    () =>
      view === 'stream'
        ? data.map(({ cs }) => {
            const m = new Map<string, number>();
            for (const c of cs) m.set(c.sub.category, (m.get(c.sub.category) ?? 0) + chargeValue(state, c));
            return m;
          })
        : undefined,
    [view, data, state],
  );
  // 柱高用缺汇率按 0 的值（图表几何必须是有限数）；提示框里显示的金额用缺汇率为 NaN 的值，显示「—」
  const buckets: Bucket[] = data.map(({ r, cs }) => {
    const parts = new Map<string, number>();
    for (const c of cs) {
      const k = c.projected && r.key === curKey ? PROJ : c.sub.category;
      parts.set(k, (parts.get(k) ?? 0) + chargeValue(state, c));
    }
    const arr = [...parts.entries()].map(([k, v]) => ({ k, v })).sort((a, b) => (a.k === PROJ ? 1 : b.k === PROJ ? -1 : b.v - a.v));
    return {
      key: r.key,
      label: r.label,
      yearLabel: r.yearLabel,
      parts: arr,
      total: arr.reduce((a, p) => a + p.v, 0),
      future: r.key > curKey,
      current: r.key === curKey,
    };
  });

  const sel =
    selKey && buckets.some((b) => b.key === selKey)
      ? selKey
      : spendingFocus(
          buckets.map((b) => b.key),
          curKey,
        );
  const selData = data.find((d) => d.r.key === sel);
  const selPart = chargesTotal(state, selData?.cs ?? []);
  const selTotal = selPart.value;
  const selPaid = selData
    ? sumBaseOrNaN(
        state,
        selData.cs.filter((c) => !c.projected),
      )
    : 0;
  const bySub = new Map<string, { sub: Subscription; v: number; n: number; proj: boolean }>();
  for (const c of selData?.cs ?? []) {
    const e = bySub.get(c.sub.id) ?? { sub: c.sub, v: 0, n: 0, proj: true };
    e.v += chargeBaseOrNaN(state, c);
    e.n++;
    e.proj = e.proj && c.projected;
    bySub.set(c.sub.id, e);
  }
  const items = [...bySub.values()].sort((a, b) => sortValue(b.v) - sortValue(a.v));

  // 图例：所选区间（全部柱子）里各分类的合计
  const catTotals = new Map<string, number>();
  for (const c of allCs) catTotals.set(c.sub.category, (catTotals.get(c.sub.category) ?? 0) + chargeBaseOrNaN(state, c));
  const cats = [...catTotals.entries()].sort((a, b) => sortValue(b[1]) - sortValue(a[1]));
  const pick = (k: string) => {
    const next = active.includes(k) ? active.filter((x) => x !== k) : [...active, k];
    setPicked(next.length >= cats.length ? [] : next);
  };
  const selLabel = scale === 'month' ? monthLabel(sel) : t('overview.spending.year', { year: sel });
  const isFuture = sel > curKey;
  const edge = (r?: { key: string; label: string }) => (r ? (scale === 'month' ? monthLabel(r.key) : r.label) : '');
  const rangeLabel = t('overview.spending.range', { from: edge(ranges[0]), to: edge(ranges[ranges.length - 1]) });

  return (
    <div className="card copy-card" data-copy-card style={{ padding: '22px 24px 20px' }}>
      <div className="ov-head">
        <div>
          {/* 「浅色为预计」并入说明，标题下不再单列一行 */}
          <CardTitle as="h3" className="sec-title" hint={`${t('report.cash.fullPaidHint')}\n${totalNote(selPart) || t('overview.spending.sub')}`}>
            {t('overview.spending.title')}
          </CardTitle>
          <div className="sec-sub">{rangeLabel}</div>
        </div>
        <div className="copy-controls">
          <CopyImageButton hover />
          {scale === 'month' && (
            <Picker
              variant="btn"
              value={period}
              search={false}
              ariaLabel={t('overview.spending.period.label')}
              onChange={(v) => {
                setPeriod(v);
                setSelKey(undefined);
              }}
              options={SPENDING_PERIODS.filter((v) => v !== 'lastYear' || hasLastYear).map((v) => ({ value: v, label: t(`overview.spending.period.${v}`) }))}
            />
          )}
          <Seg
            value={scale}
            onChange={(v) => {
              setScale(v);
              setSelKey(undefined);
            }}
            options={[
              ['month', t('overview.spending.month')],
              ['year', t('overview.spending.yearly')],
            ]}
          />
          <Seg
            value={view}
            onChange={setView}
            options={[
              [
                'bars',
                <span key="bars" className="seg-icon" role="img" aria-label={t('overview.spending.view.bars')}>
                  <ChartColumnStacked size={14} />
                </span>,
              ],
              [
                'stream',
                <span key="stream" className="seg-icon" role="img" aria-label={t('overview.spending.view.stream')}>
                  <Waves size={14} />
                </span>,
              ],
            ]}
          />
        </div>
      </div>

      <Activity
        buckets={buckets}
        color={(k) => (k === PROJ ? 'pending' : 'var(--chart-ink)')}
        selected={selKey ? sel : undefined}
        current={sel}
        onSelect={(k) => setSelKey(k === selKey ? undefined : k)}
        fmt={(v) => moneyTick(v, base)}
        stream={streamCols && { cols: streamCols, color: streamColor }}
        hot={streamCols ? hot : undefined}
        onHot={setHot}
        tip={(b, lit) => {
          const at = data.findIndex((d) => d.r.key === b.key);
          const cs = data[at]?.cs ?? [];
          const total = chargesTotal(state, cs);
          // 河流图的层含本月待扣，表里按同样的分类列出；柱状图的待扣单独一段，不进表
          const col = streamCols?.[at];
          const parts = col ? [...col.entries()].map(([k, v]) => ({ k, v })).sort((a, b) => b.v - a.v) : b.parts.filter((p) => p.k !== PROJ);
          // 前五名之外的层被指着时，也补进表里
          const shown = parts.slice(0, 5);
          if (lit && !shown.some((p) => p.k === lit)) shown.push(...parts.filter((p) => p.k === lit));
          return (
            <TipTable
              head={[b.yearLabel ?? b.label, formatTotal(total, base, { direction: -1, compact: true })]}
              rows={shown.map((p) => {
                const part = chargesTotal(
                  state,
                  cs.filter((c) => c.sub.category === p.k),
                );
                // 缺汇率时占比不可信，不写
                const ratio = totalRatio(part, total);
                return {
                  key: p.k,
                  label: p.k,
                  value: formatTotal(part, base, { direction: -1, compact: true }),
                  share: Number.isFinite(ratio) && total.value > 0 ? `${Math.round(ratio * 100)}%` : undefined,
                  color: streamCols ? streamColor(p.k) : undefined,
                  hot: lit === p.k,
                };
              })}
            />
          );
        }}
      />

      <div className="legend-chips">
        <button data-snapshot-keep className={`lc ${active.length ? 'off' : ''}`} aria-pressed={!active.length} onClick={() => setPicked([])}>
          <Layers size={13} />
          {t('list.all')}
          <b>{formatTotal(chargesTotal(state, allCs), base, { direction: -1, compact: true })}</b>
        </button>
        {cats.map(([k]) => (
          <button
            key={k}
            data-snapshot-keep
            className={`lc ${active.length && !active.includes(k) ? 'off' : ''}`}
            aria-pressed={active.includes(k)}
            onClick={() => pick(k)}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setHot(k)}
            onPointerLeave={() => setHot(undefined)}
          >
            <CatIcon cat={k} size={13} />
            {k}
            <b>
              {formatTotal(
                chargesTotal(
                  state,
                  allCs.filter((c) => c.sub.category === k),
                ),
                base,
                { direction: -1, compact: true },
              )}
            </b>
          </button>
        ))}
      </div>

      <div className="sel-box">
        <div>
          <h4>
            {selLabel}
            {copyParts(isFuture ? t('overview.spending.projected') : sel === curKey ? t('overview.spending.inProgress') : '')}
          </h4>
          <div className="big">
            <FxAmount total={selPart} direction={-1} ccy={base} />
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-1)', marginTop: 2 }}>
            {t('overview.n.subs', { count: items.length })} <span className="copy-gap" aria-hidden="true" />{' '}
            {t('overview.n.charges', { count: selData?.cs.length ?? 0 })}
            {copyParts(sel === curKey && selTotal > selPaid ? t('overview.spending.paid', { amount: flow(-selPaid, base, { compact: true }) }) : '')}
          </div>
        </div>
        <div className="sel-items" data-snapshot-list=".sel-item" data-snapshot-total={items.length}>
          {items.length === 0 && (
            <span className="muted" style={{ fontSize: 'var(--fs-2)' }}>
              {t('overview.spending.empty')}
            </span>
          )}
          {items.slice(0, 12).map((e) => (
            <button key={e.sub.id} className="sel-item" data-snapshot-keep onClick={() => onOpen(e.sub)}>
              <SubIcon sub={e.sub} size={22} />
              <TailName className="si-name" style={{ opacity: e.proj && !isFuture ? 0.6 : 1 }} name={e.sub.name} after={e.n > 1 ? ` ×${e.n}` : ''} />
              <b>
                {formatTotal(
                  chargesTotal(
                    state,
                    (selData?.cs ?? []).filter((c) => c.sub.id === e.sub.id),
                  ),
                  base,
                  { direction: -1, compact: true },
                )}
              </b>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function allRanges(state: AppState, ranges: Array<{ from: string; to: string }>, today: string): Array<{ cs: Charge[] }> {
  if (!ranges.length) return [];
  return [{ cs: allCharges(state, ranges[0].from, ranges[ranges.length - 1].to, today) }];
}

/** 即将扣款：接下来 30 天 */
function DueSoon({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  // 大字 / 小字金额跟随显示货币设置
  const pair = useMoneyPair(state);
  const base = state.settings.baseCurrency;
  const cs = allCharges(state, addDays(today, 1), addDays(today, 30), today).filter(
    (c) => c.amount > 0 && c.kind !== 'refund' && c.kind !== 'failed' && !c.paidOn,
  );
  const total = chargesTotal(state, cs);
  const groups: Array<['thisWeek' | 'later', Charge[]]> = [
    ['thisWeek', cs.filter((c) => diffDays(today, c.date) <= 6).slice(0, 10)],
    ['later', cs.filter((c) => diffDays(today, c.date) > 6).slice(0, 6)],
  ];
  const sizes = groups.map(([, l]) => l.length).filter((n) => n > 0);
  const [fit, setFit] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // 桌面上不撑高网格，高度跟钱包走；按剩下的空间显示完整条目，分组标题也算进去。
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const desktop = matchMedia('(min-width: 681px)');
    const measure = () => {
      if (!desktop.matches) return setFit(null);
      const row = el.querySelector<HTMLElement>('.due-row');
      const head = el.querySelector<HTMLElement>('.due-g');
      if (!row || !head) return;
      const rowHeight = row.getBoundingClientRect().height;
      const headHeight = head.getBoundingClientRect().height;
      const available = el.getBoundingClientRect().height;
      let height = 0;
      let count = 0;
      for (let gi = 0; gi < sizes.length; gi++) {
        // 第二组标题多出上边距
        height += headHeight + (gi > 0 ? 12 : 0);
        for (let i = 0; i < sizes[gi] && height + rowHeight <= available; i++) {
          height += rowHeight;
          count++;
        }
        if (height + headHeight + rowHeight > available) break;
      }
      setFit(Math.max(1, count));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    desktop.addEventListener('change', measure);
    return () => {
      observer.disconnect();
      desktop.removeEventListener('change', measure);
    };
  }, [sizes.join()]);
  const week = Math.min(groups[0][1].length, fit ?? Infinity);
  const shown: Array<['thisWeek' | 'later', Charge[]]> = [
    ['thisWeek', groups[0][1].slice(0, week)],
    ['later', groups[1][1].slice(0, Math.max(0, (fit ?? Infinity) - week))],
  ];
  return (
    <div className="card due-card">
      <div className="card-h">
        <CardTitle>{t('overview.due.title')}</CardTitle>
        <span className="meta">
          {t('overview.n.charges', { count: cs.length })} <span className="copy-gap" aria-hidden="true" />{' '}
          {formatTotal(total, base, { direction: -1, compact: true })}
        </span>
      </div>
      {cs.length === 0 && <EmptyState kind="due" size="md" body={t('overview.due.empty')} />}
      <div className="due-list" ref={box}>
        {shown
          .filter(([, l]) => l.length)
          .map(([g, list]) => (
            <Fragment key={g}>
              <div className="due-g">{t(`overview.due.${g}`)}</div>
              {list.map((c, i) => {
                const d = diffDays(today, c.date);
                const m = state.methods.find((x) => x.id === chargeMethodId(c));
                const amt = pair(-c.amount, c.currency, { value: -chargeBaseOrNaN(state, c) });
                return (
                  <button key={c.sub.id + c.date + i} className="due-row" onClick={() => onOpen(c.sub)}>
                    <SubIcon sub={c.sub} size={36} />
                    <span className="nm">
                      <b>{c.sub.name}</b>
                      <small>
                        {m?.name ?? t('overview.due.noMethod')} <span className="copy-gap" aria-hidden="true" /> {cycleLabel(c.sub.cycle)}
                      </small>
                    </span>
                    <span className="am">
                      <b>{amt.main}</b>
                      {amt.alt && <small>{amt.alt}</small>}
                    </span>
                    <span className={`pill ${d <= 3 ? 'hot' : ''}`}>{nearDate(c.date, today)}</span>
                  </button>
                );
              })}
            </Fragment>
          ))}
      </div>
    </div>
  );
}

/** 钱包小结：余额账户还能撑多久 */
function WalletBrief({ state, today }: { state: AppState; today: string }) {
  const runways = useMemo(() => runwaysFor(state, today), [state, today]);
  // 没记余额、只是把钱转手的商店和钱包不催着填余额
  const usedBy = (m: PaymentMethod) =>
    state.subscriptions.some((s) => {
      const vs = bundleView(s, state.subscriptions);
      return [currentPhase(vs, today), ...activePhases(vs, today)].some((v) => {
        const route = paymentRouteAt(v, today);
        return m.balance == null ? terminalFundingId(route) === m.id : routeUsesMethod(route, m.id);
      });
    });
  const rows = state.methods
    .filter((m) => isStoredBalancePool(m) && subPocketsOf(state.methods, m.id).length === 0 && usedBy(m))
    .map((m) => ({ m, r: runways.get(m.id) }));
  const cards = state.methods.filter((m) => !isStoredBalancePool(m) && !m.parentId);
  return (
    <div className="card">
      <div className="card-h">
        <CardTitle>{t('overview.wallet.title')}</CardTitle>
        <a className="btn plain" href={appPath('/wallet')}>
          {t('overview.wallet.manage')}
        </a>
      </div>
      {rows.length === 0 && cards.length === 0 && <EmptyState kind="wallet" size="md" body={t('wallet.sub', { count: 0 })} />}
      {rows.map(({ m, r }) => {
        const endDay = r?.runsOutOn ?? r?.depletesOn;
        const days = endDay ? diffDays(today, endDay) : undefined;
        const pct = r ? (r.monthlyDrain <= 0 && !r.shortfall && !r.depletesOn ? 100 : Math.min(100, ((days ?? 365) / 365) * 100)) : 0;
        const depleteCard = r?.depletesToMethodId ? state.methods.find((x) => x.id === r.depletesToMethodId) : undefined;
        return (
          <a key={m.id} className="wal-row" href={appPath('/wallet')}>
            <MethodMark m={m} size={28} />
            <span className="nm">
              <b>{methodLabel(state.methods, { ...m, last4: undefined })}</b>
              {r ? (
                <>
                  <small>
                    {copyParts(
                      t('overview.wallet.balance', {
                        amount: formatTotal(r.partial.current, m.currency, { compact: true }),
                        status: r.incomplete
                          ? totalNote(r.partial.monthlyDrain)
                          : r.shortfall
                            ? r.coveredCharges
                              ? t('overview.wallet.covered', { count: r.coveredCharges, date: cnDateAuto(r.shortfall.date, today) })
                              : t('overview.wallet.mustTopUp', { date: cnDateAuto(r.shortfall.date, today) })
                            : r.depletesOn && depleteCard
                              ? t('wallet.runway.depletesShort', { date: cnDateAuto(r.depletesOn, today), card: methodLabel(state.methods, depleteCard) })
                              : t('overview.wallet.enough'),
                      }),
                    )}
                  </small>
                  <div className="wal-bar">
                    <i
                      className={r.shortfall && days != null && days <= 7 ? 'out' : days != null && days <= 30 ? 'low' : ''}
                      style={{ width: `${Math.max(3, pct)}%` }}
                    />
                  </div>
                </>
              ) : (
                <small style={{ color: 'var(--orange)' }}>{t('overview.wallet.noBalance')}</small>
              )}
            </span>
          </a>
        );
      })}
      {cards.length > 0 && (
        <div className="muted" style={{ fontSize: 'var(--fs-1)', marginTop: rows.length ? 12 : 0 }}>
          {t('overview.wallet.others', { list: cards.map((m) => m.name).join(t('overview.listSep')) })}
        </div>
      )}
    </div>
  );
}

/** 三条最值得看的洞察 */
function Tips({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const list = useMemo(() => insights(state, today).filter((i) => i.id !== 'unused'), [state, today]);
  const order = { warn: 0, info: 1, good: 2 } as const;
  const top = [...list].sort((a, b) => order[a.tone] - order[b.tone]).slice(0, 3);
  if (!top.length) return null;
  const label = { warn: t('overview.tips.warn'), info: t('overview.tips.info'), good: t('overview.tips.good') };
  return (
    <div className="tips">
      {top.map((i) => (
        <div key={i.id} className={`tip-card ${i.tone}`}>
          <span className="k">
            <i />
            {label[i.tone]}
          </span>
          <b>{i.title}</b>
          {i.renewals ? <RenewalBreakdown rows={i.renewals} /> : <p>{i.body}</p>}
          {!!(i.subs?.length || i.methods?.length) && (
            <div className="ins-subs" style={{ '--n': (i.methods?.length ?? 0) + Math.min(12, i.subs?.length ?? 0) } as CSSProperties}>
              {i.methods?.map((m) => (
                <a className="icon-btn sub-shortcut" data-snapshot-keep key={m.id} href={appPath('/wallet')} title={m.name} aria-label={m.name}>
                  <MethodMark m={m} size={22} />
                </a>
              ))}
              {(i.subs ?? []).slice(0, 12).map((s) => (
                <IconButton className="sub-shortcut" data-snapshot-keep key={s.id} onClick={() => onOpen(s)} title={s.name} aria-label={s.name}>
                  <SubIcon sub={s} size={22} />
                </IconButton>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export { perLabel };

/** 账单头：深色底，左边负 MRR，右边订阅星图（圆的面积 = 每月成本） */
function Statement({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const captureRef = useRef<HTMLElement>(null);
  useSnapshotRender(captureRef, () => <Statement state={state} today={today} onOpen={onOpen} />);
  const base = state.settings.baseCurrency;
  const tot = totals(state, today);
  // 当月实扣：1 号到月底，已扣 + 待扣；较上月按上月整月实扣比较
  const month = useMemo(() => {
    const from = today.slice(0, 8) + '01';
    const to = addDays(addMonths(from, 1), -1);
    const cs = allCharges(state, from, to, today);
    const last = chargesTotal(state, allCharges(state, addMonths(from, -1), addDays(from, -1), today));
    const days = Array.from({ length: diffDays(from, to) + 1 }, (_, i) => {
      const d = addDays(from, i);
      return { d, v: cs.filter((c) => c.date === d).reduce((a, c) => a + chargeValue(state, c), 0) };
    });
    const total = chargesTotal(state, cs);
    return {
      days,
      total,
      count: cs.length,
      due: chargesTotal(
        state,
        cs.filter((c) => c.projected),
      ),
      delta: totalDifference(total, last),
    };
  }, [state, today]);
  const delta = month.delta;
  const live = useMemo(
    () =>
      state.subscriptions
        // 和左边的当月扣款同一口径：合租按全额，成员分担多少都不影响
        .map((s) => ({ s, v: contributionOn(state, s, today, undefined, true) }))
        .filter((x) => x.v > 0)
        .sort((a, b) => b.v - a.v),
    [state, today],
  );
  const liveTotal = live.reduce((a, x) => a + x.v, 0);
  const bubbles = useMemo(() => packCircles(live.map((x) => x.v)) as Array<{ x: number; y: number; r: number; i: number; h: number }>, [live]);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const h = bubbles[0]?.h ?? 1;
  // 当月累计：每天加上当天的扣款，终点即当月合计；今天以后是待扣，画虚线
  const cum = month.days.reduce<number[]>((acc, x) => [...acc, (acc[acc.length - 1] ?? 0) + x.v], []);
  const cumMax = Math.max(1, cum[cum.length - 1] ?? 0);
  const pt = (i: number) => `${((i / (cum.length - 1)) * 100).toFixed(2)},${(30 - (cum[i] / cumMax) * 28).toFixed(2)}`;
  const ti = Math.max(
    0,
    month.days.findIndex((x) => x.d === today),
  );
  const past = cum
    .slice(0, ti + 1)
    .map((_, i) => `${i ? 'L' : 'M'}${pt(i)}`)
    .join('');
  const ahead = cum
    .slice(ti)
    .map((_, i) => `${i ? 'L' : 'M'}${pt(ti + i)}`)
    .join('');
  const [hover, setHover] = useState<number | null>(null);
  const hv = hover != null ? live[hover] : undefined;

  return (
    <section className="stmt copy-card" data-copy-card ref={captureRef}>
      <div className="copy-corner">
        <CopyImageButton hover />
      </div>
      <div className="stmt-l">
        <CardTitle as="div" className="stmt-kicker" hint={t('overview.stmt.hint')}>
          {t('overview.stmt.kicker')}
        </CardTitle>
        <div className="stmt-num">
          <FxAmount total={month.total} direction={-1} ccy={base} />
        </div>
        <div className="stmt-delta">
          {Number.isFinite(delta) && (
            <>
              <span className={delta > 0.5 ? 'up' : delta < -0.5 ? 'down' : ''}>
                {copyParts(delta > 0.5 ? '↑' : delta < -0.5 ? '↓' : '')} {money(Math.abs(delta), base, { compact: true })}
              </span>
              {t('scope.previousMonth')}
            </>
          )}
        </div>
        <svg className="stmt-spark" viewBox="0 0 100 32" preserveAspectRatio="none">
          <path d={`${past}L${((ti / (cum.length - 1)) * 100).toFixed(2)},32L0,32Z`} fill="url(#stmt-g)" />
          <path d={past} fill="none" stroke="currentColor" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
          {ti < cum.length - 1 && (
            <path d={ahead} className="ahead" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
          )}
          <defs>
            <linearGradient id="stmt-g" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="currentColor" stopOpacity="0.25" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
        </svg>
        <div className="stmt-axis">
          <span>{cnDate(month.days[0].d)}</span>
          <span>{cnDate(month.days[month.days.length - 1].d)}</span>
        </div>
        <MetricCards plain>
          <Metric label={t('scope.pending')} value={formatTotal(month.due, base, { direction: -1, compact: true, main: true })} />
          <Metric label={t('scope.count')} value={month.count} />
          <Metric
            label={t('overview.stmt.perDay')}
            value={formatTotal(scaleTotal(month.total, 1 / month.days.length), base, { direction: -1, main: true, average: true })}
          />
          <Metric label={t('overview.stmt.active')} value={tot.activeCount} note={totalNote(month.total) || undefined} />
        </MetricCards>
      </div>
      <div className="stmt-r">
        <div className="stmt-cap m-hide">
          {hv ? (
            <>
              <b>{hv.s.name}</b> <span className="copy-gap" aria-hidden="true" />{' '}
              {copyParts(
                tot.incomplete
                  ? flow(-hv.v, base, { compact: true })
                  : t('overview.stmt.share', { amount: flow(-hv.v, base, { compact: true }), pct: Math.round((hv.v / liveTotal) * 100) }),
              )}
            </>
          ) : null}
        </div>
        {/* 悬停按原始几何命中，不看按钮自身：推开、放大后的位置不会反过来改变悬停，避免来回抖动 */}
        <div
          className="stars"
          ref={box}
          style={{ aspectRatio: `${1 / h}` }}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const x = e.clientX - r.left;
            const y = e.clientY - r.top;
            const hit = bubbles.find((b) => Math.hypot(x - b.x * r.width, y - (b.y / h) * r.height) <= b.r * w);
            setHover(hit ? hit.i : null);
          }}
          onMouseLeave={() => setHover(null)}
        >
          {w > 0 &&
            bubbles.map((b) => {
              const { s, v } = live[b.i];
              const d = b.r * 2 * w;
              // 悬停时近旁的泡泡沿连线方向被推开几像素，越近推得越多
              const o = hover != null && hover !== b.i ? bubbles.find((x) => x.i === hover) : undefined;
              let push: string | undefined;
              if (o) {
                const dx = b.x - o.x;
                const dy = b.y - o.y;
                const gap = Math.hypot(dx, dy) - o.r - b.r;
                const px = gap < 0.12 ? 6 * (1 - Math.max(0, gap) / 0.12) : 0;
                const len = Math.hypot(dx, dy) || 1;
                if (px > 0.5) push = `${((dx / len) * px).toFixed(1)}px ${((dy / len) * px).toFixed(1)}px`;
              }
              return (
                <button
                  key={s.id}
                  data-snapshot-keep
                  className={`star ${hover === b.i ? 'on' : ''}`}
                  style={
                    {
                      left: `${(b.x - b.r) * 100}%`,
                      top: `${((b.y - b.r) / h) * 100}%`,
                      width: d,
                      height: d,
                      '--tint': catColor(s.category),
                      '--push': push,
                    } as Record<string, string | number>
                  }
                  onFocus={() => setHover(b.i)}
                  onBlur={() => setHover(null)}
                  onClick={() => onOpen(s)}
                  aria-label={t('overview.stmt.aria', { name: s.name, amount: flow(-v, base) })}
                >
                  <SubIcon sub={s} size={Math.max(12, Math.round(d * 0.5))} />
                  {d > 86 && <span className="star-amt">{flow(-v, base, { compact: true })}</span>}
                </button>
              );
            })}
        </div>
      </div>
    </section>
  );
}
