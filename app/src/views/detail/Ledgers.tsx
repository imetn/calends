import { amountTotal, chargesTotal, formatTotal, sumTotals } from '../../../../shared/fx-total.ts';
import { copyParts } from '../../components/copy.tsx';
import { ChargeMethods, chargeRouteRefs, currencyTotals, YearLedger, YearMethods } from '../../components/YearLedger.tsx';
import { Plus } from '../../components/ui-icons.tsx';
import { addDays, chargeDay, chargeServicePeriod, isPostpaid, isSeparate, type Charge } from '../../../../shared/billing.ts';
import { meterDecimals, meterRows, meterView } from '../../../../shared/meters.ts';
import { chargesUsage, chargeUsage, fixedQty, periodLabel, withUnit } from './ChargeTip.tsx';
import { flow, money, cnDate, cnDateFull, wholeCurrencies, wholeOpts } from '../../../../shared/format.ts';
import { transfersOf, transferSign, transferValue } from '../../../../shared/transfers.ts';
import { resalesOf, resaleValue } from '../../../../shared/perks.ts';
import { chargeBaseEstimated, chargeBaseOrNaN, chargeKnownEstimated } from '../../../../shared/fx.ts';
import type { AppState, Subscription } from '../../../../shared/types.ts';
import { t } from '../../../../shared/i18n.ts';
import { Panel } from '../../components/DetailKit.tsx';
import { Icon } from '../../components/icons.tsx';
import { filesAt } from '../../../../shared/files.ts';

const MAX_SETTLED_DATES_IN_TOOLTIP = 120;

/**
 * 转让收付：二手买入付给原主的钱、卖出收到的钱，与扣款记录同一张表（日期 · 类型 · 原币 · 折合）；
 * 金额只在这里出现，顶部「净花费」只写合计。买入是支出（负），卖出是收入（正）
 */
export function Transfers({ sub, state, onRow, onAdd }: { sub: Subscription; state: AppState; onRow?: (index: number) => void; onAdd?: () => void }) {
  const base = state.settings.baseCurrency;
  const list = sub.transfers ?? [];
  if (!list.length) return null;
  const rows = transfersOf(sub)
    .map((tr) => ({ tr, index: list.indexOf(tr), v: -transferSign(tr) * transferValue(state, tr, base) }))
    .reverse();
  return (
    <Panel
      className="dt-charges dt-transfers"
      title={t('detail.transfer.title')}
      aside={
        onAdd && (
          <button className="dt-btn sm dt-add" onClick={onAdd} title={t('detail.transfer.addTitle')}>
            <Plus size={14} /> {t('detail.charges.addShort')}
          </button>
        )
      }
    >
      <YearLedger
        items={rows}
        dateOf={(r) => r.tr.date}
        keepSecond
        head={[
          t('detail.transfer.head.date'),
          t('detail.transfer.kind.label'),
          t('detail.transfer.head.amount'),
          t('detail.transfer.head.base', { ccy: base }),
        ]}
        yearCells={(ys) => {
          const total = ys.reduce((a, r) => a + r.v, 0);
          // 一年里都是同一种（通常只有一笔）时照样标出买入 / 卖出
          const kinds = new Set(ys.map((r) => r.tr.kind));
          const kind = kinds.size === 1 ? ys[0].tr.kind : undefined;
          return {
            second: kind ? <span className={`dt-kind transfer ${kind}`}>{t(`detail.transfer.kind.${kind}`)}</span> : null,
            orig: copyParts(currencyTotals(ys, (r) => ({ currency: r.tr.currency, amount: -transferSign(r.tr) * r.tr.amount }), flow)),
            base: formatTotal(sumTotals(ys.map((r) => amountTotal(-transferSign(r.tr) * r.tr.amount, r.tr.currency, r.v))), base, { direction: 1 }),
            baseClass: total > 0 ? 'dt-in' : undefined,
          };
        }}
        row={({ tr, v }) => ({
          date: <time dateTime={tr.date}>{cnDateFull(tr.date)}</time>,
          second: <span className={`dt-kind transfer ${tr.kind}`}>{t(`detail.transfer.kind.${tr.kind}`)}</span>,
          orig: flow(-transferSign(tr) * tr.amount, tr.currency, Number.isInteger(tr.amount) ? { decimals: 0 } : {}),
          base: Number.isFinite(v) ? flow(v, base) : '—',
          baseClass: v > 0 ? 'dt-in' : undefined,
        })}
        rowKey={({ index }) => `t${index}`}
        rowTitle={({ tr }) => tr.note}
        onRow={onRow && (({ index }) => onRow(index))}
      />
    </Panel>
  );
}

/**
 * 转卖收入：出售附带权益或免费附赠会员的实收现金，复用 YearLedger 与扣款/转让同表式（日期 · 权益/来源 · 原币 · 折合）。
 * 零侵入：无记录时不渲染。
 */
export function Resales({ sub, state, onRow, onAdd }: { sub: Subscription; state: AppState; onRow?: (id: string) => void; onAdd?: () => void }) {
  const base = state.settings.baseCurrency;
  const list = sub.resales ?? [];
  if (!list.length) return null;
  const rows = resalesOf(sub)
    .map((r) => ({ r, v: resaleValue(state, r, base) }))
    .reverse();
  const hasForeign = rows.some((x) => x.r.currency !== base);
  const whole = wholeCurrencies(rows.map((x) => x.r));
  return (
    <Panel
      className="dt-charges dt-transfers dt-resales"
      title={t('detail.resale.title')}
      aside={
        onAdd && (
          <button className="dt-btn sm dt-add" onClick={onAdd} title={t('detail.resale.addTitle')}>
            <Plus size={14} /> {t('detail.charges.addShort')}
          </button>
        )
      }
    >
      <YearLedger
        items={rows}
        dateOf={(x) => x.r.date}
        keepSecond
        countLabel={(count) => t('detail.resale.count', { count })}
        head={[
          t('detail.resale.date'),
          t('detail.resale.item'),
          t('detail.transfer.head.amount'),
          hasForeign ? t('detail.transfer.head.base', { ccy: base }) : undefined,
        ]}
        yearCells={(ys) => ({
          second: null,
          orig: copyParts(
            currencyTotals(
              ys,
              (x) => ({ currency: x.r.currency, amount: x.r.amount }),
              (sum, ccy) => flow(sum, ccy, wholeOpts(sum, ccy, whole)),
            ),
          ),
          origClass: hasForeign ? undefined : 'dt-in',
          base: hasForeign ? formatTotal(sumTotals(ys.map((x) => amountTotal(x.r.amount, x.r.currency, x.v))), base, { direction: 1 }) : undefined,
          baseClass: hasForeign ? 'dt-in' : undefined,
        })}
        row={({ r, v }) => ({
          date: <time dateTime={r.date}>{cnDateFull(r.date)}</time>,
          second: <span className="dt-resale-item">{r.item}</span>,
          orig: flow(r.amount, r.currency, wholeOpts(r.amount, r.currency, whole)),
          origClass: hasForeign ? undefined : 'dt-in',
          base: hasForeign ? (Number.isFinite(v) ? flow(v, base) : '—') : undefined,
          baseClass: hasForeign ? 'dt-in' : undefined,
        })}
        rowKey={({ r }) => `r-${r.id}`}
        rowTitle={({ r }) => r.note}
        onRow={onRow && (({ r }) => onRow(r.id))}
      />
    </Panel>
  );
}

/** 分开记的一笔缴费的服务期：首期账单起、末期账单止；都与缴费同年时省略年份，否则首末都写年份 */
export function settledLabel(from: string, last: string, paid: string) {
  const year = paid.slice(0, 4);
  const same = from.slice(0, 4) === year && last.slice(0, 4) === year;
  const day = (d: string) => (same ? cnDate(d) : cnDateFull(d));
  return `${day(from)} – ${day(last)}`;
}

/** 扣款记录：按年分组（组头带合计），扣款日 · 支付方式 · 原币金额/金额，第四列按币种与计费方式取当时成本、用量、缴费日或服务期；点一行改这笔 */
export function Charges({
  sub,
  state,
  today,
  history,
  onRow,
  onAdd,
}: {
  sub: Subscription;
  state: AppState;
  today: string;
  history: Charge[];
  onRow?: (c: Charge) => void;
  onAdd?: () => void;
}) {
  const base = state.settings.baseCurrency;
  // 缺汇率的一笔本位币金额为 NaN：行内与年小计显示「—」，不按 0 合计
  const rows = history.map((c) => ({ c, b: chargeBaseOrNaN(state, c, base) })).reverse();
  // 这笔扣款挂了文件：日期后加回形针，文件本身在「文件」卡里
  const clip = (c: Charge) =>
    filesAt(state.files ?? [], sub.id, 'charge', c.date).length > 0 && (
      <span className="dt-clip" aria-label={t('files.card')}>
        <Icon name="clip" size={13} />
      </span>
    );
  // 原币金额按账单原币展示（即使已记卡上实扣，也保留商户原价）；某币种全是整数时不写 .00，省出宽度；
  // 当时成本按同一规则看本位币金额，同一行两列写法一致
  const whole = wholeCurrencies(history);
  const orig = (v: number, ccy: string) => flow(v, ccy, wholeOpts(v, ccy, whole));
  const wholeBase = wholeCurrencies(rows.map((r) => ({ amount: r.b, currency: base })));
  const cost = (v: number) => flow(v, base, wholeOpts(v, base, wholeBase));
  // 有用量指标时多一列：每笔扣款覆盖的服务期内记下的用量（第一个指标），失败、退款不算；窄屏收起
  const usageSub = meterView(sub, state.subscriptions);
  const meter = usageSub.meters?.[0];
  const readings = meter && sub.cycle.unit !== 'lifetime' ? meterRows(usageSub, meter, today) : undefined;
  const usageOf = (c: Charge) => chargeUsage(readings, c);
  // 分开记的实际缴费（带 settles）按缴费日列，不按所属周期
  const post = (c: Charge) => !c.kind && !c.settles && isPostpaid(c.sub);
  // 表头按行走：周期账单全是后付费时写「周期」，与预付费阶段混在一起时写「日期」
  const regular = rows.filter((r) => !r.c.kind);
  const usageFmt = meter && fixedQty(meterDecimals(usageSub, meter.id));
  const usageCell = (v: number | undefined) => (v != null ? withUnit(v, meter!.unit, usageFmt) : '—');
  // 前三列固定（日期 · 支付方式 · 原币金额/金额），第四列看情况：
  // 有一笔原币或实扣与本位币/原价不同时写当时成本；全是本位币且无差异实扣时换成用量、缴费日或服务期，都没有时只留三列
  const hasDiffCost = (c: Charge) =>
    c.currency !== base || (!!c.settled && !c.projected && (c.settled.currency !== base || Math.abs(c.settled.amount - c.amount) >= 0.005));
  const postMode = regular.length > 0 && regular.every((r) => post(r.c));
  // 分开记的缴费：服务期从它结清的最早一期账单起，到最晚一期止
  const settledPeriod = (c: Charge, settles: string[]) => {
    if (!c.sub.bonus && !c.sub.renewalHistory?.length && !c.sub.chargeLeadDays && !c.sub.renewalOffsetDays) {
      return { from: chargeServicePeriod(c.sub, settles[0]).from, until: chargeServicePeriod(c.sub, settles.at(-1)!).until };
    }
    const ps = settles.map((d) => chargeServicePeriod(c.sub, d));
    return { from: ps.reduce((a, p) => (p.from < a ? p.from : a), ps[0].from), until: ps.reduce((a, p) => (p.until > a ? p.until : a), ps[0].until) };
  };
  const settledPeriods = new Map(rows.flatMap(({ c }) => (c.settles?.length ? [[c, settledPeriod(c, c.settles)] as const] : [])));
  const periodOf = (c: Charge) =>
    c.kind || c.sub.cycle.unit === 'lifetime'
      ? undefined
      : (settledPeriods.get(c) ?? (post(c) ? undefined : chargeServicePeriod(c.sub, c.date, c.serviceDate)));
  const fourth: 'cost' | 'usage' | 'paid' | 'service' | undefined = rows.some((r) => hasDiffCost(r.c))
    ? 'cost'
    : readings
      ? 'usage'
      : postMode
        ? 'paid'
        : rows.some((r) => periodOf(r.c))
          ? 'service'
          : undefined;
  // 服务期只写月日，跨年也不写年份（年份看左边的扣款日）；从扣款日当天起时只写止日
  // 分开记的缴费写结清的首期起到末期止，金额一列只写金额，不加第二行
  const serviceCell = (c: Charge) => {
    const p = periodOf(c);
    if (!p) return null;
    if (c.settles?.length) return settledLabel(p.from, addDays(p.until, -1), c.date);
    const last = cnDate(addDays(p.until, -1));
    return p.from === c.date ? t('detail.charges.to', { date: last }) : `${cnDate(p.from)} – ${last}`;
  };
  // 年份行写这一年的扣款服务到哪天
  const yearRange = (cs: Charge[]) => {
    const ps = cs.map(periodOf).filter((p) => !!p);
    if (!ps.length) return null;
    const until = ps.reduce((a, p) => (p.until > a ? p.until : a), ps[0].until);
    return t('detail.charges.to', { date: cnDate(addDays(until, -1)) });
  };
  return (
    <Panel
      // 还没有记录时只是一条带「记一笔」的细条，不进列表网格被拉高
      className="dt-charges"
      title={t('detail.charges.title')}
      // 记一笔放在标题右侧，不额外占一行
      aside={
        onAdd && (
          <button className="dt-btn sm dt-add" onClick={onAdd} title={t('detail.charges.add')}>
            <Plus size={14} /> {t('detail.charges.addShort')}
          </button>
        )
      }
    >
      {sub.estimateFrom && !history.length && <p className="muted dt-import-note">{t('settings.import.history')}</p>}
      {history.map((c, i) =>
        c.allocationPending != null ? (
          <p key={i} role="status" className="muted dt-import-note">
            {t('detail.settlement.allocationPending', { amount: money(c.allocationPending, c.currency), date: cnDateFull(c.date) })}
          </p>
        ) : null,
      )}
      {/* 与合租的收款、付款表同一套表格（YearLedger）：表头、按年分组带小计、日期写全 */}
      {history.length > 0 && (
        <YearLedger
          items={rows}
          // 后付费的周期账单按所属周期分年（12 月电费次年 1 月交，仍归当年）
          dateOf={(r) => chargeDay(r.c)}
          head={[
            t(regular.length && regular.every((r) => post(r.c)) ? 'detail.chart.period' : 'proxy.table.date'),
            t('detail.field.method'),
            fourth === 'cost' ? t('detail.charges.head.original') : t('proxy.table.charged'),
            fourth === 'cost'
              ? t('proxy.table.cost')
              : fourth === 'usage'
                ? meter!.name
                : fourth === 'paid'
                  ? t('detail.charges.head.paid')
                  : fourth === 'service'
                    ? t('detail.charges.head.service')
                    : undefined,
          ]}
          extraHead={fourth === 'cost' && readings ? meter!.name : undefined}
          textLast={fourth === 'paid' || fourth === 'service'}
          yearCells={(ys) => {
            const total = ys.reduce((a, r) => a + r.b, 0);
            const yearApprox = ys.some((r) => chargeKnownEstimated(state, r.c, base));
            return {
              // 这一年用过的支付方式：一种时与下面的行一样写胶囊，几种时把卡的图标叠在一起
              second: <YearMethods routes={chargeRouteRefs(ys.map((r) => r.c))} state={state} />,
              extra:
                readings &&
                usageCell(
                  chargesUsage(
                    readings,
                    ys.map((r) => r.c),
                  ),
                ),
              // 原币金额按账单原币合计；一年里有几种币种时逐个列出，不留空
              orig: copyParts(
                currencyTotals(
                  ys,
                  (r) => r.c,
                  (sum, ccy) => orig(-sum, ccy),
                ),
              ),
              base:
                fourth === 'cost'
                  ? formatTotal(
                      chargesTotal(
                        state,
                        ys.map((r) => r.c),
                      ),
                      base,
                      { direction: -1, approx: yearApprox, ...(wholeBase.has(base) ? { decimals: 0 } : {}) },
                    )
                  : fourth === 'usage'
                    ? usageCell(
                        chargesUsage(
                          readings,
                          ys.map((r) => r.c),
                        ),
                      )
                    : fourth === 'service'
                      ? yearRange(ys.map((r) => r.c))
                      : null,
              // 净退款记绿色：有当时成本时标在成本上，没有时标在原币列上
              origClass: fourth !== 'cost' && total < 0 ? 'dt-in' : undefined,
              baseClass: fourth === 'cost' && total < 0 ? 'dt-in' : undefined,
            };
          }}
          row={({ c, b }) => ({
            // 日期写全，不再加「几天前」；后付费的周期账单写所属周期，扣款日放进悬停提示，不加第二行撑高行
            date: (
              <>
                {post(c) ? (
                  <time dateTime={chargeDay(c)}>{periodLabel(chargeServicePeriod(c.sub, c.date, c.serviceDate), today)}</time>
                ) : (
                  <time dateTime={c.date}>{cnDateFull(c.date)}</time>
                )}
                {clip(c)}
              </>
            ),
            second: <ChargeMethods c={c} state={state} />,
            extra: readings && usageCell(usageOf(c)),
            orig: (
              <>
                {/* 类型标签放在金额左边，金额始终贴右对齐，上下行的数字对得齐 */}
                {c.kind && <em className={`dt-kind ${c.kind}`}>{t(`core.paymentKind.${c.kind}`)}</em>}
                {orig(-c.amount, c.currency)}
              </>
            ),
            base:
              fourth === 'cost' ? (
                Number.isFinite(b) ? (
                  chargeBaseEstimated(c, base) ? (
                    `≈ ${cost(-b)}`
                  ) : (
                    cost(-b)
                  )
                ) : (
                  '—'
                )
              ) : fourth === 'usage' ? (
                usageCell(usageOf(c))
              ) : fourth === 'paid' ? (
                post(c) && !c.settles ? (
                  <time dateTime={c.date}>{cnDateFull(c.date)}</time>
                ) : null
              ) : fourth === 'service' ? (
                serviceCell(c)
              ) : null,
            origClass: fourth !== 'cost' && b < 0 ? 'dt-in' : undefined,
            baseClass: fourth === 'cost' && b < 0 ? 'dt-in' : undefined,
          })}
          rowKey={({ c }, i) => `${c.date}-${c.sub.start}-${i}`}
          rowClass={({ c }) => c.kind ?? ''}
          rowTitle={({ c }) => {
            const parts = [
              post(c) && !c.settles && fourth !== 'paid'
                ? t('detail.charges.paidOn', { date: cnDateFull(c.date) })
                : c.settles?.length && c.settles.length <= MAX_SETTLED_DATES_IN_TOOLTIP
                  ? c.settles.map((d) => cnDateFull(d)).join('\n')
                  : undefined,
              c.settled && !c.projected && c.settled.currency !== base
                ? `${t('proxy.table.charged')} ${flow(-c.settled.amount, c.settled.currency)}`
                : undefined,
              c.note,
            ].filter(Boolean);
            return parts.length ? parts.join('\n') : undefined;
          }}
          onRow={onRow && (({ c }) => onRow(c))}
          // 分开记时推算期视为已缴的那几行不是真实缴费，没有可改的记录
          canOpen={({ c }) => !isSeparate(c.sub) || !!c.kind || !!c.paidOn}
        />
      )}
    </Panel>
  );
}
