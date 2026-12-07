import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Settings2 } from '../../components/ui-icons.tsx';
import { addDays, chargeServicePeriod, diffDays, isPostpaid, midDay, uid, type Charge } from '../../../../shared/billing.ts';
import { bundleView } from '../../../../shared/bundle.ts';
import { chargesTotal, formatTotal } from '../../../../shared/fx-total.ts';
import { chargeKnownEstimated } from '../../../../shared/fx.ts';
import { cnDateFull, weekdayOf, wholeCurrencies } from '../../../../shared/format.ts';
import { intlLocale, t } from '../../../../shared/i18n.ts';
import { numberFormat } from '../../../../shared/intl.ts';
import {
  linkableMeters,
  meterDecimals,
  meterRows,
  meterSource,
  meterStats,
  meterSuggestions,
  meterSummary,
  meterView,
  removeReading,
  replaceMeters,
  spreadUnitPrice,
  usageWithin,
  writeReading,
  type MeterRow,
} from '../../../../shared/meters.ts';
import type { AppState, Meter, Reading, Subscription } from '../../../../shared/types.ts';
import { ConfirmButton } from '../../components/ConfirmButton.tsx';
import { DatePicker } from '../../components/DatePicker.tsx';
import { Panel } from '../../components/DetailKit.tsx';
import { Picker } from '../../components/Picker.tsx';
import { ChargeBars } from '../DetailChart.tsx';
import { ChargeTip, chargeOpen, chargeUsage, fixedQty, unitMoney, withUnit } from './ChargeTip.tsx';
import { NumInput, Seg, useSubmit } from '../../components/inputs.tsx';
import { ask, Sheet } from '../../components/overlays.tsx';
import { Cell, Group, Metric } from '../../components/ui.tsx';
import { saveSub } from '../../store.ts';
import { run } from '../../toast.ts';

/** 纵轴刻度：放进定宽的刻度列，单位太长（如 requests）就只写数，单位在统计卡和提示框里都有 */
const usageTick = (v: number, unit: string, ticks: number[]) => {
  const num = (x: number, digits: number) => numberFormat(intlLocale(), { maximumFractionDigits: digits }).format(x);
  const bare = (x: number) => (x >= 1e9 ? `${num(x / 1e9, 1)}B` : x >= 1e6 ? `${num(x / 1e6, 1)}M` : x >= 1000 ? `${num(x / 1000, 1)}k` : num(x, 3));
  const label = (x: number) => (unit ? `${bare(x)} ${unit}` : bare(x));
  // 汉字占两格；同一把尺要么都带单位，要么都不带
  return ticks.every((x) => [...label(x)].reduce((w, c) => w + (c > '\u2e7f' ? 2 : 1), 0) <= 7) ? label(v) : bare(v);
};

/** 平均值是算出来的：记录带小数时与其余数量同一位数；记录全是整数（次数、度数）时按量级留小数：307.2 度、3.47 次 */
const avgQty = (n: number) => numberFormat(intlLocale(), { maximumFractionDigits: Math.abs(n) >= 100 ? 1 : 2 }).format(n);
const avgFmt = (decimals: number) => (decimals ? fixedQty(decimals) : avgQty);
const priceText = (r: MeterRow, unit: string) => unitMoney(r.unitPrice!, r.cost!.currency, unit);

/**
 * 顶部指标的第二行：当前指标的最近一期、平均每期、平均单价、累计（与上面一行同一网格，横竖分隔线）
 */
export function usageMetrics(sub: Subscription, cur: Meter, today: string) {
  const summary = meterSummary(sub, cur, today);
  const stats = meterStats(summary.rows);
  const latest = summary.latest;
  const isReading = cur.kind === 'reading';
  const dec = meterDecimals(sub, cur.id);
  const q = fixedQty(dec);
  // 年付车险按月记里程：不用逐期单价（只有含扣款的那一期有且很高），改用摊到已记录时段的费用 ÷ 用量
  const spread = spreadUnitPrice(sub, summary.rows, today);
  const price = spread ? spread.price : stats.unitPrice;
  return [
    <Metric
      key="latest"
      // 多个指标时写明是哪一个（切换在下方用量卡里）
      label={
        (sub.meters?.length ?? 0) > 1 ? (
          // 指标名很长时截成一行，不把这一格撑高；全名在悬停提示和下方用量卡的切换里
          <span className="metric-clip" title={t('detail.meters.latestOf', { name: cur.name })}>
            {t('detail.meters.latestOf', { name: cur.name })}
          </span>
        ) : (
          t('detail.meters.latest')
        )
      }
      value={latest?.usage != null ? withUnit(latest.usage, cur.unit, q) : '—'}
      note={latest && (isReading ? t('detail.meters.readingValue', { v: withUnit(latest.value, cur.unit, q) }) : cnDateFull(latest.reading.date))}
    />,
    <Metric
      key="average"
      label={t('detail.meters.average')}
      value={stats.average != null ? withUnit(stats.average, cur.unit, avgFmt(dec)) : '—'}
      note={summary.periods ? t('detail.meters.periods', { n: summary.periods }) : undefined}
    />,
    <Metric
      key="price"
      label={t('detail.meters.avgPrice')}
      value={price ? unitMoney(price.amount, price.currency, cur.unit) : '—'}
      note={
        spread
          ? t('detail.meters.asOf', { date: cnDateFull(spread.asOf) })
          : summary.latestPriced && t('detail.meters.latestPrice', { v: priceText(summary.latestPriced, cur.unit) })
      }
    />,
    <Metric
      key="total"
      label={t('detail.meters.totalLabel')}
      value={summary.periods ? withUnit(summary.total, cur.unit, q) : '—'}
      note={summary.from && t('detail.meters.since', { date: cnDateFull(summary.from) })}
    />,
  ];
}

/**
 * 业务数据：订阅上自定义的指标（电量、里程、流量……）与按日期的记录，和付款分开存。
 * 没有指标时只留一个轻入口；有指标时卡片里是用量走势（指标数字在顶部第二行），点柱修改那条记录；
 * 每期用量另在扣款记录里按每笔的服务期列出。
 * 只读（公开页、演示）不显示任何编辑入口
 */
/** axis：与费用走势共用的日期横轴与范围；没有费用图时按自己的记录画 */
export function Meters({
  sub: raw,
  state,
  today,
  history = [],
  meterId,
  onMeter,
  axis,
}: {
  sub: Subscription;
  state: AppState;
  today: string;
  /** 这个订阅的扣款：悬停用量柱时显示它所属那笔扣款的提示框 */
  history?: Charge[];
  /** 当前看的指标：与顶部用量指标行共用，由详情页持有 */
  meterId?: string;
  onMeter?: (id: string) => void;
  axis?: { from: string; to: string; since: string };
}) {
  const ro = !!state.readonly;
  // sub 只用来看和算（含关联来的记录与父订阅可用期），保存一律用原始的 raw
  const sub = meterView(bundleView(raw, state.subscriptions), state.subscriptions);
  const meters = sub.meters ?? [];
  const [manage, setManage] = useState(false);
  const [reading, setReading] = useState<{ id?: string } | null>(null);
  const [bucket, setBucket] = useState(0);
  const cur = meters.find((m) => m.id === meterId) ?? meters[0];
  const setPicked = (id: string) => onMeter?.(id);
  // 关联指标的记录写回来源订阅，一次只写一个订阅；来源不在了就没有可写的地方
  const source = cur && meterSource(raw, cur, state.subscriptions);
  const gone = !!cur?.link && !source;
  const readingOwner = source?.sub ?? raw;
  const readingScope = source ? [source.meter] : (raw.meters ?? []).filter((m) => !m.link);
  const save = (next: Subscription, close: () => void) =>
    run(async () => {
      await saveSub(next);
      close();
    }, t('detail.meters.saved'));

  const sheets = (
    <>
      {manage &&
        createPortal(
          <MetersSheet
            sub={raw}
            view={sub}
            subs={state.subscriptions}
            suggestions={meterSuggestions(state.subscriptions, raw)}
            linkable={linkableMeters(state.subscriptions, raw)}
            onSave={(next) => save(next, () => setManage(false))}
            onClose={() => setManage(false)}
          />,
          document.body,
        )}
      {reading &&
        createPortal(
          <ReadingSheet
            sub={readingOwner}
            meters={readingScope}
            edit={readingOwner.readings?.find((r) => r.id === reading.id)}
            today={today}
            onSave={(next) => save(next, () => setReading(null))}
            onClose={() => setReading(null)}
          />,
          document.body,
        )}
    </>
  );

  if (!meters.length) {
    if (ro) return null;
    return (
      <Panel className="dt-meters-empty">
        <button className="btn plain dt-meters-add" onClick={() => setManage(true)}>
          <Plus size={14} /> {t('detail.meters.add')}
        </button>
        {sheets}
      </Panel>
    );
  }

  const summary = meterSummary(sub, cur, today);
  const stats = meterStats(summary.rows);
  const base = state.settings.baseCurrency;
  const used = summary.rows.filter((r) => r.usage != null);
  const q = fixedQty(meterDecimals(sub, cur.id));
  // 看自己的指标时，把关联来的第一个指标叠成折线（充电桩的电量柱上看里程走势）
  const lineMeter = cur.link ? undefined : meters.find((m) => m.link && meterSource(raw, m, state.subscriptions));
  const lineRows = lineMeter ? meterRows(sub, lineMeter, today) : [];
  const lineQ = lineMeter && fixedQty(meterDecimals(sub, lineMeter.id));
  const lineRow = (from: string, until: string) => {
    const v = lineMeter && usageWithin(lineRows, from, until);
    return (
      v != null && (
        <div className="cc-tip-r">
          <span>{lineMeter!.name}</span>
          <b>{withUnit(v, lineMeter!.unit, lineQ)}</b>
        </div>
      )
    );
  };
  // 一根柱对应的记录区间 (since, date]
  const rowFrom = (r: MeterRow) => (r.since ? addDays(r.since, 1) : r.reading.date);
  const whole = wholeCurrencies(history);
  // 用量柱画在它那一期 (since, date] 的中间，与后付费的费用柱同一位置；按画的位置筛进横轴范围，免得首根柱压在纵轴刻度上
  const barDate = (r: MeterRow) => (r.since ? midDay(addDays(r.since, 1), r.reading.date) : r.reading.date);
  const trend = axis ? used.filter((r) => r.reading.date >= axis.since && barDate(r) >= axis.from && r.reading.date <= axis.to) : used.slice(-24);
  // 没有费用图时横轴取这些读数自己的日期范围（延到今天），两头各留一点
  const first = trend.length ? barDate(trend[0]) : today;
  const last = trend.length && barDate(trend[trend.length - 1]) > today ? barDate(trend[trend.length - 1]) : today;
  const pad = Math.max(2, Math.round(diffDays(first, last) * 0.04));
  const range = axis ?? { from: addDays(first, -pad), to: addDays(last, pad) };
  // 提示框与费用走势同一套样式：标题行日期，逐行列用量、费用、单价；平均每期已在指标卡里，不再重复
  const tipOf = (i: number) => {
    const r = trend[i];
    // 读数所属的那笔扣款（结算区间含这一天）：与费用走势同一个提示框；还没出账的只写日期和用量
    const c = history.find((h) => chargeUsage([r], h) != null);
    if (c) {
      const p = chargeServicePeriod(c.sub, c.date, c.serviceDate);
      return (
        <ChargeTip
          c={c}
          state={state}
          today={today}
          whole={whole}
          convert={
            c.currency !== base
              ? (l) =>
                  formatTotal(chargesTotal(state, l, base), base, {
                    direction: -1,
                    approx: l.some((x) => chargeKnownEstimated(state, x, base)),
                  })
              : undefined
          }
          usage={chargeUsage(summary.rows, c)}
          open={chargeOpen(summary.rows, c)}
          meter={cur}
          decimals={meterDecimals(sub, cur.id)}
          extra={lineRow(p.from, p.until)}
          note={r.reading.note}
        />
      );
    }
    return (
      <>
        <div className="cc-tip-h">
          <b>{cnDateFull(r.reading.date)}</b>
          <span>{weekdayOf(r.reading.date)}</span>
        </div>
        <div className="cc-tip-r">
          <span>{t('detail.meters.head.usage')}</span>
          <b>{withUnit(r.usage!, cur.unit, q)}</b>
        </div>
        {lineRow(rowFrom(r), addDays(r.reading.date, 1))}
        {r.reading.note && <div className="cc-tip-f">{r.reading.note}</div>}
      </>
    );
  };
  return (
    <Panel
      className="dt-chart dt-meters"
      title={t('detail.meters.title')}
      aside={
        !ro && (
          <>
            <button className="dt-btn sm dt-add" onClick={() => setManage(true)} title={t('detail.meters.manageTitle')}>
              <Settings2 size={14} /> {t('detail.meters.manage')}
            </button>
            {!gone && (
              <button className="dt-btn sm dt-add" onClick={() => setReading({})} title={t('detail.meters.addTitle')}>
                <Plus size={14} /> {t('detail.charges.addShort')}
              </button>
            )}
          </>
        )
      }
    >
      <div className="dt-meters-body">
        {meters.length > 1 && (
          <div className="dt-meters-pick">
            {meters.length <= 4 ? (
              <Seg small value={cur.id} onChange={setPicked} options={meters.map((m) => [m.id, m.name] as [string, string])} />
            ) : (
              <Picker variant="btn" value={cur.id} onChange={setPicked} options={meters.map((m) => ({ value: m.id, label: m.name }))} />
            )}
          </div>
        )}
        {/* 走势：虚线是平均每期（柱子汇总后是各柱合计的均值）。有费用图时与它同一条日期横轴、同一个范围；否则画最近 24 期 */}
        {trend.length > 1 && (
          <ChargeBars
            bars={trend.map((r) => ({ date: barDate(r), v: r.usage!, ref: stats.average }))}
            line={lineRows
              .filter((r) => r.usage != null && barDate(r) >= range.from && r.reading.date <= range.to)
              .map((r) => ({ date: barDate(r), v: r.usage! }))}
            from={range.from}
            to={range.to}
            today={today}
            todayLabel={t('calendar.today')}
            midMonth={isPostpaid(sub)}
            fmt={(v) => withUnit(v, cur.unit, q)}
            tick={(v, ticks) => usageTick(v, cur.unit, ticks)}
            lanes={[]}
            onBucket={setBucket}
            onPick={
              ro
                ? undefined
                : // 同一天合成的一根柱打开最后一条读数；按月、季汇总的柱不对应某一条，不打开
                  (idx) => new Set(idx.map((i) => barDate(trend[i]))).size === 1 && setReading({ id: trend[idx[idx.length - 1]].reading.id })
            }
            tip={(idx, summed) =>
              summed && idx.length > 1 ? (
                <>
                  <div className="cc-tip-h">
                    {/* 同一天的几条合成一根柱时只写这一天 */}
                    <b>
                      {trend[idx[0]].reading.date === trend[idx[idx.length - 1]].reading.date
                        ? cnDateFull(trend[idx[0]].reading.date)
                        : `${cnDateFull(trend[idx[0]].reading.date)} – ${cnDateFull(trend[idx[idx.length - 1]].reading.date)}`}
                    </b>
                  </div>
                  <div className="cc-tip-r">
                    <i className="k-v" />
                    <span>{t('detail.meters.periods', { n: idx.length })}</span>
                    <b>
                      {withUnit(
                        idx.reduce((a, i) => a + trend[i].usage!, 0),
                        cur.unit,
                        q,
                      )}
                    </b>
                  </div>
                  {lineRow(rowFrom(trend[idx[0]]), addDays(trend[idx[idx.length - 1]].reading.date, 1))}
                </>
              ) : (
                tipOf(idx[0])
              )
            }
          />
        )}
        {((trend.length > 1 && (bucket > 0 || lineRows.some((r) => r.usage != null))) || !!source) && (
          <div className="dt-legend">
            {source && <span>{t('detail.meters.linkFrom', { name: source.sub.name })}</span>}
            {trend.length > 1 && lineRows.some((r) => r.usage != null) && lineMeter && (
              <span>
                <i className="k-l" />
                {lineMeter.name}
              </span>
            )}
            {trend.length > 1 && bucket > 0 && <span>{t(`detail.chart.bucket.m${bucket}`)}</span>}
          </div>
        )}
        {/* 指标在顶部，这里只有走势；画不出时留一句说明，不留空卡 */}
        {trend.length <= 1 && <p className="muted dt-meters-none">{t(gone ? 'detail.meters.linkGone' : 'detail.meters.noTrend')}</p>}
      </div>
      {sheets}
    </Panel>
  );
}

type Draft = { id: string; name: string; unit: string; kind?: 'reading'; link?: Meter['link'] };

/** 管理指标：增删、改名、改单位、切换本期用量 / 累计读数；删掉有历史数值的指标前确认（数值一并清除） */
function MetersSheet({
  sub,
  view,
  subs,
  suggestions,
  linkable,
  onSave,
  onClose,
}: {
  sub: Subscription;
  /** meterView 的结果：关联指标的名称、单位、类型取来源当前的 */
  view: Subscription;
  subs: Subscription[];
  suggestions: Array<Pick<Meter, 'name' | 'unit' | 'kind'>>;
  linkable: Array<{ sub: Subscription; meter: Meter }>;
  onSave: (next: Subscription) => unknown;
  onClose: () => void;
}) {
  const blank = (): Draft => ({ id: uid(), name: '', unit: '' });
  const [list, setList] = useState<Draft[]>(() => (view.meters?.length ? view.meters.map((m) => ({ ...m })) : [blank()]));
  const set = (id: string, patch: Partial<Draft>) => setList((l) => l.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  const names = list.map((d) => d.name.trim().toLowerCase());
  const dup = names.some((n, i) => n && names.indexOf(n) !== i);
  const valid = !dup && list.every((d) => d.name.trim());
  // 已填的名称不再出现在建议里
  const offered = suggestions.filter((s) => !names.includes(s.name.trim().toLowerCase()));
  const picked = new Set(list.map((d) => d.link && `${d.link.subId}\u0000${d.link.meterId}`));
  const links = linkable.filter((l) => !picked.has(`${l.sub.id}\u0000${l.meter.id}`));
  const [busy, submit] = useSubmit();
  const linkOwner = (d: Draft) => subs.find((s) => s.id === d.link!.subId)?.name;

  const save = () =>
    submit(async () => {
      if (!valid) return;
      const keep = new Set(list.map((d) => d.id));
      const used = new Set((sub.readings ?? []).flatMap((r) => Object.keys(r.values)));
      const lost = (sub.meters ?? []).filter((m) => !keep.has(m.id) && used.has(m.id));
      if (lost.length) {
        const label = new Intl.ListFormat(intlLocale(), { type: 'conjunction' }).format(lost.map((m) => m.name));
        if (!(await ask(t('detail.meters.removeConfirm', { names: label }), { ok: t('common.delete') }))) return;
      }
      const meters: Meter[] = list.map((d) => ({
        id: d.id,
        name: d.name.trim(),
        unit: d.unit.trim(),
        ...(d.kind === 'reading' ? { kind: 'reading' as const } : {}),
        ...(d.link ? { link: d.link } : {}),
      }));
      await onSave(replaceMeters(sub, meters));
    });

  return (
    <Sheet
      narrow
      title={t('detail.meters.manageTitle')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={busy || !valid} onClick={() => void save()}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        {list.map((d) =>
          d.link ? (
            <Group
              key={d.id}
              title={d.name}
              action={
                <button type="button" className="btn plain" onClick={() => setList((l) => l.filter((x) => x.id !== d.id))}>
                  {t('detail.meters.unlink')}
                </button>
              }
            >
              <div className="cell muted">{linkOwner(d) ? t('detail.meters.linkFrom', { name: linkOwner(d)! }) : t('detail.meters.linkGone')}</div>
            </Group>
          ) : (
            <Group
              key={d.id}
              title={d.name.trim() || t('detail.meters.newMeter')}
              action={
                <button type="button" className="btn plain" onClick={() => setList((l) => l.filter((x) => x.id !== d.id))}>
                  {t('common.delete')}
                </button>
              }
            >
              <Cell label={t('detail.meters.name')}>
                <input value={d.name} placeholder={t('detail.meters.namePh')} onChange={(e) => set(d.id, { name: (e.target as HTMLInputElement).value })} />
              </Cell>
              <Cell label={t('detail.meters.unit')}>
                <input value={d.unit} placeholder={t('detail.meters.unitPh')} onChange={(e) => set(d.id, { unit: (e.target as HTMLInputElement).value })} />
              </Cell>
              {/* 两个选项本身说清了类型，手机上再放标签会被挤掉一截 */}
              <div className="cell">
                <Seg
                  small
                  value={d.kind === 'reading' ? 'reading' : 'usage'}
                  onChange={(v) => set(d.id, { kind: v === 'reading' ? 'reading' : undefined })}
                  options={[
                    ['usage', t('detail.meters.usage')],
                    ['reading', t('detail.meters.reading')],
                  ]}
                />
              </div>
            </Group>
          ),
        )}
        {links.length > 0 && (
          <Group title={t('detail.meters.linkGroup')} foot={t('detail.meters.linkFoot')}>
            <div className="cell bonus-quick">
              {links.map((l) => (
                <button
                  type="button"
                  key={`${l.sub.id}\u0000${l.meter.id}`}
                  className="chip-btn"
                  title={`${l.meter.name} (${l.sub.name})`}
                  onClick={() =>
                    setList((cur) => {
                      const { link: _l, ...shape } = l.meter;
                      const item = { ...shape, id: uid(), link: { subId: l.sub.id, meterId: l.meter.id } };
                      const empty = cur.find((d) => !d.link && !d.name.trim() && !d.unit.trim());
                      return empty ? cur.map((d) => (d === empty ? item : d)) : [...cur, item];
                    })
                  }
                >
                  {`${l.meter.name} (${l.sub.name})`}
                </button>
              ))}
            </div>
          </Group>
        )}
        <Group
          title={offered.length ? t('detail.meters.suggest') : undefined}
          action={
            <button type="button" className="btn plain" onClick={() => setList((l) => [...l, blank()])}>
              <Plus size={14} /> {t('detail.meters.newMeter')}
            </button>
          }
          foot={dup ? t('detail.meters.dupName') : t('detail.meters.kindFoot')}
        >
          {offered.length > 0 && (
            <div className="cell bonus-quick">
              {offered.slice(0, 8).map((s) => (
                <button
                  type="button"
                  key={`${s.name}\u0000${s.unit}`}
                  className="chip-btn"
                  onClick={() =>
                    setList((l) => {
                      // 有空白的那一行就填进去，否则新加一行
                      const empty = l.find((d) => !d.name.trim() && !d.unit.trim());
                      const fill = { name: s.name, unit: s.unit, kind: s.kind };
                      return empty ? l.map((d) => (d === empty ? { ...d, ...fill } : d)) : [...l, { ...blank(), ...fill }];
                    })
                  }
                >
                  {s.unit ? `${s.name} (${s.unit})` : s.name}
                </button>
              ))}
            </div>
          )}
        </Group>
      </div>
    </Sheet>
  );
}

/** 记一笔 / 修改一条记录：日期默认今天，每个指标一个数字框，可只填一部分；只动 meters 里这几个指标的值，同一条上别的指标不变 */
function ReadingSheet({
  sub,
  meters,
  edit,
  today,
  onSave,
  onClose,
}: {
  /** 记录写在哪个订阅上：关联指标是来源订阅 */
  sub: Subscription;
  meters: Meter[];
  edit?: Reading;
  today: string;
  onSave: (next: Subscription) => unknown;
  onClose: () => void;
}) {
  const scope = meters.map((m) => m.id);
  // 新记录的 id 打开时就定下：上次其实存上了、只是响应丢了时，重试不会多记一条
  const [newId] = useState(uid);
  const [date, setDate] = useState(edit?.date ?? today);
  const [values, setValues] = useState<Record<string, number | undefined>>(() => Object.fromEntries(scope.map((k) => [k, edit?.values[k]])));
  const [note, setNote] = useState(edit?.note ?? '');
  const filled = Object.fromEntries(Object.entries(values).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1])));
  const valid = Object.keys(filled).length > 0;
  const [busy, submit] = useSubmit();
  const save = () => {
    if (!valid) return;
    const item: Reading = { id: edit?.id ?? newId, date, values: filled, ...(note.trim() ? { note: note.trim() } : {}) };
    return submit(() => onSave(writeReading(sub, scope, item, edit?.id)));
  };

  return (
    <Sheet
      narrow
      title={t(edit ? 'detail.meters.editTitle' : 'detail.meters.addTitle')}
      onClose={onClose}
      foot={
        <>
          {edit && (
            <ConfirmButton disabled={busy} onConfirm={() => void submit(() => onSave(removeReading(sub, scope, edit.id)))}>
              {t('common.delete')}
            </ConfirmButton>
          )}
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={busy || !valid} onClick={save}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group>
          <Cell label={t('detail.meters.head.date')}>
            <DatePicker value={date} onChange={(v) => setDate(v ?? today)} />
          </Cell>
        </Group>
        <Group foot={t('detail.meters.valuesFoot')}>
          {meters.map((m) => (
            <Cell key={m.id} label={m.name} sub={m.kind === 'reading' ? t('detail.meters.reading') : undefined}>
              <NumInput
                className="num"
                inputMode="decimal"
                value={values[m.id]}
                placeholder={t('editor.field.optional')}
                onValue={(n) => setValues((v) => ({ ...v, [m.id]: n }))}
              />
              {m.unit && <span className="cell-unit">{m.unit}</span>}
            </Cell>
          ))}
        </Group>
        <Group>
          <Cell label={t('editor.field.notes')}>
            <input value={note} placeholder={t('editor.field.optional')} onChange={(e) => setNote((e.target as HTMLInputElement).value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}
