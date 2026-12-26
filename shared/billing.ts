import { amountTotal, convertedTotal, chargeTotal, scaleTotal, sumTotals, type FxTotal } from './fx-total.ts';
import {
  LIFETIME_BILL_MONTHS,
  validBillMonths,
  type AppState,
  type Contract,
  type Cycle,
  type FxTable,
  type PaymentMethod,
  type Subscription,
  type Payment,
  type ShareMember,
  type RenewalRule,
  type Receipt,
  type Waiver,
  type Settings,
} from './types.ts';
import { dateFormat } from './intl.ts';
import { t } from './i18n.ts';
import { chargeBaseOrNaN, convertOn } from './fx.ts';
import { isSettled, settle, type Period } from './receivables.ts';
import { transferError } from './transfers.ts';
import { meterError } from './meters.ts';
import { perkError, resaleError } from './perks.ts';
import { isSubPocket, paymentRouteAt, paymentRouteError, resolveChargeRoute, routeHops } from './payment-chain.ts';
import {
  availActiveDays,
  availCoversDay,
  availInSpan,
  availPausedOn,
  bundleError,
  bundleView,
  displayCycle,
  intersectSpans,
  isFreeBundlePhase,
  mergeInclusiveSpans,
  resolveState,
} from './bundle.ts';

// ---------- 日期：全部按 UTC 日计算 ----------

const DAY = 86_400_000;
const LAST_DAY = '9999-12-31';
// Bound the number of scheduled cycles examined, including cycles skipped
// during pauses. Keep each batch below schedule()'s own iteration guard.
const SETTLEMENT_CYCLE_LIMIT = 25_000;
const SETTLEMENT_BATCH_CYCLES = 366;

/** Keep future lookup windows within the supported four-digit date range. */
function addFutureDays(day: string, days: number): string {
  return addDays(day, Math.min(Math.max(0, days), diffDays(day, LAST_DAY)));
}

/** 平均每月天数（365.25 / 12）：周期折月、月成本折算共用 */
export const DAYS_PER_MONTH = 30.4375;

/** 三位大写币种代码 */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

export function parseDay(s: string): number {
  const [y, m, d] = s.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function fmtDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

export function addDays(s: string, n: number): string {
  return fmtDay(parseDay(s) + n * DAY);
}

export function diffDays(a: string, b: string): number {
  return Math.round((parseDay(b) - parseDay(a)) / DAY);
}

/** 按月加，保留原始日号并在短月夹紧到月底（1/31 → 2/28 → 3/31） */
/** 两个日期之间相隔几年几个月几天：先数整月（月底按 addMonths 对齐），剩下的算天 */
export function calendarSpan(from: string, to: string): { years: number; months: number; days: number } {
  let months = 0;
  while (addMonths(from, months + 1) <= to) months++;
  return { years: Math.floor(months / 12), months: months % 12, days: Math.max(0, diffDays(addMonths(from, months), to)) };
}

export function addMonths(s: string, n: number): string {
  const [y, m, d] = s.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = total - ny * 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return fmtDay(Date.UTC(ny, nm, Math.min(d, last)));
}

export function todayIn(tz: string, now = Date.now()): string {
  try {
    return dateFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  } catch {
    return fmtDay(now);
  }
}

/** 第 k 次扣款日（k=0 即 start） */
export function nthCharge(start: string, cycle: Cycle, k: number): string {
  const n = cycle.every * k;
  switch (cycle.unit) {
    case 'day':
      return addDays(start, n);
    case 'week':
      return addDays(start, n * 7);
    case 'month':
      return addMonths(start, n);
    case 'year':
      return addMonths(start, n * 12);
    default:
      return start;
  }
}

export function cycleDays(c: Cycle): number {
  switch (c.unit) {
    case 'day':
      return c.every;
    case 'week':
      return c.every * 7;
    case 'month':
      return c.every * DAYS_PER_MONTH;
    case 'year':
      return c.every * 365.25;
    default:
      return Infinity;
  }
}

export function cycleLabel(c: Cycle): string {
  if (c.unit === 'lifetime') return t('core.cycle.lifetime');
  if (c.every === 1) return t(`core.cycle.every.${c.unit}`);
  if (c.unit === 'month' && c.every === 3) return t('core.cycle.quarterly');
  if (c.unit === 'month' && c.every === 6) return t('core.cycle.halfYearly');
  if (c.unit === 'year' && c.every === 2) return t('core.cycle.biennial');
  return t(`core.cycle.everyN.${c.unit}`, { count: c.every });
}

/** 金额后缀用的「每…」：/月、/季、/年、/买断 */
export function perLabel(s: Pick<Subscription, 'cycle'>): string {
  const { unit, every } = s.cycle;
  if (unit === 'lifetime') return t('report.per.lifetime');
  if (every === 1) return t(`report.per.${unit}`);
  if (unit === 'month' && every === 3) return t('report.per.quarter');
  if (unit === 'month' && every === 6) return t('report.per.halfYear');
  if (unit === 'year' && every === 2) return t('report.per.twoYears');
  return t(`report.per.n.${unit}`, { count: every });
}

export function cycleShort(c: Cycle): string {
  if (c.unit === 'lifetime') return t('core.cycle.once');
  const u = { day: 'd', week: 'w', month: 'mo', year: 'yr' }[c.unit];
  return c.every === 1 ? u : `${c.every}${u}`;
}

/** 收款、免收记录的结构：日期有效、至少抵扣一期、金额非负、币种为三位代码 */
function receivableError(r: { receipts?: unknown; waivers?: unknown }): string | undefined {
  const list = (v: unknown) => v == null || Array.isArray(v);
  if (!list(r.receipts) || !list(r.waivers)) return t('mcp.error.invalidInput', { field: 'receipts' });
  const bad = (x: { id?: unknown; date?: unknown; periods?: unknown }) =>
    typeof x?.id !== 'string' || !validDay(String(x.date)) || !Array.isArray(x.periods) || !x.periods.length || !x.periods.every((k) => validDay(String(k)));
  for (const x of (r.receipts as Receipt[] | undefined) ?? [])
    if (bad(x) || !Number.isFinite(x.amount) || x.amount < 0 || !CURRENCY_CODE.test(x.currency)) return t('mcp.error.invalidInput', { field: 'receipts' });
  for (const x of (r.waivers as Waiver[] | undefined) ?? []) if (bad(x)) return t('mcp.error.invalidInput', { field: 'waivers' });
}

/** 订阅基本字段的校验：有问题时返回错误文案（后台接口与 MCP 共用） */
export function subError(s: Subscription, subs?: readonly Subscription[]): string | undefined {
  if (!s.name?.trim()) return t('core.subError.name');
  if (!Number.isFinite(s.price) || s.price < 0) return t('core.subError.price');
  if (!validDay(s.start) || (s.share?.collectFrom && !validDay(s.share.collectFrom))) return t('core.subError.start');
  for (const p of [s, ...(Array.isArray(s.phases) ? s.phases : [])]) {
    if (p?.paymentHistory != null) {
      if (!Array.isArray(p.paymentHistory) || p.paymentHistory.some((h) => !h || !validDay(h.from))) {
        return t('mcp.error.invalidInput', { field: 'paymentHistory' });
      }
    }
  }
  const transfer = transferError(s) ?? meterError(s) ?? bundleError(s) ?? perkError(s) ?? resaleError(s);
  if (transfer) return transfer;
  for (const m of s.share?.members ?? []) {
    if (
      m.feeHistory != null &&
      (!Array.isArray(m.feeHistory) ||
        m.feeHistory.some(
          (p) =>
            !p ||
            !validDay(p.from) ||
            !Number.isFinite(p.fee) ||
            p.fee < 0 ||
            !CURRENCY_CODE.test(p.currency) ||
            // 买断合租沿用内部周期 LIFETIME_BILL_MONTHS，改规则时会写进历史
            !(validBillMonths(p.billEvery) || p.billEvery === LIFETIME_BILL_MONTHS) ||
            (p.share != null && (!Number.isFinite(p.share) || p.share < 0)),
        ))
    )
      return t('core.subError.price');
    if (m.leaveRefund != null) {
      const r = m.leaveRefund;
      if (!Number.isFinite(r.amount) || r.amount <= 0 || !CURRENCY_CODE.test(r.currency)) return t('core.subError.refundAmount');
      if (!m.left || !validDay(m.left) || !validDay(r.date) || r.date < memberSince(s, m)) return t('core.subError.refundDate');
      if (r.note != null && typeof r.note !== 'string') return t('mcp.error.invalidInput', { field: 'leave_refund.note' });
    }
    if (m.firstPeriod != null && !['prorate', 'full', 'free'].includes(m.firstPeriod)) return t('mcp.error.invalidFirstPeriod');
    if (m.firstAmount != null && (!Number.isFinite(m.firstAmount) || m.firstAmount < 0)) return t('core.subError.price');
    if (m.periodDues != null && (!Array.isArray(m.periodDues) || !m.periodDues.every((d) => validDay(d.from) && Number.isFinite(d.amount) && d.amount >= 0)))
      return t('mcp.error.invalidInput', { field: 'periodDues' });
    const records = receivableError(m);
    if (records) return records;
    if (m.restarts != null && (!Array.isArray(m.restarts) || !m.restarts.every(validDay))) return t('mcp.error.invalidInput', { field: 'restarts' });
  }
  if (s.proxy) {
    const records = receivableError(s.proxy);
    if (records) return records;
    if (
      s.proxy.charged != null &&
      (!Array.isArray(s.proxy.charged) ||
        s.proxy.charged.some(
          (c) =>
            !validDay(c.charge) ||
            (c.amount != null && (!Number.isFinite(c.amount) || c.amount < 0)) ||
            (c.currency != null && !CURRENCY_CODE.test(c.currency)),
        ))
    )
      return t('mcp.error.invalidInput', { field: 'charged' });
  }
  if (!s.cycle || !['day', 'week', 'month', 'year', 'lifetime'].includes(s.cycle.unit) || !Number.isInteger(s.cycle.every) || !(s.cycle.every >= 1))
    return t('core.subError.cycle');
  if (s.billing != null && s.billing !== 'postpaid') return t('mcp.error.invalidInput', { field: 'billing' });
  if (s.renewal != null && s.renewal !== 'manual') return t('mcp.error.invalidInput', { field: 'renewal' });
  if (s.settlement != null && s.settlement !== 'separate') return t('mcp.error.invalidInput', { field: 'settlement' });
  if (s.settledBefore != null && !validDay(s.settledBefore)) return t('mcp.error.invalidInput', { field: 'settledBefore' });
  const view = subs ? bundleView(s, subs) : s;
  for (const v of phaseSubs(view)) {
    if (v.billing != null && v.billing !== 'postpaid') return t('mcp.error.invalidInput', { field: 'billing' });
    if (v.renewal != null && v.renewal !== 'manual') return t('mcp.error.invalidInput', { field: 'renewal' });
    if (v.estimateFrom && !validDay(v.estimateFrom)) return t('core.subError.start');
    if (v.billingStart && !validDay(v.billingStart)) return t('core.subError.start');
    if ([v.chargeLeadDays, v.cancelLeadDays, v.renewalOffsetDays].some((n) => n != null && (!Number.isInteger(n) || n < 0 || n > 3660)))
      return t('core.renewal.invalid');
    if (
      v.renewalHistory?.some(
        (r, i, all) =>
          !validDay(r.from) ||
          (i > 0 && r.from <= all[i - 1].from) ||
          [r.chargeLeadDays, r.cancelLeadDays].some((n) => !Number.isInteger(n) || n < 0 || n > 3660),
      )
    )
      return t('core.renewal.invalid');
    if (v.contract != null && contractError(v.contract, v.cycle)) return t('core.contract.invalid');
    const error = stopError(v) ?? paymentError(v) ?? periodsError(v);
    if (error) return error;
  }
  return undefined;
}

/** 合同期格式：有开始日，期限是整月或整年且不短于付费周期，买断没有合同期；返回问题字段名 */
export function contractError(c: Contract, cycle: Cycle): string | undefined {
  if (!c || typeof c !== 'object') return 'contract';
  if (!validDay(c.start)) return 'contract.start';
  const term = c.term;
  if (!term || !['month', 'year'].includes(term.unit) || !Number.isInteger(term.every) || term.every < 1 || cycleDays(term) > 36525) return 'contract.term';
  if (c.renew != null && c.renew !== 'none') return 'contract.renew';
  if (c.noticeDays != null && (!Number.isInteger(c.noticeDays) || c.noticeDays < 0 || c.noticeDays > 3660)) return 'contract.noticeDays';
  if (!contractFits(term, cycle)) return 'contract.term';
  return undefined;
}

/** 合同期限不短于付费周期（1 年与 12 个月等长）；买断没有合同期 */
export function contractFits(term: Cycle, cycle: Cycle): boolean {
  return cycle.unit !== 'lifetime' && cycleDays(term) + 1e-6 >= cycleDays(cycle);
}

/**
 * 分开记的缴费指定的账单日必须是这个阶段真实存在的账单（账单日或服务日），不静默改成按先后抵扣；
 * 追踪起点及之后的缴费不能指定推算期（否则这部分会被丢掉）；早于追踪起点的缴费可以指定推算期，也可以预缴追踪起点及之后的账单。
 */
function periodsError(v: Subscription): string | undefined {
  const asked = (v.payments ?? []).flatMap((p) => p.periods ?? []);
  if (!asked.length || !isSeparate(v)) return undefined;
  const last = [...asked].sort().at(-1)!;
  const { bills, track } = settleBills(v, last, last);
  const known = new Map(bills.flatMap((b) => [[b.date, b] as const, [b.serviceDate ?? b.date, b] as const]));
  const ok = (v.payments ?? []).every((p) =>
    (p.periods ?? []).every((d) => {
      const b = known.get(d);
      return !!b && (p.date < track || b.status !== 'inferred');
    }),
  );
  return ok ? undefined : t('mcp.error.invalidInput', { field: 'periods' });
}

/**
 * 订阅与各阶段的字段格式问题：开始日、价格、币种、周期、结束日、下次扣款日、试用结束、暂停日、首期优惠、赠送期、标签与扣款币种。
 * 每项带上「字段 + 取值」作键，newShapeError 据此只拦本次新写入的问题。
 */
function shapeIssues(s: Subscription): Array<[key: string, error: string]> {
  const out: Array<[string, string]> = [];
  const add = (field: string, value: unknown, error: string) => out.push([`${field}:${JSON.stringify(value) ?? 'undefined'}`, error]);
  const isDay = (v: unknown): v is string => typeof v === 'string' && validDay(v);
  const day = (field: string, v: unknown) => {
    if (v != null && !isDay(v)) add(field, v, t('mcp.error.notDate', { what: field }));
  };
  day('trialEnd', s.trialEnd);
  day('pausedAt', s.pausedAt);
  if (s.pauses != null && !(Array.isArray(s.pauses) && s.pauses.every((p) => p && isDay(p.from) && isDay(p.to) && p.from < p.to)))
    add('pauses', s.pauses, t('mcp.error.invalidInput', { field: 'pauses' }));
  if (!Array.isArray(s.tags) || s.tags.some((x) => typeof x !== 'string')) add('tags', s.tags, t('mcp.error.invalidInput', { field: 'tags' }));
  if (s.settlement != null && s.settlement !== 'separate') add('settlement', s.settlement, t('mcp.error.invalidInput', { field: 'settlement' }));
  for (const p of [s, ...(Array.isArray(s.phases) ? s.phases : [])]) {
    if (!p || typeof p !== 'object') {
      add('phase', p, t('mcp.error.invalidInput', { field: 'phases' }));
      continue;
    }
    if (!isDay(p.start)) add('start', p.start, t('core.subError.start'));
    if (typeof p.price !== 'number' || !Number.isFinite(p.price) || p.price < 0) add('price', p.price, t('core.subError.price'));
    if (typeof p.currency !== 'string' || !CURRENCY_CODE.test(p.currency))
      add('currency', p.currency, t('mcp.error.unsupportedCurrency', { code: String(p.currency) }));
    const c = p.cycle;
    if (!c || !['day', 'week', 'month', 'year', 'lifetime'].includes(c.unit) || !Number.isInteger(c.every) || !(c.every >= 1))
      add('cycle', c, t('core.subError.cycle'));
    if (p.billing != null && p.billing !== 'postpaid') add('billing', p.billing, t('mcp.error.invalidInput', { field: 'billing' }));
    if (p.renewal != null && p.renewal !== 'manual') add('renewal', p.renewal, t('mcp.error.invalidInput', { field: 'renewal' }));
    day('end', p.end);
    if (isDay(p.end) && isDay(p.start) && p.end < p.start) add('end', [p.start, p.end], t('core.phase.endTooEarly'));
    day('nextDue', p.nextDue);
    if (p.intro != null) {
      day('intro.until', p.intro.until ?? null);
      if (typeof p.intro.price !== 'number' || !Number.isFinite(p.intro.price) || p.intro.price < 0)
        add('intro.price', p.intro.price, t('core.subError.price'));
    }
    if (p.bonus != null) {
      day('bonus.from', p.bonus.from ?? null);
      day('bonus.until', p.bonus.until ?? null);
      if (isDay(p.bonus.from) && isDay(p.bonus.until) && p.bonus.from >= p.bonus.until) add('bonus', [p.bonus.from, p.bonus.until], t('core.subError.bonus'));
    }
    // 扣款金额始终按所属方案的币种计；另写的币种会被忽略，卡上实扣的币种用 settled
    if (
      (p.fundingMethodId != null || p.viaMethodId != null) &&
      paymentRouteError({ methodId: p.methodId, viaMethodId: p.viaMethodId, fundingMethodId: p.fundingMethodId })
    ) {
      add(
        p.viaMethodId != null ? 'viaMethodId' : 'fundingMethodId',
        [p.methodId, p.viaMethodId, p.fundingMethodId],
        t('mcp.error.invalidInput', { field: p.viaMethodId != null ? 'viaMethodId' : 'fundingMethodId' }),
      );
    }
    if (p.paymentHistory != null) {
      if (
        !Array.isArray(p.paymentHistory) ||
        p.paymentHistory.some(
          (h) => !h || !isDay(h.from) || !!paymentRouteError({ methodId: h.methodId, viaMethodId: h.viaMethodId, fundingMethodId: h.fundingMethodId }),
        )
      ) {
        add('paymentHistory', p.paymentHistory, t('mcp.error.invalidInput', { field: 'paymentHistory' }));
      }
    }
    for (const pay of Array.isArray(p.payments) ? p.payments : []) {
      if (pay?.currency != null && pay.currency !== p.currency)
        add('payment.currency', [pay.date, pay.currency, p.currency], t('core.subError.paymentCurrency'));
      if (pay?.fundingMethodId != null || pay?.viaMethodId != null) {
        const effMethod = pay.methodId ?? paymentRouteAt(p, pay.date).methodId;
        // 来源写成入口自身：这一笔由入口自己出钱，不沿用所在阶段的来源
        const own = !!effMethod && pay.fundingMethodId === effMethod && pay.viaMethodId == null;
        if (!own && paymentRouteError({ methodId: effMethod, viaMethodId: pay.viaMethodId, fundingMethodId: pay.fundingMethodId })) {
          add(
            pay.viaMethodId != null ? 'payment.viaMethodId' : 'payment.fundingMethodId',
            [pay.date, effMethod, pay.viaMethodId, pay.fundingMethodId],
            t('mcp.error.invalidInput', { field: pay.viaMethodId != null ? 'viaMethodId' : 'fundingMethodId' }),
          );
        }
      }
    }
  }
  // 结束日含当天：等于下一段开始日会让两段在那天各扣一次，多半是把「到期日」当成了结束日；真要并行至少多出一天（switchPlan 的 keepUntil 同理）
  const phases = (Array.isArray(s.phases) ? s.phases : []).filter((p) => p && isDay(p.start));
  const starts = new Set(phases.map((p) => p.start));
  for (const p of phases) if (p.end && p.end > p.start && starts.has(p.end)) add('end', [p.start, p.end], t('core.phase.endOnNextStart'));
  return out;
}

/**
 * 整条写入的格式校验：只拦本次新引入的问题，previous 里原有的同一问题放行（与 subRefsError 的引用校验同一做法），
 * 已存的旧记录仍可编辑保存。导入、恢复备份不经过这里。
 */
export function newShapeError(previous: Subscription | undefined, next: Subscription): string | undefined {
  const known = new Set(previous ? shapeIssues(previous).map(([key]) => key) : []);
  return shapeIssues(next).find(([key]) => !known.has(key))?.[1];
}

// ---------- 阶段（换区 / 换套餐 / 断更续订） ----------

/** 暂停从哪天起生效。暂停中停用时记在 stop.pausedAt：暂停期间没发生的扣款不因停用而复活，后面续订也不影响这段 */
export function pausedFromOf(s: Pick<Subscription, 'status' | 'pausedAt' | 'stop'>): string | undefined {
  return s.status === 'paused' ? s.pausedAt : s.stop?.pausedAt;
}

/** 暂停默认从今天起；订阅还没开始时从开始日起 */
export const pauseDay = (s: Pick<Subscription, 'start'>, today: string): string => (today < s.start ? s.start : today);

/** day 是否落在已结束的暂停里：这段时间没发生的扣款，恢复后不再推算 */
function pausedOn(s: Pick<Subscription, 'pauses'>, day: string): boolean {
  return !!s.pauses?.some((p) => p.from <= day && day < p.to);
}

/** 已停用但日期未知：只有 cancelled / terminated 状态，没有 end 与 stop；之后不再预测，也不把任何一天当停用日 */
export const undatedStop = (s: Pick<Subscription, 'status' | 'end'>): boolean => (s.status === 'cancelled' || s.status === 'terminated') && !s.end;

/**
 * 把多阶段订阅展开成若干个单阶段的「虚拟订阅」，id 不变；无阶段时返回自身。
 * 阶段缺省在下一阶段开始前一天结束；显式的 end 可以晚于下一阶段的开始日（换区后旧区域预付到期前仍在跑），两段在时间上并行。
 */
export function phaseSubs(s: Subscription): Subscription[] {
  if (!s.phases?.length) return [s];
  const sorted = s.phases.slice().sort((a, b) => a.start.localeCompare(b.start));
  // 订阅整体的结束日、暂停日对所有阶段生效：之后才开始的计划阶段作废，跨过它的阶段（包括并行中的旧阶段）在那天截止
  const pausedAt = pausedFromOf(s);
  const stop = [s.end, pausedAt].filter(Boolean).sort()[0];
  // 暂停后才开始的阶段作废，但记过实付的留着，账不能丢
  const kept = stop ? sorted.filter((p, i) => i === 0 || p.start <= stop || (pausedAt && p.payments?.length)) : sorted;
  const lastStart = kept[kept.length - 1].start;
  return kept.map((p, i) => {
    const last = i === kept.length - 1;
    const natural = p.end ?? (last ? undefined : addDays(kept[i + 1].start, -1));
    // 并行中的旧阶段跑过了暂停日：同样在暂停日停下
    const paused = !last && (s.status === 'paused' || !!pausedAt) && !!natural && natural > lastStart && (!pausedAt || natural > pausedAt);
    // 已退订但没写结束日：与最后一段并行的旧阶段也一并视为退订
    const cancelled = !last && undatedStop(s) && !!natural && natural > lastStart;
    return {
      ...s,
      phases: undefined,
      expires: undefined,
      stop: p.stop ?? (last ? s.stop : undefined),
      start: p.start,
      billingStart: p.billingStart,
      renewal: p.renewal,
      chargeLeadDays: p.chargeLeadDays,
      cancelLeadDays: p.cancelLeadDays,
      renewalHistory: p.renewalHistory,
      renewalOffsetDays: p.renewalOffsetDays,
      contract: p.contract,
      end: s.end && (!natural || natural > s.end) ? s.end : natural,
      price: p.price,
      currency: p.currency,
      cycle: p.cycle,
      billing: p.billing,
      methodId: p.methodId,
      viaMethodId: p.viaMethodId,
      fundingMethodId: p.fundingMethodId,
      paymentHistory: p.paymentHistory,
      region: p.region,
      priceHistory: p.priceHistory,
      intro: p.intro,
      bonus: p.bonus,
      payments: p.payments,
      nextDue: p.nextDue,
      planned: p.planned,
      bundle: p.bundle,
      included: p.included,
      bundleAvail: p.bundleAvail,
      trialEnd: i === 0 ? s.trialEnd : undefined,
      status: last ? s.status : paused ? 'paused' : cancelled ? 'cancelled' : 'active',
      pausedAt: last ? s.pausedAt : paused ? pausedAt : undefined,
    };
  });
}

/** 两段之间空了几天以内不算断更（续费晚一两天、时区差之类） */
export function isGap(prevEnd: string | undefined, nextStart: string): boolean {
  return !!prevEnd && diffDays(prevEnd, nextStart) > 4;
}

/** 把阶段排进并行轨道：与前面仍在跑的段重叠时放到下一条轨道，返回每段的轨道号（0 起）；没有结束日的段视为一直延续 */
export function phaseLanes(vs: Array<{ start: string; end?: string }>): number[] {
  const laneEnd: string[] = [];
  return vs.map((v) => {
    // 同一天交接（旧段结束日 = 新段开始日）是换套餐，不是并行：接在刚结束的那一行，而不是最早空出来的行
    let l = -1;
    laneEnd.forEach((e, i) => {
      if (e <= v.start && (l < 0 || e > laneEnd[l])) l = i;
    });
    if (l < 0) l = laneEnd.length;
    laneEnd[l] = v.end ?? '9999-12-31';
    return l;
  });
}

/** 第 i 段开始前，前面各段最晚跑到哪天；有一直延续的段时返回 undefined。断更看它：并行的旧段还没到期就不算断 */
export function coveredUntil(vs: Array<{ start: string; end?: string }>, i: number): string | undefined {
  let m = '';
  for (const v of vs.slice(0, i)) {
    if (!v.end) return undefined;
    if (v.end > m) m = v.end;
  }
  return m || undefined;
}

/** 实际在订的天数（并行的阶段不重复计，截到 today），以及中间没有任何阶段在跑的断更空档 */
export function servedTime(s: Subscription, today: string): { days: number; gaps: Array<{ from: string; to: string; days: number }> } {
  const vs = phaseSubs(s);
  // 存在跟随主订阅的阶段时，先按各段与父订阅覆盖区的交集全局归并再计天数与断档（避免父断档期间被其他并行独立段覆盖时漏计）
  if (vs.some((v) => v.bundleAvail)) {
    const raw: Array<{ from: string; to?: string }> = [];
    for (const v of vs) {
      const manualEnd = !v.end && isManual(v) ? manualDueOf(v) : undefined;
      const capEnd = v.end ?? (manualEnd ? addDays(manualEnd, -1) : undefined);
      if (v.bundleAvail) {
        raw.push(...intersectSpans(v.start, capEnd, v.bundleAvail));
      } else {
        raw.push({ from: v.start, ...(capEnd ? { to: capEnd } : {}) });
      }
    }
    const merged = mergeInclusiveSpans(raw);
    let days = 0;
    const gaps: Array<{ from: string; to: string; days: number }> = [];
    merged.forEach((sp, i) => {
      if (i > 0 && merged[i - 1].to) {
        const gapStart = addDays(merged[i - 1].to!, 1);
        if (gapStart < sp.from) gaps.push({ from: gapStart, to: sp.from, days: diffDays(gapStart, sp.from) });
      }
      if (sp.from > today) return;
      const b = sp.to && sp.to < today ? addDays(sp.to, 1) : today;
      if (b > sp.from) days += diffDays(sp.from, b);
    });
    return { days, gaps };
  }
  let days = 0;
  let cursor = '';
  const gaps: Array<{ from: string; to: string; days: number }> = [];
  vs.forEach((v, i) => {
    const until = i > 0 ? coveredUntil(vs, i) : undefined;
    const gapStart = until ? addDays(until, 1) : undefined;
    if (gapStart && gapStart < v.start) gaps.push({ from: gapStart, to: v.start, days: diffDays(gapStart, v.start) });
    if (v.start > today) return;
    const a = cursor > v.start ? cursor : v.start;
    const manualEnd = !v.end && isManual(v) ? manualDueOf(v) : undefined;
    const b = v.end && v.end < today ? addDays(v.end, 1) : manualEnd && manualEnd < today ? manualEnd : today;
    if (b > a) {
      days += diffDays(a, b);
      cursor = b;
    }
  });
  return { days, gaps };
}

/**
 * 已付款覆盖的在订天数：预付费的扣款买的是之后一期，均摊时分母要算到已付那期结束，
 * 不然扣款当天会把整期费用摊进已过去的日子（订满 1 个月、付了 2 期，算成每月 2 期）。后付费、买断不受影响
 */
export function paidServedDays(s: Subscription, charges: Array<Pick<Charge, 'sub' | 'date' | 'serviceDate' | 'kind' | 'projected'>>, today: string): number {
  let through = today;
  for (const c of charges) {
    if (c.kind || c.projected || c.date > today || isPostpaid(c.sub) || c.sub.cycle.unit === 'lifetime') continue;
    let until = chargeServicePeriod(c.sub, c.date, c.serviceDate).until;
    // 阶段提前结束：覆盖期截到阶段末，不把之后另一段的日子算进这笔钱
    if (c.sub.end && until > addDays(c.sub.end, 1)) until = addDays(c.sub.end, 1);
    if (until > through) through = until;
  }
  return servedTime(s, through).days;
}

/** day 当天同时在跑的所有阶段，按开始日排列（换区后旧区域还没到期时会有多个）；无阶段的订阅总是返回自身 */
export function activePhases(s: Subscription, day: string): Subscription[] {
  if (!s.phases?.length) return [s];
  return phaseSubs(s).filter((v) => v.start <= day && (!v.end || v.end >= day));
}

/** day 当天所处的阶段：并行时取最晚开始的那段；处在断更空档或尚未开始时返回 undefined（无阶段的订阅总是返回自身） */
export function phaseAt(s: Subscription, day: string): Subscription | undefined {
  return activePhases(s, day).pop();
}

/** 当前生效的阶段（并行时取最晚开始的那段）；没有生效的取最近的一个 */
export function currentPhase(s: Subscription, day: string): Subscription {
  const vs = phaseSubs(s);
  return phaseAt(s, day) ?? vs.filter((v) => v.start <= day).pop() ?? vs[0];
}

// ---------- 订阅状态 ----------

/** 订阅在 day 当天是否仍处于计费关系中（不考虑暂停） */
function isLive(s: Subscription, day: string): boolean {
  if (undatedStop(s)) return false;
  if (s.end && s.end < day) return false;
  return true;
}

/**
 * 待生效的变更：今天之后才开始的第一个阶段（换区、换支付方式、断更后约好的续订）；
 * 没有阶段的订阅若开始日在未来，返回自身（未来某天才开始订阅、前面有免费期等）
 */
export function upcomingPhase(s: Subscription, today: string): Subscription | undefined {
  if (!s.phases?.length) return s.start > today ? s : undefined;
  return phaseSubs(s).find((v) => v.start > today);
}

export function effectiveStatus(s: Subscription, today: string): 'upcoming' | 'active' | 'trial' | 'paused' | 'ending' | 'ended' | 'terminated' | 'lifetime' {
  if (s.phases?.length) {
    const vs = phaseSubs(s);
    const v = phaseAt(s, today);
    if (v) {
      const st = effectiveStatus(v, today);
      // 已经排好下一阶段（换区 / 换套餐 / 换支付方式，中间空几天也算），不算到期不续
      const next = vs[vs.findIndex((x) => x.start === v.start) + 1];
      return st === 'ending' && next ? 'active' : st;
    }
    if (vs.some((x) => x.start > today)) return vs[0].start > today ? 'upcoming' : 'paused'; // 尚未开始，或断更中已安排续订
    return effectiveStatus(vs[vs.length - 1], today);
  }
  if (s.bundleAvail) {
    const avail = s.bundleAvail;
    if (s.stop && s.stop.date <= today) return s.stop.kind === 'terminate' ? 'terminated' : 'ended';
    if (undatedStop(s)) return s.status === 'terminated' ? 'terminated' : 'ended';
    if (avail.undatedStop) return 'ended';
    // 子阶段自身结束日已过，直接已结束（即使父订阅尚未开始也不能算 upcoming）
    if (s.end && s.end < today) return 'ended';
    const eff = intersectSpans(s.start, s.end, avail);
    if (!eff.length) return 'ended';
    const effStart = eff[0].from;
    const effOpen = eff.some((sp) => !sp.to);
    const effEnd = effOpen ? undefined : eff.at(-1)!.to;
    if (today < effStart) return 'upcoming';
    if (!effOpen && effEnd && today > effEnd) return 'ended';
    if (s.status === 'paused' && (!s.pausedAt || s.pausedAt <= today)) return 'paused';
    if (availPausedOn(avail, today) || !availInSpan(avail, today)) return 'paused';
    if (isFreeBundlePhase(s) && avail.trial && today >= avail.trial.from && today < avail.trial.until) return 'trial';
    if (s.status === 'trial' && s.trialEnd && s.trialEnd > today) return 'trial';
    if (displayCycle(s, today).unit === 'lifetime') return 'lifetime';
    if (s.end || !effOpen) return 'ending';
    return 'active';
  }
  if (s.start > today) return 'upcoming';
  if (s.stop && s.stop.date <= today) return s.stop.kind === 'terminate' ? 'terminated' : 'ended';
  if (s.status === 'terminated' && !s.stop) return 'terminated';
  if (s.cycle.unit === 'lifetime') return 'lifetime';
  // 暂停日还没到：这之前照常计费，状态也照常
  if (s.status === 'paused' && (!s.pausedAt || s.pausedAt <= today)) return 'paused';
  if (!isLive(s, today)) return 'ended';
  if (s.status === 'trial' && s.trialEnd && s.trialEnd > today) return 'trial';
  if (s.end) return 'ending';
  return 'active';
}

/** 已停止（到期结束或被服务商停用）：effectiveStatus 为 ended / terminated */
export function isStopped(status: string): boolean {
  return status === 'ended' || status === 'terminated';
}

export function priceAt(s: Subscription, day: string): number {
  if (s.phases?.length) return priceAt(currentPhase(s, day), day);
  if (s.intro && day < s.intro.until) return s.intro.price;
  if (!s.priceHistory?.length) return s.price;
  const hist = s.priceHistory.slice().sort((a, b) => a.from.localeCompare(b.from));
  // 历史价：取 from<=day 的最后一个；早于首个历史点时用首个点
  let p = hist[0].amount;
  for (const h of hist) if (h.from <= day) p = h.amount;
  return p;
}

/**
 * 当前展示价：与 monthlyGross(s, today) 同一口径，始终返回今天生效的价格
 * （未开始取起始日，已停止取停止日/结束日），避免未来调价或首期优惠到期价提前混入当前标价。
 */
export function currentPrice(s: Subscription, today: string): number {
  const cur = currentPhase(s, today);
  const st = effectiveStatus(s, today);
  if (st === 'upcoming') return priceAt(cur, cur.start);
  if (isStopped(st)) {
    const stopDay = cur.stop?.date ?? cur.end;
    return priceAt(cur, stopDay && stopDay < today ? stopDay : today);
  }
  return priceAt(cur, today);
}

export interface UpcomingPriceChange {
  kind: 'price' | 'intro' | 'phase';
  date: string;
  planned?: boolean;
  currentPrice: number;
  currentCurrency: string;
  currentCycle: Cycle;
  nextPrice: number;
  nextCurrency: string;
  nextCycle: Cycle;
  sameCurrency: boolean;
  /** 同币种且当前年化大于 0 时的变动比例（正数为涨价，负数为降价） */
  pct?: number;
  /** 同币种年化差额（nextAnnual - currentAnnual） */
  annualDiff?: number;
  /** 1 涨价（loss），-1 降价（gain），0 持平或跨币种不可直比 */
  direction: -1 | 0 | 1;
}

const DAYS_PER_YEAR = DAYS_PER_MONTH * 12;

function annualizedPrice(price: number, cycle: Cycle): number {
  const days = cycleDays(cycle);
  return Number.isFinite(days) && days > 0 ? (price * DAYS_PER_YEAR) / days : NaN;
}

const pricingDay = (c: Charge) => (isPostpaid(c.sub) ? (c.serviceDate ?? c.date) : c.date);

/**
 * 生效后 12 个月内仍有后续排期调价、首期优惠到期或顺接阶段切换时，按实际排期扣款累计满一年成本，
 * 避免仅把首次新价简单年化而忽略同年后续已排期价格（例如保险首期与其余 11 期金额不同）。
 * 覆盖不足一年、阶段中途切换/重叠/断档、含未确认计划阶段、存在暂停/赠送/附赠缺口、跨币种或转为买断/免费附赠时返回 undefined，回退单价年化。
 */
function scheduledNextAnnual(
  s: Subscription,
  cur: Subscription,
  best: { kind: UpcomingPriceChange['kind']; date: string; planned?: boolean; nextPrice: number; nextCurrency: string; nextCycle: Cycle },
  today: string,
): number | undefined {
  const firstDays = cycleDays(best.nextCycle);
  if (!Number.isFinite(firstDays) || firstDays <= 0 || best.date >= '9998-01-01') return undefined;

  const vs = phaseSubs(s);
  const startIdx = best.kind === 'phase' ? vs.findIndex((v) => v.start === best.date) : vs.findIndex((v) => v.start === cur.start);
  if (startIdx < 0) return undefined;
  const tail = vs.slice(startIdx);
  const firstPhase = tail[0];
  const hasLaterChange =
    tail.length > 1 || (firstPhase.intro != null && firstPhase.intro.until > best.date) || !!firstPhase.priceHistory?.some((h) => h.from > best.date);
  if (!hasLaterChange) return undefined;

  const scheduleOf = (v: Subscription) => (isSeparate(v) ? billsOnly(v) : v);
  const findTo = addFutureDays(best.date, Math.ceil(firstDays) * 2 + (firstPhase.renewalOffsetDays ?? 0) + 10);
  const first = chargesBetween(scheduleOf(firstPhase), best.date, findTo, today)
    .filter((c) => !c.kind && pricingDay(c) >= best.date)
    .sort((a, b) => pricingDay(a).localeCompare(pricingDay(b)) || a.date.localeCompare(b.date))[0];
  if (!first) return undefined;

  const winStart = pricingDay(first);
  if (winStart >= '9998-01-01') return undefined;
  const winEndExclusive = addMonths(winStart, 12);
  const winLastDay = addDays(winEndExclusive, -1);

  const windowPhases = tail.filter((v, i) => i === 0 || v.start < winEndExclusive);
  for (let i = 0; i < windowPhases.length; i++) {
    const v = windowPhases[i];
    if (v.currency !== best.nextCurrency || v.cycle.unit === 'lifetime' || isFreeBundlePhase(v) || isManual(v)) return undefined;
    if (i > 0 && !best.planned && v.planned) return undefined;
    if (v.pauses?.some((p) => p.from < winEndExclusive && p.to > winStart)) return undefined;
    if (v.bonus && validDay(v.bonus.from) && validDay(v.bonus.until) && v.bonus.from < winEndExclusive && v.bonus.until > winStart) return undefined;
    const sliceFrom = v.start > winStart ? v.start : winStart;
    const sliceTo = i + 1 < windowPhases.length ? windowPhases[i + 1].start : winEndExclusive;
    if (v.bundleAvail && sliceFrom < sliceTo && availActiveDays(v.bundleAvail, sliceFrom, sliceTo) < diffDays(sliceFrom, sliceTo)) return undefined;
    if (i + 1 < windowPhases.length) {
      const next = windowPhases[i + 1];
      if (v.start >= next.start || !v.end || v.end >= next.start || addDays(v.end, 1) < next.start) return undefined;
    } else {
      const pausedFrom = pausedFromOf(v);
      if ((v.end && v.end < winLastDay) || (v.stop && v.stop.date < winLastDay) || (pausedFrom && pausedFrom < winEndExclusive)) return undefined;
    }
  }

  const hasChangeInWindow =
    windowPhases.length > 1 ||
    (firstPhase.intro != null && firstPhase.intro.until > best.date && firstPhase.intro.until < winEndExclusive) ||
    !!firstPhase.priceHistory?.some((h) => h.from > best.date && h.from < winEndExclusive);
  if (!hasChangeInWindow) return undefined;

  const maxLag = windowPhases.reduce((m, v) => Math.max(m, isPostpaid(v) ? Math.ceil(cycleDays(v.cycle)) + (v.renewalOffsetDays ?? 0) : 0), 0);
  const queryTo = addFutureDays(winEndExclusive, maxLag + 2);
  const all = windowPhases
    .flatMap((v, i) => {
      const nextStart = i + 1 < windowPhases.length ? windowPhases[i + 1].start : undefined;
      return chargesBetween(scheduleOf(v), winStart, queryTo, today).map((charge) => ({ charge, nextStart }));
    })
    .filter(({ charge }) => !charge.kind && pricingDay(charge) >= winStart && pricingDay(charge) <= winEndExclusive)
    .sort((a, b) => pricingDay(a.charge).localeCompare(pricingDay(b.charge)) || a.charge.date.localeCompare(b.charge.date));

  const inWindow = all.filter(({ charge }) => pricingDay(charge) < winEndExclusive);
  const boundaryEntry = all.find(({ charge }) => pricingDay(charge) === winEndExclusive);

  let covered = 0;
  let total = 0;
  for (const { charge: c, nextStart } of inWindow) {
    if (nextStart && chargeServicePeriod(c.sub, c.date, c.serviceDate).until > nextStart) return undefined;
    const days = cycleDays(c.sub.cycle);
    if (!Number.isFinite(days) || days <= 0) return undefined;
    const rem = DAYS_PER_YEAR - covered;
    if (rem <= 1e-9) break;
    if (days <= rem + 1e-9) {
      total += c.amount;
      covered += days;
    } else {
      total += c.amount * (rem / days);
      covered = DAYS_PER_YEAR;
      break;
    }
  }

  // 平年 365 天按日周期差 0.25 天时，从满一年边界当天那笔按比例补足
  if (DAYS_PER_YEAR - covered > 1e-6 && DAYS_PER_YEAR - covered <= 1 + 1e-6 && boundaryEntry) {
    const days = cycleDays(boundaryEntry.charge.sub.cycle);
    if (Number.isFinite(days) && days > 0) {
      total += boundaryEntry.charge.amount * ((DAYS_PER_YEAR - covered) / days);
      covered = DAYS_PER_YEAR;
    }
  }

  return Math.abs(covered - DAYS_PER_YEAR) <= 1e-6 ? total : undefined;
}

/**
 * 最近一次尚未生效的价格变动：统一涵盖首期优惠到期、同阶段未来 priceHistory 与 upcomingPhase。
 * 已停止、买断、未开始或免费附赠订阅返回 undefined；到期不续且在变更日及之后已无扣款时也不误报。
 */
export function upcomingPriceChange(s: Subscription, today: string): UpcomingPriceChange | undefined {
  const st = effectiveStatus(s, today);
  if (isStopped(st) || st === 'lifetime' || st === 'upcoming' || st === 'paused') return undefined;
  const cur = currentPhase(s, today);
  if (isFreeBundlePhase(cur)) return undefined;
  const curPrice = currentPrice(s, today);
  const up = upcomingPhase(s, today);

  type Candidate = {
    kind: UpcomingPriceChange['kind'];
    date: string;
    planned?: boolean;
    nextPrice: number;
    nextCurrency: string;
    nextCycle: Cycle;
  };
  const candidates: Candidate[] = [];

  const samePhaseWillCharge = (from: string, untilExclusive?: string): boolean => {
    if (up && from >= up.start) return false;
    if (cur.end && from > cur.end) return false;
    const upper = [cur.end, up ? addDays(up.start, -1) : undefined, untilExclusive ? addDays(untilExclusive, -1) : undefined]
      .filter((d): d is string => !!d)
      .sort()[0];
    if (!upper) return true;
    if (upper < from) return false;
    const sched = isSeparate(cur) ? billsOnly(cur) : cur;
    const lag = isPostpaid(sched) ? Math.ceil(cycleDays(sched.cycle)) + (sched.renewalOffsetDays ?? 0) + 2 : 0;
    const queryTo = lag > 0 ? addFutureDays(upper, lag) : upper;
    return chargesBetween(sched, from, queryTo, today).some((c) => !c.kind && pricingDay(c) >= from && pricingDay(c) <= upper);
  };

  const sortedHist = cur.priceHistory?.length ? cur.priceHistory.slice().sort((a, b) => a.from.localeCompare(b.from)) : [];

  if (cur.intro && cur.intro.until > today) {
    const nextHistAfterIntro = sortedHist.find((h) => h.from > cur.intro!.until)?.from;
    if (samePhaseWillCharge(cur.intro.until, nextHistAfterIntro)) {
      const nextPrice = priceAt(cur, cur.intro.until);
      if (Math.abs(nextPrice - curPrice) > 1e-9) {
        candidates.push({ kind: 'intro', date: cur.intro.until, nextPrice, nextCurrency: cur.currency, nextCycle: cur.cycle });
      }
    }
  }

  for (let i = 0; i < sortedHist.length; i++) {
    const h = sortedHist[i];
    if (h.from <= today) continue;
    if (cur.intro && h.from < cur.intro.until) continue;
    const nextFrom = sortedHist[i + 1]?.from;
    if (!samePhaseWillCharge(h.from, nextFrom)) continue;
    const nextPrice = priceAt(cur, h.from);
    if (Math.abs(nextPrice - curPrice) > 1e-9) {
      candidates.push({ kind: 'price', date: h.from, nextPrice, nextCurrency: cur.currency, nextCycle: cur.cycle });
      break;
    }
  }

  if (up && up.start > today) {
    const nextPrice = priceAt(up, up.start);
    const changed = Math.abs(nextPrice - curPrice) > 1e-9 || up.currency !== cur.currency || cycleDays(up.cycle) !== cycleDays(cur.cycle);
    if (changed) {
      candidates.push({
        kind: 'phase',
        date: up.start,
        planned: !!up.planned,
        nextPrice,
        nextCurrency: up.currency,
        nextCycle: up.cycle,
      });
    }
  }

  if (!candidates.length) return undefined;
  candidates.sort((a, b) => a.date.localeCompare(b.date));
  const best = candidates[0];
  const sameCurrency = best.nextCurrency === cur.currency;
  const curAnnual = annualizedPrice(curPrice, cur.cycle);
  const singleNextAnnual = annualizedPrice(best.nextPrice, best.nextCycle);
  const nextAnnual = sameCurrency && Number.isFinite(singleNextAnnual) ? (scheduledNextAnnual(s, cur, best, today) ?? singleNextAnnual) : singleNextAnnual;
  let pct: number | undefined;
  let annualDiff: number | undefined;
  let direction: -1 | 0 | 1 = 0;
  if (sameCurrency && Number.isFinite(curAnnual) && Number.isFinite(nextAnnual)) {
    const diff = nextAnnual - curAnnual;
    annualDiff = Math.abs(diff) < 1e-9 ? 0 : diff;
    pct = curAnnual > 1e-9 ? annualDiff / curAnnual : undefined;
    direction = annualDiff > 1e-9 ? 1 : annualDiff < -1e-9 ? -1 : 0;
  }
  return {
    kind: best.kind,
    date: best.date,
    ...(best.planned ? { planned: true } : {}),
    currentPrice: curPrice,
    currentCurrency: cur.currency,
    currentCycle: cur.cycle,
    nextPrice: best.nextPrice,
    nextCurrency: best.nextCurrency,
    nextCycle: best.nextCycle,
    sameCurrency,
    pct,
    annualDiff,
    direction,
  };
}

export interface Charge {
  sub: Subscription;
  date: string;
  amount: number; // 原币
  currency: string;
  /** 预测的未来扣款 */
  projected: boolean;
  kind?: Payment['kind'];
  /** 卡上实际扣的币种与金额 */
  settled?: Payment['settled'];
  note?: string;
  /** 本笔续费购买的服务起点，与现金日期分开。 */
  serviceDate?: string;
  /** 这一笔单独记的支付方式；缺省用所属阶段的，读取用 chargeMethodId() */
  methodId?: string;
  /** 三跳扣款链路中的中间转发通道；读取用 chargeViaMethodId() */
  viaMethodId?: string;
  /** 这一笔经中间通道时实际扣款的最终资金来源；读取用 chargeFundingMethodId() */
  fundingMethodId?: string;
  /** 这一笔由几个来源合付；读取用 chargeSources() */
  funding?: Payment['funding'];
  /** 账单与缴费分开记：结清这期账单（date 为账单日）的那笔缴费的实际日期 */
  paidOn?: string;
  /** 合并账单保留各次缴费的折算依据，仅派生，不写入存储。 */
  valuationParts?: Array<Pick<Charge, 'amount' | 'currency' | 'date' | 'projected' | 'paidOn' | 'settled'>>;
  /** 账单与缴费分开记：账单未缴的部分；overdue 为账单日已过 */
  unpaid?: 'due' | 'overdue';
  /** 账单与缴费分开记的实际缴费（cashChargesBetween）：记下的指定账单（Payment.periods），修改时原样带回 */
  periods?: string[];
  /** 同上：这笔缴费实际分到的账单日 */
  settles?: string[];
  /** 计算范围之外尚待分配的实付金额，沿用本笔的币种。 */
  allocationPending?: number;
}

/** 一笔扣款实际用的扣款入口（通道或直刷卡）：拆分付款取金额最大的来源，否则单笔覆盖优先，再按扣款日查路由历史 */
export const chargeMethodId = (c: Pick<Charge, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'sub' | 'funding' | 'date'>) =>
  c.funding?.length ? c.funding.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a)).methodId : resolveChargeRoute(c.sub, c.date, c).methodId;

/** 一笔扣款三跳链路中的中间转发通道（如 国区 App Store → 微信支付 → 招行卡 中的微信支付） */
export const chargeViaMethodId = (c: Pick<Charge, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'sub' | 'funding' | 'date'>) =>
  c.funding?.length ? undefined : resolveChargeRoute(c.sub, c.date, c).viaMethodId;

/** 一笔扣款经中间通道时的最终资金来源（单笔已手动拆分成 funding 时返回 undefined） */
export const chargeFundingMethodId = (c: Pick<Charge, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'sub' | 'funding' | 'date'>) =>
  c.funding?.length ? undefined : resolveChargeRoute(c.sub, c.date, c).fundingMethodId;

/** 一笔扣款各来源及所占比例（合计为 1）；未拆分时只有 chargeMethodId() 一个来源 */
export function chargeSources(
  c: Pick<Charge, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'sub' | 'funding' | 'amount' | 'date'>,
): Array<{ methodId: string | undefined; share: number }> {
  if (!c.funding?.length) return [{ methodId: chargeMethodId(c), share: 1 }];
  const total = c.funding.reduce((a, f) => a + f.amount, 0);
  return c.funding.map((f) => ({ methodId: f.methodId, share: total ? f.amount / total : 1 / c.funding!.length }));
}

/** 一笔扣款按视角展开来源：'funding' 取最终出钱资金池（3 跳与 2 跳均落到 fundingMethodId），'channel' 取直接扣款入口 */
export function chargeEffectiveSources(
  c: Pick<Charge, 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'sub' | 'funding' | 'amount' | 'date'>,
  basis: 'funding' | 'channel' = 'channel',
): Array<{ methodId: string | undefined; channelId: string | undefined; viaMethodId: string | undefined; fundingMethodId: string | undefined; share: number }> {
  if (c.funding?.length) {
    const total = c.funding.reduce((a, f) => a + f.amount, 0);
    return c.funding.map((f) => ({
      methodId: f.methodId,
      channelId: f.methodId,
      viaMethodId: undefined,
      fundingMethodId: undefined,
      share: total ? f.amount / total : 1 / c.funding!.length,
    }));
  }
  const route = resolveChargeRoute(c.sub, c.date, c);
  return [
    {
      methodId: basis === 'funding' ? (route.fundingMethodId ?? route.methodId) : route.methodId,
      channelId: route.methodId,
      viaMethodId: route.viaMethodId,
      fundingMethodId: route.fundingMethodId,
      share: 1,
    },
  ];
}

/** 资金拆分：至少两个不同来源，与本笔同号且不为零，合计等于本笔金额；失败的扣款和单独记的 methodId 不能同时拆分 */
export function fundingError(p: Payment): string | undefined {
  if (p.funding == null) return undefined;
  const parts = p.funding;
  if (
    !Array.isArray(parts) ||
    parts.length < 2 ||
    p.kind === 'failed' ||
    p.methodId != null ||
    p.viaMethodId != null ||
    p.fundingMethodId != null ||
    parts.some(
      (f) => !f || typeof f.methodId !== 'string' || !f.methodId || !Number.isFinite(f.amount) || f.amount === 0 || Math.sign(f.amount) !== Math.sign(p.amount),
    ) ||
    new Set(parts.map((f) => f.methodId)).size !== parts.length
  )
    return t('core.subError.funding');
  if (Math.abs(parts.reduce((a, f) => a + f.amount, 0) - p.amount) > 0.005) return t('core.subError.fundingSum');
  return undefined;
}

/** 后付费：每个周期边界为刚用完的上一期出账单，开始日本身不扣款；买断不适用 */
export function isPostpaid(s: Pick<Subscription, 'billing' | 'cycle'>): boolean {
  return s.billing === 'postpaid' && s.cycle.unit !== 'lifetime';
}

/** 规则修改只影响尚未发生的扣款；已扣过的服务边界不重复收费。 */
function renewalDate(s: Subscription, boundary: string, initial = false): string {
  if (initial) return boundary;
  const service = s.renewalOffsetDays ? addDays(boundary, s.renewalOffsetDays) : boundary;
  const history = s.renewalHistory;
  if (!history?.length) return s.chargeLeadDays ? addDays(service, -s.chargeLeadDays) : service;
  let date = addDays(service, -history[0].chargeLeadDays);
  for (const rule of history.slice(1)) {
    if (date < rule.from) break;
    const proposed = addDays(service, -rule.chargeLeadDays);
    date = proposed < rule.from ? rule.from : proposed;
  }
  return date;
}

export function renewalRuleAt(s: Subscription, day: string): RenewalRule {
  return (
    s.renewalHistory?.findLast((r) => r.from <= day) ?? {
      from: s.start,
      chargeLeadDays: s.chargeLeadDays ?? 0,
      cancelLeadDays: s.cancelLeadDays ?? 0,
    }
  );
}

/** 原计费锚点：试用中取试用结束日（首个付费日），否则取保留的原计费起点或开始日 */
function billingAnchor(s: Subscription): string {
  return s.status === 'trial' && s.trialEnd ? s.trialEnd : (s.billingStart ?? s.start);
}

/** 当前与历史续费规则里最长的提前扣款天数 */
export function maxChargeLead(s: Subscription): number {
  return Math.max(s.chargeLeadDays ?? 0, ...(s.renewalHistory ?? []).map((r) => r.chargeLeadDays));
}

/** 开始日前移后，允许沿原计费锚点向前查找新增的周期。 */
function firstCycle(s: Subscription, anchor: string): number {
  return anchor === s.billingStart && s.start < anchor ? Math.floor(diffDays(anchor, s.start) / cycleDays(s.cycle)) - 2 : 0;
}

/** 取最接近指定日期的一期。每次都从同一个起点计算，避免 31 日经过短月后变成 28 日。 */
function nearestCycle(anchor: string, cycle: Cycle, day: string, dateAt: (k: number) => string): number {
  const guess = Math.round(diffDays(anchor, day) / cycleDays(cycle));
  return [guess - 1, guess + 1].reduce((best, k) => (Math.abs(diffDays(dateAt(k), day)) < Math.abs(diffDays(dateAt(best), day)) ? k : best), guess);
}

/** 已有流水时只补到原先记录覆盖的那一期。对齐的是补算的截止边界，之后的实付和到期日均独立。 */
export function alignedHistoryBoundary(start: string, cycle: Cycle, original: string): string {
  const at = (k: number) => nthCharge(start, cycle, k);
  return at(Math.max(0, nearestCycle(start, cycle, original, at)));
}

/** 将实付/nextDue 的现金日期恢复为原服务锚点，保留月底日号。 */
export function renewalAnchor(s: Subscription, anchor: string): string {
  const original = billingAnchor(s);
  const first = firstCycle(s, original);
  const guess = Math.max(first, Math.round(diffDays(original, anchor) / cycleDays(s.cycle)));
  for (let k = Math.max(first, guess - 2); k <= guess + Math.ceil(maxChargeLead(s) / cycleDays(s.cycle)) + 2; k++) {
    const boundary = nthCharge(original, s.cycle, k);
    if (renewalDate(s, boundary, k === 0 && !isPostpaid(s)) === anchor) return original;
  }
  return addDays(anchor, (renewalRuleAt(s, anchor).chargeLeadDays ?? 0) - (s.renewalOffsetDays ?? 0));
}

/** due 这一期的上一个扣款日，沿 due 所在的计费锚点算，保留月底日号。 */
export function chargeBefore(s: Subscription, due: string): string {
  const original = billingAnchor(s);
  const anchor = renewalAnchor(s, due);
  const guess = Math.round(diffDays(anchor, due) / cycleDays(s.cycle));
  const span = Math.ceil(maxChargeLead(s) / cycleDays(s.cycle)) + 2;
  const cash = (k: number) => {
    const boundary = nthCharge(anchor, s.cycle, k);
    return renewalDate(s, boundary, boundary === original && !isPostpaid(s));
  };
  for (let k = guess - span; k <= guess + span; k++) if (cash(k) === due) return cash(k - 1);
  return nthCharge(due, s.cycle, -1);
}

/** 服务从 service 开始的那一期，它的扣款日。 */
export function chargeOfService(s: Subscription, service: string): string {
  return service === billingAnchor(s) ? service : renewalDate(s, addDays(service, -(s.renewalOffsetDays ?? 0)));
}

/**
 * 旧版提前记账没有顺延 nextDue，准时记账也不更新它，所以存储的 nextDue 常常落后。从最后一笔续费往前找：
 * 连续几期都落在到期前半个周期内，再往前有一笔结清了上一期（排除一直晚付的），就按提前续费计算。
 * 只影响计算，不改存储；下次保存这一段时才写入记录。付款较早的识别不了，重新保存那一笔即可；确实是额外费用的改记成补差。
 */
export function settleLegacyEarly(s: Subscription): Subscription {
  if (!s.nextDue || !s.payments?.length || s.cycle.unit === 'lifetime' || isPostpaid(s)) return s;
  const renewals = s.payments.filter((p) => !p.kind).sort((a, b) => a.date.localeCompare(b.date));
  const last = renewals.at(-1);
  const stopped = s.stop?.date ?? pausedFromOf(s);
  if (!last || last.serviceDate || (stopped && last.date >= stopped)) return s;
  // 存储的 trial 到期后不会自动改写：按试用结束日判断这笔是否已在计费期
  if (s.status === 'trial' && !(s.trialEnd && last.date >= s.trialEnd)) return s;
  // 没写日期的暂停、退订算不出账期，不动
  if (!stopped && (s.status === 'paused' || undatedStop(s))) return s;
  // 按没有停止、暂停和结束日的账期走：停用后已结清的一期也不能再冒出来
  const open: Subscription = { ...s, stop: undefined, end: undefined, pausedAt: undefined, pauses: undefined, status: 'active' };
  const half = cycleDays(s.cycle) / 2;
  const span = Math.ceil(cycleDays(s.cycle) * 2) + 32 + maxChargeLead(s);
  // 赠送期之后账期从赠送结束日重新算；月底日号要从 nextDue 起算才不被夹短
  const rebased = s.bonus && s.bonus.until > s.nextDue ? s.bonus.until : undefined;
  const after = (day: string) =>
    schedule(open, rebased && day >= rebased ? rebased : s.nextDue!, addDays(day, 1), addDays(day, span), day, day, true).find((c) => !c.kind);
  const refundFrom = s.payments.filter((p) => p.kind === 'refund').reduce((m, p) => (p.date > m ? p.date : m), '');
  const chain: Array<{ pay: Payment; due: Charge }> = [];
  let first = renewals.length;
  for (let k = renewals.length - 1; k >= 0; k--) {
    const pay = renewals[k];
    const due = after(pay.date);
    // 记完又退了款的是冲销，不算续费
    if (!due || pay.serviceDate || pay.date <= refundFrom || (rebased && chain.length && pay.date < rebased)) break;
    if (diffDays(pay.date, due.date) >= half || pay.date <= chargeBefore(open, due.date)) break;
    if (chain.length && after(due.date)?.date !== chain[0].due.date) break;
    const service = due.serviceDate ?? due.date;
    if (
      (s.end && service > s.end) ||
      (stopped && (due.date > stopped || (!s.stop && due.date === stopped))) ||
      (s.bonus && service >= s.bonus.from && service < s.bonus.until)
    )
      return s;
    chain.unshift({ pay, due });
    first = k;
  }
  if (!chain.length) return s;
  const prior = chargeBefore(open, chain[0].due.date);
  if (!renewals.slice(0, first).some((p) => paidService(s, p) >= prior)) return s;
  const next = after(chain.at(-1)!.due.date);
  if (!next) return s;
  const settled = new Map(chain.map((x) => [x.pay, x.due.serviceDate ?? x.due.date]));
  return { ...s, nextDue: next.date, payments: s.payments.map((p) => (settled.has(p) ? { ...p, serviceDate: settled.get(p) } : p)) };
}

/** 按原服务边界迭代，再转换现金日期；首购和试用转付费不提前扣。 */
function schedule(s: Subscription, anchor: string, from: string, to: string, today: string, after = '', cashAnchor = false): Charge[] {
  const out: Charge[] = [];
  const begin = anchor;
  const original = billingAnchor(s);
  if (cashAnchor) anchor = renewalAnchor(s, anchor);
  const pausedFrom = pausedFromOf(s) ?? (s.status === 'paused' ? today : undefined);
  const postpaid = isPostpaid(s);
  // 开始日提前时，沿原计费锚点向前补周期；保留月底日号及之后的续费日期。
  const first = firstCycle(s, anchor);
  let k = Math.max(first, Math.floor(diffDays(anchor, addDays(from, -(s.renewalOffsetDays ?? 0))) / cycleDays(s.cycle)) - 2);
  const maxLead = maxChargeLead(s);
  const boundaryLimit = addFutureDays(to, maxLead);
  const periodDays = cycleDays(s.cycle);
  const lastOffsetBoundary = s.renewalOffsetDays ? addDays(LAST_DAY, -s.renewalOffsetDays) : LAST_DAY;
  const calendarDays = diffDays(anchor, LAST_DAY);
  const undated = undatedStop(s);
  for (let guard = 0; guard < 10000; guard++, k++) {
    // nthCharge must never construct a date beyond the supported four-digit years.
    if (k > 0 && periodDays * k > calendarDays + 366) break;
    const boundary = nthCharge(anchor, s.cycle, k);
    if (boundary > boundaryLimit || boundary > lastOffsetBoundary || !validDay(boundary)) break;
    if (postpaid) {
      // 后付费：边界日为上一期 [prev, boundary) 出账单；服务期在停止/结束/暂停前开始的仍出最后一张
      const prev = nthCharge(anchor, s.cycle, k - 1);
      const d = renewalDate(s, boundary);
      const serviceDate = prev === original || !s.renewalOffsetDays ? prev : addDays(prev, s.renewalOffsetDays);
      if (d > to) continue;
      if (s.stop && serviceDate > s.stop.date) break;
      if (s.end && serviceDate > s.end) break;
      if (undated && serviceDate > original) break;
      if (pausedFrom && serviceDate >= pausedFrom) break;
      if (s.bundleAvail) {
        const open = s.bundleAvail.spans.some((sp) => !sp.to);
        const lastDay = open ? undefined : s.bundleAvail.spans.at(-1)?.to;
        if (!open && (!lastDay || serviceDate > lastDay)) break;
      }
      if (serviceDate < s.start || d < from || d <= after || (cashAnchor && d < begin)) continue;
      if (s.status === 'trial' && s.trialEnd && serviceDate < s.trialEnd) continue;
      // 金额按所用那一期的价格（首期优惠、调价都看服务期起点）；结束日（含）在期中时只收用到的天数，换方案不重复计费
      const full = priceAt(s, serviceDate);
      const cut = s.end && s.end < addDays(boundary, -1) ? addDays(s.end, 1) : undefined;
      // 服务期从暂停里开始：只收恢复之后用到的天数，整期都在暂停里就没有账单；暂停前开始的那期金额不变
      const resumed = s.pauses?.find((p) => p.from <= serviceDate && serviceDate < p.to)?.to;
      if (resumed && (cut ?? boundary) <= resumed) continue;
      let amount: number;
      if (s.bundleAvail) {
        const totalDays = diffDays(serviceDate, boundary);
        const active = availActiveDays(s.bundleAvail, resumed ?? serviceDate, cut ?? boundary);
        if (active <= 0) continue;
        amount = active === totalDays ? full : Math.round(((full * active) / totalDays) * 100) / 100;
      } else {
        amount = cut || resumed ? Math.round(((full * diffDays(resumed ?? serviceDate, cut ?? boundary)) / diffDays(serviceDate, boundary)) * 100) / 100 : full;
      }
      out.push({ sub: s, date: d, serviceDate, amount, currency: s.currency, projected: d > today });
      continue;
    }
    const initial = boundary === original;
    const d = renewalDate(s, boundary, initial);
    const serviceDate = initial || !s.renewalOffsetDays ? boundary : addDays(boundary, s.renewalOffsetDays);
    if (d > to) continue;
    if (s.stop && d > s.stop.date) break;
    // end is inclusive service coverage; no purchase of service starting after it.
    if (s.end && serviceDate > s.end) break;
    if (undated && boundary > original) break;
    if (s.bundleAvail) {
      const open = s.bundleAvail.spans.some((sp) => !sp.to);
      const lastDay = open ? undefined : s.bundleAvail.spans.at(-1)?.to;
      if (!open && (!lastDay || serviceDate > lastDay)) break;
      if (!availCoversDay(s.bundleAvail, serviceDate)) continue;
    }
    if (serviceDate < s.start || d < s.start || d < from || d <= after || (cashAnchor && d < begin)) continue;
    if (s.status === 'trial' && s.trialEnd && d < s.trialEnd) continue;
    if (pausedFrom && d >= pausedFrom) break;
    if (pausedOn(s, d)) continue;
    out.push({ sub: s, date: d, serviceDate, amount: priceAt(s, d), currency: s.currency, projected: d > today });
  }
  return out;
}

/**
 * [from, to] 区间内的扣款（含两端）。暂停中的订阅不产生未来扣款；试用期内的不计费。
 * 有实际扣款记录（payments）时以记录为准，之后从 nextDue（缺省为最后一笔 + 一个周期）开始推算；
 * 只补算开始日至 billingStart 之前的新增服务期，已记账的服务期不再推算。
 * 只有 nextDue 时，此前按开始日推算，此后从 nextDue 推算（用于扣款日漂移、提前续费等）。
 */
export function chargesBetween(s: Subscription, from: string, to: string, today: string): Charge[] {
  if (s.expires && s.chargeLeadDays == null) s = migrateRenewalRules(s);
  if (s.phases?.length) {
    return phaseSubs(s)
      .flatMap((v) => chargesBetween(v, from, to, today))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
  if (isSeparate(s)) return separateCharges(s, from, to, today, 'accrual');
  return chargesAsRecorded(settleLegacyEarly(s), from, to, today);
}

/** 账单与缴费分开记（买断不适用） */
export const isSeparate = (s: Pick<Subscription, 'settlement' | 'cycle'>) => s.settlement === 'separate' && s.cycle.unit !== 'lifetime';

/** 手动续订：到期后不自动推进周期或生成未付扣款（买断、后付费、分开记不适用） */
export const isManual = (s: Pick<Subscription, 'renewal' | 'cycle' | 'billing' | 'settlement'>): boolean =>
  s.renewal === 'manual' && s.cycle.unit !== 'lifetime' && s.billing !== 'postpaid' && s.settlement !== 'separate';

const extendBonus = (s: Pick<Subscription, 'bonus'>, d: string) =>
  s.bonus && validDay(s.bonus.from) && validDay(s.bonus.until) && d >= s.bonus.from && d < s.bonus.until ? s.bonus.until : d;

/**
 * 手动续订阶段的已付截止边界（首个未付续费日，已付覆盖到前一天）。
 * 优先使用显式存储的 nextDue（若落在赠送期内自动顺延至赠送结束）；缺省时按最后一笔普通付款、试用结束日或首周期推算，不随 today 漂移。
 */
export function manualDueOf(s: Subscription): string | undefined {
  if (!isManual(s)) return undefined;
  if (s.nextDue && validDay(s.nextDue)) return extendBonus(s, s.nextDue);
  const last = (s.payments ?? [])
    .filter((p) => !p.kind)
    .sort((a, b) => a.date.localeCompare(b.date))
    .at(-1);
  if (s.status === 'trial' && s.trialEnd && validDay(s.trialEnd) && (!last || paidService(s, last) < s.trialEnd)) return extendBonus(s, s.trialEnd);
  if (last) return extendBonus(s, chargeServicePeriod(s, last.date, last.serviceDate).until);
  return extendBonus(s, nthCharge(billingAnchor(s), s.cycle, 1));
}

/**
 * 新建、补录或导入缺少 nextDue 的手动续订时，按写入当天的自动续订视图兜底到期边界（今天所在周期的下一个服务边界），
 * 避免补录早期开始的手动订阅一保存就逾期几年；写入后作为固定 nextDue 持久化，不再随 today 漂移。
 */
export function defaultManualDue(s: Subscription, today: string): string | undefined {
  if (!isManual(s)) return undefined;
  const hasExplicitOrHistory =
    (!!s.nextDue && validDay(s.nextDue)) ||
    (s.payments ?? []).some((p) => !p.kind) ||
    (s.status === 'trial' && !!s.trialEnd && validDay(s.trialEnd)) ||
    billingAnchor(s) > today;
  if (hasExplicitOrHistory) return manualDueOf(s);
  const autoView: Subscription = { ...s, renewal: undefined, nextDue: undefined };
  const due = renewalDates(autoView, today).serviceExpires ?? nextCharge(autoView, today);
  return due ? extendBonus(s, due) : manualDueOf(s);
}

/** 自动续订切手动续订时，忽略老订阅可能残留的过期 nextDue，按自动视图计算当前服务到期边界。 */
export function autoToManualDue(oldAuto: Subscription, today: string): string | undefined {
  const due = renewalDates(oldAuto, today).serviceExpires ?? nextCharge(oldAuto, today);
  if (due) return extendBonus(oldAuto, due);
  return defaultManualDue({ ...oldAuto, renewal: 'manual', nextDue: undefined }, today);
}

/**
 * 自动续订切手动续订时，将新到期边界之前、且已实际发生（非未来预测、服务期早于 due）的自动推算普通扣款固化进 payments，
 * 避免已有部分付款/退款或残留旧 nextDue 的订阅切换后丢失推算历史，也绝不把未来提前扣款或未来月份写入账本。幂等。
 */
function materializeManualTransition(oldAuto: Subscription, recorded: Payment[] | undefined, due: string, today: string): Payment[] | undefined {
  const cap = addDays(due, -1);
  const endCap = cap < today ? cap : today;
  const searchFrom = addDays(oldAuto.start, -(maxChargeLead(oldAuto) + 1));
  if (endCap < searchFrom) return recorded;
  const past = chargesBetween(oldAuto, searchFrom, endCap, today).filter((c) => !c.kind && !c.projected && (c.serviceDate ?? c.date) < due);
  const existing = recorded ?? [];
  const missing = past.filter((c) => !existing.some((r) => !r.kind && (r.date === c.date || (r.serviceDate && r.serviceDate === (c.serviceDate ?? c.date)))));
  if (!missing.length) return recorded;
  return [
    ...existing,
    ...missing.map((c): Payment => ({
      date: c.date,
      amount: c.amount,
      ...(c.serviceDate ? { serviceDate: c.serviceDate } : {}),
    })),
  ].sort((a, b) => a.date.localeCompare(b.date));
}

export type ManualDueState = 'active' | 'due' | 'overdue';

/**
 * 订阅当前的手动续订到期状态：
 * 仅在当前生效阶段为手动续订、状态为 active、无结束日且到期前没有排好下一阶段时返回。
 */
export function manualDue(s: Subscription, today: string): { date: string; overdueDays: number; state: ManualDueState } | undefined {
  if (effectiveStatus(s, today) !== 'active') return undefined;
  const cur = currentPhase(s, today);
  if (!isManual(cur) || cur.end || isFreeBundlePhase(cur)) return undefined;
  const due = manualDueOf(cur);
  if (!due) return undefined;
  const up = upcomingPhase(s, today);
  if (up && up.start <= due) return undefined;
  const d = diffDays(today, due);
  return { date: due, overdueDays: d < 0 ? -d : 0, state: d > 0 ? 'active' : d === 0 ? 'due' : 'overdue' };
}

/**
 * 现金口径的扣款：分开记时每笔缴费按实际缴费日记一条（不拆到账单），之后未缴的账单仍按账单日预测；
 * 其余订阅与 chargesBetween 相同。支付方式余额、现金流按它算。
 */
export function cashChargesBetween(s: Subscription, from: string, to: string, today: string): Charge[] {
  if (s.expires && s.chargeLeadDays == null) s = migrateRenewalRules(s);
  if (s.phases?.length) {
    return phaseSubs(s)
      .flatMap((v) => cashChargesBetween(v, from, to, today))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
  if (isSeparate(s)) return separateCharges(s, from, to, today, 'cash');
  return chargesAsRecorded(settleLegacyEarly(s), from, to, today);
}

/** 分开记时账单日已过、还没缴清的各期（未缴部分），按账单日排序；与 chargesBetween 里 unpaid: 'overdue' 的那些相同 */
export function overdueBills(s: Subscription, today: string): Charge[] {
  if (s.expires && s.chargeLeadDays == null) s = migrateRenewalRules(s);
  return phaseSubs(s)
    .filter(isSeparate)
    .flatMap((v) =>
      settleBills(v, today)
        .bills.filter((b) => b.status !== 'inferred' && b.date < today && b.due - b.paid > 0.005)
        .map((b) => unpaidCharge(v, b, today)),
    )
    .sort((a, b) => a.date.localeCompare(b.date));
}

export type BillStatus = 'paid' | 'partial' | 'due' | 'overdue' | 'prepaid' | 'inferred' | 'free';

export interface Bill {
  date: string;
  serviceDate?: string;
  /** 本期应缴 */
  due: number;
  /** 已分配到本期的真实缴费；推算期（开始追踪之前）没有缴费时为 0，未缴部分视为已缴 */
  paid: number;
  status: BillStatus;
  /** 各笔缴费分到本期的金额 */
  pieces: Array<{ payment: Payment; amount: number }>;
}

export interface Settlement {
  bills: Bill[];
  /** 每笔缴费结清的账单日（按分配结果，含自动抵扣） */
  allocated: Map<Payment, string[]>;
  /** 分配不出去的余额（所有账单都已缴清，或开始追踪之前的缴费抵完推算期后剩下的） */
  credit: Array<{ payment: Payment; amount: number }>;
  /** Payments whose remaining allocation could not be determined within the calculation window. */
  pending: Array<{ payment: Payment; amount: number }>;
  /** Last day evaluated when the cycle limit stopped calculation. */
  truncatedThrough?: string;
  /** 开始追踪的账单日：此前的账单视为已缴 */
  track: string;
}

const cents = (n: number) => (Math.abs(n) <= Number.MAX_SAFE_INTEGER / 100 ? Math.round(n * 100) / 100 : n);

/** 不看缴费的账单：分开记的账单只由周期、价格历史与停止、暂停、试用等规则决定 */
function billsOnly(s: Subscription): Subscription {
  return {
    ...s,
    payments: undefined,
    nextDue: undefined,
    estimateFrom: undefined,
    settlement: undefined,
    settledBefore: undefined,
  };
}

/** at 当天或之前最近的一期账单日（缴费日当天或之前的那期才是这笔缴的）；at 之前没有账单时取之后最早的一期，都没有时为开始日 */
function billOnOrBefore(v: Subscription, at: string): string {
  const open = billsOnly(v);
  const first = v.billingStart && v.billingStart < v.start ? v.billingStart : v.start;
  const bills = (from: string, to: string) => chargesAsRecorded(open, from, to, at).filter((c) => !c.kind);
  return (at >= first ? bills(first, at).at(-1)?.date : undefined) ?? bills(at > first ? at : first, addDays(at > first ? at : first, 800))[0]?.date ?? v.start;
}

/**
 * 分开记的追踪起点（编辑器打开开关、整条写入时按整条订阅算一次写进 settledBefore）：最早一笔普通缴费指定的最早账单；
 * 与那笔缴费日当天或之前的那期取较早的；没指定时就是那期；还没有缴费时是今天当天或之前的那期。
 */
export function trackingStart(s: Subscription, today: string): string {
  const first = phaseSubs(s)
    .flatMap((v) => (v.payments ?? []).filter((p) => !p.kind).map((p) => ({ v, p })))
    .sort((a, b) => a.p.date.localeCompare(b.p.date))[0];
  if (!first) return billOnOrBefore(currentPhase(s, today), today);
  const on = billOnOrBefore(first.v, first.p.date);
  // 指定了账单时从最早指定期起追踪：补缴旧账从那期起，预缴下一期时缴费当期仍按推算（已缴），不凭空变成逾期
  return first.p.periods?.length ? [...first.p.periods].sort()[0] : on;
}

/** 切换「账单与缴费」（网页编辑器与 MCP update_subscription 共用）：打开时记下追踪起点、不动账单锚点；关掉时不留痕，追踪起点与各笔缴费指定的账单一并清掉 */
export function setSettlement(s: Subscription, separate: boolean, today: string, settledBefore?: string): Partial<Subscription> {
  // 已是分开记的旧记录（没存起点）沿用读取时正在用的起点，不改变欠多少
  if (separate) return { settlement: 'separate', settledBefore: settledBefore ?? (s.settlement === 'separate' ? trackOf(s) : trackingStart(s, today)) };
  const strip = (ps?: Payment[]) => ps?.map(({ periods: _, ...p }) => p);
  return {
    settlement: undefined,
    settledBefore: undefined,
    payments: strip(s.payments),
    ...(s.phases ? { phases: s.phases.map((ph) => ({ ...ph, payments: strip(ph.payments) })) } : {}),
  };
}

/**
 * 读取时的追踪起点：settledBefore；旧数据没写时有缴费按缴费推（与日期无关），
 * 没有缴费时按建档日推，没有建档日就从第一期起追踪，不随今天移动（否则逾期会随时间悄悄变成已缴）。
 */
export function trackOf(s: Subscription): string {
  if (s.settledBefore) return s.settledBefore;
  if (phaseSubs(s).some((v) => (v.payments ?? []).some((p) => !p.kind))) return trackingStart(s, s.start);
  return s.createdAt ? trackingStart(s, s.createdAt) : billOnOrBefore(s, s.start);
}

/**
 * 分开记的账单与分配：账单按开始锚点、价格历史、停止/暂停/试用/后付费等规则生成，与缴费日期无关；
 * 追踪起点（settledBefore，缺省见 trackingStart）之前的视为已缴（推算）。缴费先按 periods 指定的账单按未缴比例分，
 * 剩下的（及没写 periods 的）按缴费日先后从最早未缴的账单依次抵扣，可以抵到未来的账单（预缴）。
 * 早于追踪起点的缴费只抵推算期：从缴费日当天或之前的那期往后，再往前补，推算期都抵满了才记作 credit。删掉一笔缴费，它的分配随之释放。
 * 账单生成到最晚的缴费日与指定账单日，钱没分完再往后多生成；达到计算上限的部分保留为待分配。
 */
export function settleBills(s: Subscription, today: string, until = today, { extend = true } = {}): Settlement {
  const pays = (s.payments ?? []).filter((p) => !p.kind).sort((a, b) => a.date.localeCompare(b.date));
  const track = trackOf(s);
  const early = (p: Payment) => p.date < track;
  const total = pays.filter((p) => !early(p) || p.periods?.some((d) => d >= track)).reduce((a, p) => a + Math.max(0, p.amount), 0);
  const last = [...pays.map((p) => p.date), ...pays.flatMap((p) => p.periods ?? [])].sort().at(-1) ?? s.start;
  const open = billsOnly(s);
  const keyOf = new Map<string, number>();
  const first = s.billingStart && s.billingStart < s.start ? s.billingStart : s.start;
  const requested = latestDay(first, latestDay(last, until));
  const days = cycleDays(s.cycle);
  const batchDays = Math.max(366, Math.floor(days * SETTLEMENT_BATCH_CYCLES));
  const limit = addFutureDays(first, Math.floor(days * SETTLEMENT_CYCLE_LIMIT));
  // A stopped phase cannot use more of the allocation. Postpaid service may
  // produce one final bill after its end, so allow the full last cycle.
  const paused = pausedFromOf(s) ?? (s.status === 'paused' ? today : undefined);
  const end = [s.end, s.stop?.date, paused, undatedStop(s) ? billingAnchor(s) : undefined].filter((day): day is string => !!day).sort()[0];
  const lastPossible = end && isPostpaid(s) ? addFutureDays(end, Math.ceil(days) + 32 + (s.renewalOffsetDays ?? 0)) : (end ?? LAST_DAY);
  const span = Math.max(366, Math.ceil(days * 2) + maxChargeLead(s) + 32);
  const pauses = [...(s.pauses ?? []), ...(s.bundleAvail?.pauses ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  const raw: Charge[] = [];
  let owed = 0;
  let horizon: string | undefined;
  const append = (to: string) => {
    const through = [to, lastPossible, limit].sort()[0];
    let extra = 0;
    while (horizon == null || horizon < through) {
      const from = horizon ? addDays(horizon, 1) : first;
      if (from > through) break;
      const end = addFutureDays(from, Math.min(batchDays - 1, diffDays(from, through)));
      const more = chargesAsRecorded(open, from, end, today).filter((c) => !c.kind);
      for (const c of more) if (c.date >= track) extra += c.amount;
      raw.push(...more);
      horizon = end;
    }
    owed += extra;
    return extra;
  };
  append(requested);
  const extendAcrossPauses = (day: string, span: number) => {
    let next = day;
    for (let j = 0; j <= pauses.length + (s.bundleAvail?.spans.length ?? 0); j++) {
      const before = next;
      for (const pause of pauses) {
        if (pause.to && validDay(pause.to) && pause.from <= next && pause.to > next) next = addFutureDays(pause.to, span);
      }
      const laterSpan = s.bundleAvail?.spans.find((sp) => sp.from > next && validDay(sp.from));
      if (laterSpan && !availInSpan(s.bundleAvail!, next)) next = addFutureDays(laterSpan.from, span);
      if (next === before) break;
    }
    return next;
  };
  const openEnded =
    !end && s.cycle.unit !== 'lifetime' && (!s.bundleAvail || (s.bundleAvail.spans.some((sp) => !sp.to) && !s.bundleAvail.pauses.some((p) => !p.to)));
  const canTruncate = limit < lastPossible || (openEnded && limit === LAST_DAY);
  // 预缴可能抵到很远的账单：账单总额不够分配时往后多生成，没有新账单（已结束）就停
  let truncated = limit < requested && limit < lastPossible;
  if (!truncated && extend && openEnded && horizon === LAST_DAY && owed < total - 0.005 && priceAt(s, LAST_DAY) > 0) truncated = true;
  for (;;) {
    if (!extend || !horizon || truncated || owed >= total - 0.005 || s.cycle.unit === 'lifetime' || horizon >= lastPossible) break;
    let next = addFutureDays(horizon, span);
    if (track > horizon) next = latestDay(next, addFutureDays(track, span));
    if (s.status === 'trial' && s.trialEnd && validDay(s.trialEnd) && s.trialEnd > horizon) next = latestDay(next, addFutureDays(s.trialEnd, span));
    if (s.bonus && validDay(s.bonus.until) && s.bonus.until > horizon) {
      const afterBonus = addFutureDays(s.bonus.until, span);
      if (afterBonus > next) next = afterBonus;
    }
    // Scheduled pauses can leave a whole window empty even though billing resumes.
    next = extendAcrossPauses(next, span);
    const extra = append(next);
    if ((next > limit || (openEnded && horizon >= LAST_DAY && priceAt(s, LAST_DAY) > 0)) && canTruncate) {
      truncated = owed < total - 0.005;
      break;
    }
    if (extra <= 0.005) {
      // A free window may precede an explicitly scheduled return to paid billing.
      const change = [s.intro?.until, ...(s.priceHistory ?? []).map((p) => p.from)]
        .filter((d): d is string => !!d && validDay(d) && d > next && priceAt(s, d) > 0)
        .sort()[0];
      if (!change) break;
      const resume = extendAcrossPauses(addFutureDays(change, span), span);
      append(resume);
      if ((resume > limit || (openEnded && horizon >= LAST_DAY && priceAt(s, LAST_DAY) > 0)) && canTruncate) {
        truncated = owed < total - 0.005;
        break;
      }
    }
  }
  if (truncated) {
    // Explicit targets remain authoritative even when the automatic allocation
    // window ends earlier. Resolve just the named bills, without filling the gap.
    const lead = maxChargeLead(s);
    const targets = new Set(pays.flatMap((p) => p.periods ?? []).filter((day) => day > limit && validDay(day)));
    const extra = new Map<string, Charge>();
    for (const day of targets) {
      const from = diffDays(first, day) <= lead ? first : addDays(day, -lead);
      const to = isPostpaid(s) ? addFutureDays(day, Math.ceil(days) + 32 + (s.renewalOffsetDays ?? 0)) : day;
      for (const c of chargesAsRecorded(open, from, to, today)) {
        if (c.date > limit && (c.date === day || c.serviceDate === day)) extra.set(`${c.date}:${c.serviceDate}`, c);
      }
    }
    raw.push(...[...extra.values()].sort((a, b) => a.date.localeCompare(b.date)));
  }
  const bills: Bill[] = raw.map((c) => ({
    date: c.date,
    serviceDate: c.serviceDate,
    due: c.amount,
    paid: 0,
    status: c.date < track ? 'inferred' : 'due',
    pieces: [],
  }));
  bills.forEach((b, i) => {
    keyOf.set(b.date, i);
    if (b.serviceDate && !keyOf.has(b.serviceDate)) keyOf.set(b.serviceDate, i);
  });
  const allocated = new Map<Payment, string[]>();
  const allocatedKeys = new Map<Payment, Set<string>>();
  const rest = new Map<Payment, number>();
  const give = (p: Payment, b: Bill, amount: number) => {
    if (amount <= 0.004) return;
    b.paid = cents(b.paid + amount);
    const piece = b.pieces.find((x) => x.payment === p);
    if (piece) piece.amount = cents(piece.amount + amount);
    else b.pieces.push({ payment: p, amount: cents(amount) });
    const keys = allocated.get(p) ?? [];
    let seen = allocatedKeys.get(p);
    if (!seen) allocatedKeys.set(p, (seen = new Set()));
    if (!seen.has(b.date)) {
      seen.add(b.date);
      keys.push(b.date);
      allocated.set(p, keys);
    }
  };
  const left = (b: Bill) => cents(b.due - b.paid);
  const inferred = (b: Bill) => b.status === 'inferred';
  // 先分指定了账单的：按各期未缴金额的比例，最后一期拿零头；写入时 periodsError 已拦住追踪之后指定推算期的，读取时照指定分配不丢钱
  for (const p of pays) {
    let amount = Math.max(0, p.amount);
    const targets = [...new Set((p.periods ?? []).map((k) => keyOf.get(k)).filter((i): i is number => i != null))]
      .sort((a, b) => a - b)
      .map((i) => bills[i])
      .filter((b) => left(b) > 0);
    const owed = targets.reduce((a, b) => a + left(b), 0);
    if (owed > 0) {
      const use = Math.min(amount, owed);
      let given = 0;
      targets.forEach((b, i) => {
        const part = i === targets.length - 1 ? cents(use - given) : cents((use * left(b)) / owed);
        const take = Math.min(part, left(b));
        give(p, b, take);
        given = cents(given + take);
      });
      amount = cents(amount - given);
    }
    rest.set(p, amount);
  }
  // 再按缴费日先后抵扣：追踪之后的从最早未缴的账单起；早于追踪起点的从缴费日当天或之前的那期推算期起往后，
  // 再往前补更早的推算期，补满了才记余额（推算期视为已缴，不能和同一笔钱的余额并存而重复计入）
  const automaticBills = truncated ? bills.filter((b) => b.date <= limit) : bills;
  let firstUnpaid = 0;
  for (const p of pays) {
    let amount = rest.get(p) ?? 0;
    if (early(p)) {
      const on = automaticBills.findLastIndex((b) => b.date <= p.date);
      const at = on >= 0 ? on : automaticBills.findIndex((b) => b.date >= p.date);
      const order = at < 0 ? [] : [...automaticBills.slice(at), ...automaticBills.slice(0, at).reverse()];
      for (const b of order) {
        if (amount <= 0.004) break;
        if (!inferred(b)) continue;
        const take = Math.min(amount, left(b));
        if (take <= 0) continue;
        give(p, b, take);
        amount = cents(amount - take);
      }
    } else {
      while (amount > 0.004 && firstUnpaid < automaticBills.length) {
        const b = automaticBills[firstUnpaid];
        const due = inferred(b) ? 0 : left(b);
        if (due <= 0.004) {
          firstUnpaid++;
          continue;
        }
        const take = Math.min(amount, due);
        give(p, b, take);
        amount = cents(amount - take);
      }
    }
    rest.set(p, amount);
  }
  for (const b of bills) {
    if (inferred(b)) continue;
    b.status =
      b.due <= 0.004 ? 'free' : left(b) <= 0.004 ? (b.date > today ? 'prepaid' : 'paid') : b.paid > 0.004 ? 'partial' : b.date < today ? 'overdue' : 'due';
  }
  const credit: Settlement['credit'] = [];
  const pending: Settlement['pending'] = [];
  for (const payment of pays) {
    const amount = rest.get(payment) ?? 0;
    if (amount <= 0.004) continue;
    const unknown = (truncated || !extend) && (!early(payment) || track > limit);
    (unknown ? pending : credit).push({ payment, amount });
  }
  return { bills, allocated, credit, pending, track, ...(truncated ? { truncatedThrough: limit } : {}) };
}

function unpaidCharge(s: Subscription, b: Bill, today: string): Charge {
  return {
    sub: s,
    date: b.date,
    ...(b.serviceDate ? { serviceDate: b.serviceDate } : {}),
    amount: cents(b.due - b.paid),
    currency: s.currency,
    projected: true,
    unpaid: b.date < today ? 'overdue' : 'due',
  };
}

/** 一笔缴费拆出的一份：share 给出卡上实扣与资金来源分到的部分（见 paymentShares），没有时整笔照抄 */
function paymentCharge(s: Subscription, p: Payment, date: string, amount: number, today: string, extra: Partial<Charge>, share?: Partial<Charge>): Charge {
  return {
    sub: s,
    date,
    amount,
    currency: s.currency,
    projected: false,
    ...(p.note ? { note: p.note } : {}),
    ...(p.methodId ? { methodId: p.methodId } : {}),
    ...(p.viaMethodId ? { viaMethodId: p.viaMethodId } : {}),
    ...(p.fundingMethodId ? { fundingMethodId: p.fundingMethodId } : {}),
    ...(share ?? { ...(p.settled ? { settled: p.settled } : {}), ...(p.funding?.length ? { funding: p.funding } : {}) }),
    ...extra,
    ...(date > today && !extra.paidOn ? { projected: true } : {}),
  };
}

/** 每笔缴费分到各期（及余额）的那几份，卡上实扣与各资金来源按金额比例分，最后一份拿零头，合计与原笔一致 */
function paymentShares({ bills, credit, pending }: Settlement): Map<object, Partial<Charge>> {
  const parts = new Map<Payment, Array<{ key: object; amount: number }>>();
  const add = (p: Payment, key: object, amount: number) => {
    const list = parts.get(p);
    if (list) list.push({ key, amount });
    else parts.set(p, [{ key, amount }]);
  };
  for (const b of bills) for (const piece of b.pieces) add(piece.payment, piece, piece.amount);
  for (const c of credit) add(c.payment, c, c.amount);
  for (const c of pending) add(c.payment, c, c.amount);
  const out = new Map<object, Partial<Charge>>();
  for (const [p, list] of parts) {
    let settledDone = 0;
    const fundingDone = (p.funding ?? []).map(() => 0);
    list.forEach((x, i) => {
      const last = i === list.length - 1;
      const ratio = p.amount ? x.amount / p.amount : 1;
      const share: Partial<Charge> = {};
      if (p.settled) {
        const amount = last ? cents(p.settled.amount - settledDone) : cents(p.settled.amount * ratio);
        settledDone = cents(settledDone + amount);
        share.settled = { amount, currency: p.settled.currency };
      }
      if (p.funding?.length)
        share.funding = p.funding.map((f, k) => {
          const amount = last ? cents(f.amount - fundingDone[k]) : cents(f.amount * ratio);
          fundingDone[k] = cents(fundingDone[k] + amount);
          return { ...f, amount };
        });
      out.set(x.key, share);
    });
  }
  return out;
}

/** 同一期由几笔缴费结清时合成一条：金额相加，缴费日取最晚的；卡上实扣同币种才相加，支付方式不同时写成资金来源 */
function mergePieces(cs: Charge[]): Charge {
  if (cs.length < 2) return cs[0];
  const [first] = cs;
  const amount = cents(cs.reduce((a, c) => a + c.amount, 0));
  const ccy = first.settled?.currency;
  const settled =
    ccy && cs.every((c) => c.settled?.currency === ccy) ? { amount: cents(cs.reduce((a, c) => a + c.settled!.amount, 0)), currency: ccy } : undefined;
  const sources = new Map<string, number>();
  for (const c of cs)
    for (const f of c.funding?.length ? c.funding : [{ methodId: chargeMethodId(c) ?? '', amount: c.amount }])
      sources.set(f.methodId, cents((sources.get(f.methodId) ?? 0) + f.amount));
  const notes = [...new Set(cs.map((c) => c.note).filter(Boolean))];
  const { settled: _s, funding: _f, methodId: _m, viaMethodId: _vm, fundingMethodId: _fm, note: _n, ...rest } = first;
  const singleMethod = sources.size === 1 && !sources.has('') ? [...sources.keys()][0] : undefined;
  const viaIds = singleMethod ? new Set(cs.map((c) => chargeViaMethodId(c) ?? '')) : undefined;
  const sharedVia = viaIds && viaIds.size === 1 ? [...viaIds][0] || undefined : undefined;
  const fundingIds = singleMethod ? new Set(cs.map((c) => chargeFundingMethodId(c) ?? '')) : undefined;
  const sharedFunding = fundingIds && fundingIds.size === 1 ? [...fundingIds][0] || undefined : undefined;
  return {
    ...rest,
    amount,
    valuationParts: cs.map(({ amount, currency, date, projected, paidOn, settled }) => ({
      amount,
      currency,
      date,
      projected,
      paidOn,
      ...(settled ? { settled } : {}),
    })),
    paidOn: cs
      .map((c) => c.paidOn ?? c.date)
      .sort()
      .at(-1),
    ...(settled ? { settled } : {}),
    ...(notes.length ? { note: notes.join('\n') } : {}),
    ...(sources.size === 1
      ? singleMethod
        ? {
            methodId: singleMethod,
            ...(sharedVia && sharedFunding && sharedVia !== singleMethod && sharedVia !== sharedFunding ? { viaMethodId: sharedVia } : {}),
            ...(sharedFunding && sharedFunding !== singleMethod ? { fundingMethodId: sharedFunding } : {}),
          }
        : {}
      : { funding: [...sources].map(([methodId, value]) => ({ methodId, amount: value })) }),
  };
}

function separateCharges(s: Subscription, from: string, to: string, today: string, basis: 'accrual' | 'cash'): Charge[] {
  const settlement = settleBills(s, today, to);
  const { bills, credit, allocated, pending, track, truncatedThrough } = settlement;
  // The allocation cap may fall just before an unallocated bill. When every
  // payment is accounted for, a later query window can be read directly.
  const namedRows = new Map(bills.filter((b) => truncatedThrough && b.date > truncatedThrough).map((b) => [`${b.date}:${b.serviceDate}`, b]));
  const tail =
    truncatedThrough && truncatedThrough < to && !pending.length
      ? chargesAsRecorded(billsOnly(s), latestDay(from, addDays(truncatedThrough, 1)), to, today)
          .filter((c) => !namedRows.has(`${c.date}:${c.serviceDate}`))
          .map((c): Bill => ({
            date: c.date,
            serviceDate: c.serviceDate,
            due: c.amount,
            paid: 0,
            status: c.date < track ? 'inferred' : c.amount <= 0.004 ? 'free' : c.date < today ? 'overdue' : 'due',
            pieces: [],
          }))
      : [];
  const inRange = bills.filter((b) => b.date >= from && b.date <= to).concat(tail);
  const out: Charge[] = [];
  const inWindow = (d: string) => d >= from && d <= to;
  // 退款、补差、扣款失败仍是按日期的现金记录
  for (const p of s.payments ?? []) {
    if (!p.kind || !inWindow(p.date)) continue;
    out.push(paymentCharge(s, p, p.date, p.kind === 'failed' ? 0 : p.amount, today, { kind: p.kind }, p.kind === 'failed' ? {} : undefined));
  }
  if (basis === 'cash') {
    // 现金口径是真实缴费，加上推算期视为已缴的部分（与普通订阅记账起点前推算的扣款一样，缴费日即账单日），
    // 再加今天之后还没缴的账单（预测，钱包余额要扣）；已过期的欠缴不是现金
    const pendingByPayment = new Map(pending.map(({ payment, amount }) => [payment, amount]));
    for (const p of s.payments ?? [])
      if (!p.kind && inWindow(p.date))
        out.push(
          paymentCharge(s, p, p.date, p.amount, today, {
            paidOn: p.date,
            ...(p.periods?.length ? { periods: p.periods } : {}),
            settles: [...(allocated.get(p) ?? [])].sort(),
            ...(pendingByPayment.has(p) ? { allocationPending: pendingByPayment.get(p) } : {}),
          }),
        );
    for (const b of inRange) {
      if (b.due - b.paid <= 0.005) continue;
      if (b.status === 'inferred')
        out.push({
          sub: s,
          date: b.date,
          ...(b.serviceDate ? { serviceDate: b.serviceDate } : {}),
          amount: cents(b.due - b.paid),
          currency: s.currency,
          projected: b.date > today,
        });
      else if (b.date > today && (!pending.length || !truncatedThrough || b.date <= truncatedThrough)) out.push(unpaidCharge(s, b, today));
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }
  const shares = paymentShares(settlement);
  for (const b of inRange) {
    const base = b.serviceDate ? { serviceDate: b.serviceDate } : {};
    if (b.pieces.length)
      out.push(
        mergePieces(
          b.pieces.map((piece) => paymentCharge(s, piece.payment, b.date, piece.amount, today, { ...base, paidOn: piece.payment.date }, shares.get(piece))),
        ),
      );
    if (b.due - b.paid <= 0.005) continue;
    // 推算期没缴的部分视为已缴；追踪之后没缴的部分是待缴（今天及以后）或逾期（已过），都按预测记，不算已付
    if (b.status === 'inferred') out.push({ sub: s, date: b.date, ...base, amount: cents(b.due - b.paid), currency: s.currency, projected: b.date > today });
    else if (!pending.length || !truncatedThrough || b.date <= truncatedThrough) out.push(unpaidCharge(s, b, today));
  }
  // 账单都已缴清后多出的钱：按缴费日记，不丢
  for (const c of credit)
    if (inWindow(c.payment.date)) out.push(paymentCharge(s, c.payment, c.payment.date, c.amount, today, { paidOn: c.payment.date }, shares.get(c)));
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** 仅输出显式记下的付款（免费附赠阶段不推算 0 元周期账单，也不因赠送期重新生成） */
function recordedOnlyCharges(s: Subscription, from: string, to: string, today: string): Charge[] {
  const pays = (s.payments ?? []).slice().sort((a, b) => a.date.localeCompare(b.date));
  if (!pays.length) return [];
  const postpaidBefore = (date: string, stop: string) => isPostpaid(s) && chargeServicePeriod(s, date).from <= stop;
  return pays
    .filter((p) => p.date >= from && p.date <= to && (!s.stop || p.date <= s.stop.date || p.kind === 'refund' || postpaidBefore(p.date, s.stop.date)))
    .map((p) => ({
      sub: s,
      date: p.date,
      amount: p.kind === 'failed' ? 0 : p.amount,
      currency: s.currency,
      projected: p.date > today,
      kind: p.kind,
      settled: p.kind === 'failed' ? undefined : p.settled,
      note: p.note,
      ...(p.serviceDate ? { serviceDate: p.serviceDate } : {}),
      ...(p.methodId ? { methodId: p.methodId } : {}),
      ...(p.viaMethodId ? { viaMethodId: p.viaMethodId } : {}),
      ...(p.fundingMethodId ? { fundingMethodId: p.fundingMethodId } : {}),
      ...(p.funding?.length ? { funding: p.funding } : {}),
    }));
}

/** 按记录原样算，不再识别旧版提前续费；账期计算去掉停用状态后用它，否则会绕过 settleLegacyEarly 的停用判断 */
function chargesAsRecorded(s: Subscription, from: string, to: string, today: string): Charge[] {
  if (s.expires && s.chargeLeadDays == null) s = migrateRenewalRules(s);
  if (isFreeBundlePhase(s)) return recordedOnlyCharges(s, from, to, today);
  const recorded = new Set((s.payments ?? []).map((p) => p.date));
  const known = (c: Charge) => !s.estimateFrom || c.date >= s.estimateFrom || recorded.has(c.date);
  const raw = rawCharges(s, from, to, today).filter(known);
  const b = s.bonus;
  if (!b || !validDay(b.from) || !validDay(b.until) || s.cycle.unit === 'lifetime') return raw;
  // 赠送期：期间的预测扣款去掉，之后从赠送结束日重新按周期起算；实际扣款记录照旧保留
  const manualStop = isManual(s) ? manualDueOf(s) : undefined;
  const paid = new Set((s.payments ?? []).map((p) => p.date));
  const settled = new Set((s.payments ?? []).map((p) => p.serviceDate));
  const lastPaid = (s.payments ?? []).filter((p) => !p.kind).reduce((m, p) => (p.date > m ? p.date : m), '');
  const keep = raw.filter((c) => paid.has(c.date) || (c.serviceDate ?? c.date) < b.from);
  const afterTo = manualStop && addDays(manualStop, -1) < to ? addDays(manualStop, -1) : to;
  // 手动续订已有实付记录时以记录为准，绝不在赠送期后额外虚构未付扣款
  const after =
    manualStop && (s.payments?.length || b.until >= manualStop)
      ? []
      : schedule(s, b.until, from, afterTo, today, lastPaid > renewalDate(s, b.until) ? lastPaid : addDays(renewalDate(s, b.until), -1));
  // 后付费：赠送结束日起用的那一期才再出账单
  const postpaid = isPostpaid(s);
  return keep
    .concat(
      after.filter(
        (c) =>
          !paid.has(c.date) &&
          !settled.has(c.serviceDate ?? c.date) &&
          known(c) &&
          (!postpaid || (c.serviceDate ?? c.date) >= b.until) &&
          (!manualStop ||
            ((c.serviceDate ?? c.date) < manualStop && ((c.date === b.until && c.date < manualStop) || diffDays(c.date, manualStop) > cycleDays(s.cycle) / 2))),
      ),
    )
    .sort((x, y) => x.date.localeCompare(y.date));
}

/** 只对新增的历史推算去重。跨日补记仍然结清同一服务期，提前续费优先用记录里的服务日期。
 * 用整段记录判断，即使报告的查询区间只有推算当天，也不能再算一次。 */
function earlierCharges(s: Subscription, boundary: string, from: string, to: string, today: string, future: Charge[]): Charge[] {
  const covered = new Set([...(s.payments ?? []), ...future].map((p) => p.date));
  if (isPostpaid(s)) return schedule(s, boundary, from, to, today).filter((c) => !covered.has(c.date));
  // 对齐后的截止日可能落在短月月底，首期和提前扣款规则也要从真正的开始日算。
  const aligned = alignedHistoryBoundary(s.start, s.cycle, boundary) === boundary;
  const view = aligned ? { ...s, billingStart: undefined } : s;
  const anchor = aligned ? s.start : boundary;
  const at = (k: number) => nthCharge(anchor, s.cycle, k);
  // 边界那期的原付款可能略早于校正后的起点。优先认边界上或之后的记录，
  // 否则才允许最后一笔提前付款占用该期。此前的跨月补记仍然覆盖已经开始的那一期。
  const payments = (s.payments ?? []).filter((p) => !p.kind);
  const serviceOf = (p: Payment) => p.serviceDate ?? p.date;
  const following = at(nearestCycle(anchor, s.cycle, boundary, at) + 1);
  const boundaryPayment = payments.reduce<string | undefined>((latest, p) => {
    const service = serviceOf(p);
    return diffDays(boundary, service) <= diffDays(service, following) ? latestDay(latest, service) : latest;
  }, undefined);
  const paid = new Set<string>();
  for (const p of payments) {
    const service = serviceOf(p);
    if (service < s.start || service >= boundary) continue;
    const day = (k: number) => (p.serviceDate ? at(k) : renewalDate(view, at(k), k === 0));
    const k = nearestCycle(anchor, s.cycle, service, day);
    if (service === boundaryPayment && at(k) === boundary) continue;
    const index = day(k) > service && at(k - 1) >= s.start ? k - 1 : k;
    paid.add(renewalDate(view, at(index), index === 0));
  }
  return schedule(view, anchor, from, to, today)
    .filter((c) => (c.serviceDate ?? c.date) < boundary && !covered.has(c.date) && !paid.has(c.date))
    .map((c) => ({ ...c, sub: s }));
}

function rawCharges(s: Subscription, from: string, to: string, today: string): Charge[] {
  const pays = (s.payments ?? []).slice().sort((a, b) => a.date.localeCompare(b.date));
  const renewals = pays.filter((p) => !p.kind);
  const manualStop = isManual(s) ? manualDueOf(s) : undefined;
  // 后付费：停止日之后才出的最后一张账单仍属于停止前的服务期
  const postpaidBefore = (date: string, stop: string) => isPostpaid(s) && chargeServicePeriod(s, date).from <= stop;
  if (pays.length) {
    // 扣款失败的记一笔 0，不计入支出，但留在记录里
    const out: Charge[] = pays
      .filter((p) => p.date >= from && p.date <= to && (!s.stop || p.date <= s.stop.date || p.kind === 'refund' || postpaidBefore(p.date, s.stop.date)))
      .map((p) => ({
        sub: s,
        date: p.date,
        amount: p.kind === 'failed' ? 0 : p.amount,
        currency: s.currency,
        projected: p.date > today,
        kind: p.kind,
        settled: p.kind === 'failed' ? undefined : p.settled,
        note: p.note,
        ...(p.serviceDate ? { serviceDate: p.serviceDate } : {}),
        ...(p.methodId ? { methodId: p.methodId } : {}),
        ...(p.viaMethodId ? { viaMethodId: p.viaMethodId } : {}),
        ...(p.fundingMethodId ? { fundingMethodId: p.fundingMethodId } : {}),
        ...(p.funding?.length ? { funding: p.funding } : {}),
      }));
    if (s.cycle.unit === 'lifetime') return out;
    // 开始日之前付的首购结清的是开始那一期，不再推算出开始日这一笔
    const latest = renewals.at(-1)?.date;
    const last = !latest ? (s.billingStart ?? s.start) : paysFirstPeriod(s, latest) ? s.start : latest;
    // 手动续订：到期边界之后绝不自动生成或预测扣款
    const future = manualStop ? [] : schedule(s, s.nextDue ?? last, from, to, today, last, true);
    const earlierCap = [to, s.billingStart ? addDays(s.billingStart, -1) : undefined, manualStop ? addDays(manualStop, -1) : undefined]
      .filter((d): d is string => !!d)
      .sort()[0];
    const earlier = s.billingStart && s.start < s.billingStart && earlierCap >= from ? earlierCharges(s, s.billingStart, from, earlierCap, today, future) : [];
    return earlier.concat(out, future).sort((a, b) => a.date.localeCompare(b.date));
  }
  if (s.cycle.unit === 'lifetime') {
    if (s.bundleAvail && !availCoversDay(s.bundleAvail, s.start)) return [];
    return s.start >= from && s.start <= to ? [{ sub: s, date: s.start, amount: priceAt(s, s.start), currency: s.currency, projected: s.start > today }] : [];
  }
  const anchor = billingAnchor(s);
  if (manualStop) {
    if (s.status === 'trial' && s.trialEnd && manualStop <= s.trialEnd) return [];
    const cap = to < manualStop ? to : addDays(manualStop, -1);
    if (cap < from) return [];
    return schedule(s, anchor, from, cap, today).filter(
      (c) => (c.date === anchor && c.date < manualStop) || diffDays(c.date, manualStop) > cycleDays(s.cycle) / 2,
    );
  }
  if (s.nextDue) {
    const before = schedule(s, anchor, from, to < s.nextDue ? to : addDays(s.nextDue, -1), today).filter(
      (c) => diffDays(c.date, s.nextDue!) > cycleDays(s.cycle) / 2,
    );
    return before.concat(schedule(s, s.nextDue, from, to, today, '', true));
  }
  return schedule(s, anchor, from, to, today);
}

const legacyRefund = (p: Payment) => !p.kind && p.amount < 0;
const withRefundKind = (ps: Payment[] | undefined) => (ps?.some(legacyRefund) ? ps.map((p) => (legacyRefund(p) ? { ...p, kind: 'refund' as const } : p)) : ps);

/** 旧数据把退款记成不带类型的负数扣款：归为退款，金额不变，历程、日历、报告和续费推算才认得出。 */
export function migrateLegacyRefunds(s: Subscription): Subscription {
  const payments = withRefundKind(s.payments);
  const phases = s.phases?.some((p) => p.payments?.some(legacyRefund))
    ? s.phases.map((p) => (p.payments?.some(legacyRefund) ? { ...p, payments: withRefundKind(p.payments) } : p))
    : s.phases;
  return payments === s.payments && phases === s.phases ? s : { ...s, payments, ...(phases ? { phases } : {}) };
}

/** 存储层读出的订阅统一经过这里：旧退款写法、旧 expires 续费规则在内存里转成现行口径，不改库。 */
export function migrateStored(s: Subscription): Subscription {
  return migrateRenewalRules(migrateLegacyRefunds(s));
}

/** 兼容旧 expires：围绕旧到期日查找上一扣款，固定推导结果，不随读取日期漂移。 */
export function migrateRenewalRules(s: Subscription): Subscription {
  if (!s.expires || s.chargeLeadDays != null || !validDay(s.expires)) return s;
  if (s.stop || s.end || s.cycle.unit === 'lifetime') return { ...s, chargeLeadDays: 0 };
  const clean = { ...s, expires: undefined };
  const candidates = chargesBetween(clean, addDays(s.expires, -3660), s.expires, s.expires).filter((c) => !c.kind);
  const charge = candidates.at(-1);
  if (!charge || charge.sub.cycle.unit === 'lifetime') return { ...s, chargeLeadDays: 0 };
  const n = diffDays(charge.date, s.expires);
  // 合法的提前扣款天数一定短于一个完整计费周期，也不能把与 (charge.date, expires] 重叠的赠送期到期日算作提前扣款
  const nextCycle = nthCharge(charge.date, charge.sub.cycle, 1);
  const inBonusSpan = !!(charge.sub.bonus && charge.sub.bonus.until > charge.date && s.expires >= charge.sub.bonus.from);
  if (n <= 0 || n > 3660 || s.expires >= nextCycle || inBonusSpan) return { ...s, chargeLeadDays: 0 };
  const patch = { chargeLeadDays: n, cancelLeadDays: s.cancelLeadDays ?? 0, renewalOffsetDays: n };
  return { ...s, ...patch, ...(s.phases ? { phases: s.phases.map((p) => (p.start === charge.sub.start ? { ...p, ...patch } : p)) } : {}) };
}

function sameRenewalHistory(a: Subscription['renewalHistory'], b: Subscription['renewalHistory']): boolean {
  const aa = a ?? [];
  const bb = b ?? [];
  if (aa.length !== bb.length) return false;
  return aa.every((x, i) => {
    const y = bb[i];
    return x.from === y.from && x.chargeLeadDays === y.chargeLeadDays && x.cancelLeadDays === y.cancelLeadDays;
  });
}

/** 更新当前阶段规则，旧规则留在历史中；存储的下次扣款日随规则、周期、计费锚点一起重算（手动改了的除外）。调用方在 syncPhase 前使用。 */
export function preserveRenewalHistory(previous: Subscription, next: Subscription, today: string): Subscription {
  const cur = next.phases?.length ? currentPhase(next, today) : next;
  const saved = migrateRenewalRules(previous);
  let old = currentPhase(saved, today);
  // 开始日跨过今天，表单可能已切到另一段。优先按开始日配对，移动了标识才按原顺序找。
  if (next.phases?.length && cur.start !== old.start) {
    const before = phaseSubs(saved);
    const after = phaseSubs(next);
    const match =
      before.find((p) => p.start === cur.start) ?? (before.length === after.length ? before[after.findIndex((p) => p.start === cur.start)] : undefined);
    if (!match) return next;
    old = match;
  }
  const anchorMoved = (old.billingStart ?? old.start) !== (cur.billingStart ?? cur.start);
  const sameRules = (old.chargeLeadDays ?? 0) === (next.chargeLeadDays ?? 0) && (old.cancelLeadDays ?? 0) === (next.cancelLeadDays ?? 0);
  const initial = { from: old.start, chargeLeadDays: old.chargeLeadDays ?? 0, cancelLeadDays: old.cancelLeadDays ?? 0 };
  // 显式提交了修改后（或清空）的 renewalHistory / renewalOffsetDays 时尊重调用方意图；省略或与旧值语义相同时保留并按生效日追加历史
  const explicitHistory =
    Array.isArray(next.renewalHistory) && (next.renewalHistory.length === 0 || !sameRenewalHistory(next.renewalHistory, old.renewalHistory));
  const explicitOffset = next.renewalOffsetDays !== undefined && next.renewalOffsetDays !== old.renewalOffsetDays;
  const renewalOffsetDays = explicitOffset ? next.renewalOffsetDays || undefined : old.renewalOffsetDays;
  const renewalHistory = explicitHistory
    ? next.renewalHistory!.length
      ? next.renewalHistory
      : undefined
    : sameRules
      ? old.renewalHistory
      : [
          ...(old.renewalHistory ?? [initial]).filter((r) => r.from < today),
          { from: today, chargeLeadDays: next.chargeLeadDays ?? 0, cancelLeadDays: next.cancelLeadDays ?? 0 },
        ];
  const out: Subscription = { ...next, renewalHistory, renewalOffsetDays };
  // 从自动续订切为手动续订：忽略老订阅可能残留的过期 nextDue，按自动视图钉住当前服务到期边界，并固化此前推算出的历史扣款
  if (!isManual(old) && isManual(out)) {
    const keepExplicit = !!out.nextDue && out.nextDue !== old.nextDue;
    // 同次更正开始日时，用更正后的起点和初始价格日期推算。保留旧周期和原价，避免把新方案追溯到历史。
    const autoSource: Subscription =
      anchorMoved || old.start !== cur.start
        ? { ...old, start: cur.start, billingStart: cur.billingStart, priceHistory: cur.priceHistory, nextDue: anchorMoved ? undefined : old.nextDue }
        : old;
    const due = keepExplicit ? out.nextDue! : autoToManualDue(autoSource, today);
    if (!due) return out;
    if (!out.phases?.length) {
      const payments = materializeManualTransition(autoSource, out.payments ?? old.payments, due, today);
      return { ...out, nextDue: due, ...(payments !== undefined ? { payments } : {}) };
    }
    const phases = out.phases.map((p) =>
      p.start === cur.start ? { ...p, payments: materializeManualTransition(autoSource, p.payments ?? old.payments, due, today) } : p,
    );
    return { ...out, nextDue: due, phases };
  }
  // 手动续订的 nextDue 是显式已付边界，不是自动排期锚点；改周期、改开始日或提前天数时绝不重算它
  if (isManual(out)) return out;
  // 表单没碰下次扣款日时才重算；手动填的、或这次保存前已重算过的（与库里不同）保持原样
  if (!old.nextDue || next.nextDue !== old.nextDue) return out;
  // 多段订阅的表单顶层没有这一段的记录和锚点，从这一段取
  const basis: Subscription = next.phases?.length
    ? { ...out, phases: undefined, start: cur.start, billingStart: cur.billingStart, payments: cur.payments }
    : out;
  const cycleChanged = old.cycle.unit !== next.cycle.unit || old.cycle.every !== next.cycle.every;
  // 补算边界的移动不应改写已经记录的下次扣款。偏离旧排期的手填日期也保留。
  if (
    !cycleChanged &&
    anchorMoved &&
    sameRules &&
    ((cur.billingStart && cur.payments?.some((p) => !p.kind)) || (old.start !== cur.start && renewalAnchor(old, old.nextDue) !== billingAnchor(old)))
  )
    return out;
  const moved = cycleChanged || anchorMoved;
  if (moved) return { ...out, nextDue: rebaseNextDue(basis, old.nextDue) };
  if (sameRules || old.nextDue <= today || old.nextDue === billingAnchor(old)) return out;
  // 只改了提前扣款天数：同一期服务，按新天数换算扣款日（不早于今天）
  const service = addDays(old.nextDue, renewalRuleAt(old, old.nextDue).chargeLeadDays ?? 0);
  const due = addDays(service, -(next.chargeLeadDays ?? 0));
  return { ...out, nextDue: due < today ? today : due };
}

/** 续费记录结清的那一期从哪天开始：提前续费看 serviceDate；开始日之前付的首购结清的是开始那一期。 */
export function paidService(s: Subscription, p: Payment): string {
  return p.serviceDate ?? (paysFirstPeriod(s, p.date) ? s.start : p.date);
}

/** 开始日前一个周期内（含提前扣款天数）付的续费是首购：没有 billingStart 时它结清开始那一期；更早的是挪开始日留下的旧记录，不算。 */
function paysFirstPeriod(s: Subscription, date: string): boolean {
  return !s.billingStart && s.cycle.unit !== 'lifetime' && date < s.start && date > addDays(nthCharge(s.start, s.cycle, -1), -maxChargeLead(s));
}

/**
 * 周期或计费锚点改了以后，按新规则重算存储的下次扣款日：最后一笔续费结清离它服务起点最近的一期，下一期就是下次扣款；
 * 没有续费记录时取离原下次扣款日最近的一期。算不出（买断、后付费、分开记、早于锚点）时清掉，回到按记录推算。
 */
function rebaseNextDue(s: Subscription, old: string): string | undefined {
  if (s.cycle.unit === 'lifetime' || isPostpaid(s) || isSeparate(s)) return undefined;
  const anchor = billingAnchor(s);
  const last = (s.payments ?? []).filter((p) => !p.kind).reduce<Payment | undefined>((m, p) => (!m || p.date > m.date ? p : m), undefined);
  const service = (k: number) => (k === 0 ? anchor : addDays(nthCharge(anchor, s.cycle, k), s.renewalOffsetDays ?? 0));
  const cash = (k: number) => renewalDate(s, nthCharge(anchor, s.cycle, k), k === 0);
  const ref = last ? paidService(s, last) : old;
  const at = last ? service : cash;
  const k = nearestCycle(anchor, s.cycle, ref, at);
  const n = last ? k + 1 : k;
  return n < 0 ? undefined : cash(n);
}

/** 更正当前段开始日或周期时，在保留的到期/扣款日旁给出按新排期算出的日期。
 * 只建议能实际生效的日期，不用付款日猜测用户的选择，也不把过去的手动到期日推到未来。 */
export function startDueChoice(previous: Subscription, updated: Subscription, today: string) {
  const old = currentPhase(previous, today);
  const phase = currentPhase(updated, today);
  const manual = isManual(phase);
  const cycleChanged = phase.cycle.unit !== old.cycle.unit || phase.cycle.every !== old.cycle.every;
  // 自动续订改周期时保存逻辑已会重算。手动续订只在有固定到期日时才有两种结果。
  if (cycleChanged ? !manual || !old.nextDue : old.start === phase.start) return;
  if (
    phase.status !== 'active' ||
    phase.stop ||
    phase.cycle.unit === 'lifetime' ||
    isPostpaid(phase) ||
    isSeparate(phase) ||
    isManual(old) !== manual ||
    phase.start > today ||
    (phase.billingStart && phase.billingStart < phase.start)
  )
    return;
  // 改了别的阶段或新建/删除阶段时，不能用别的方案的到期日作比较。
  const previousPhases = phaseSubs(previous);
  const updatedPhases = phaseSubs(updated);
  if (
    previousPhases.length !== updatedPhases.length ||
    previousPhases.findIndex((p) => p.start === old.start) !== updatedPhases.findIndex((p) => p.start === phase.start)
  )
    return;
  const recorded = old.payments?.some((p) => !p.kind);
  if (!recorded && !manual && (!old.nextDue || renewalAnchor(old, old.nextDue) === billingAnchor(old))) return;
  const due = (s: Subscription) => (manual ? manualDueOf(s) : nextCharge(s, today));
  const original = due({ ...phase, nextDue: old.nextDue });
  if (!original || original < today) return;
  const scheduleOnly = { ...phase, billingStart: undefined, nextDue: undefined, payments: undefined };
  // 改周期后原到期日可能更接近新周期的起点（例如月付改年付），按今天所在周期给出到期日。
  const aligned = cycleChanged
    ? defaultManualDue(scheduleOnly, today)
    : manual
      ? alignedHistoryBoundary(phase.start, phase.cycle, original)
      : rebaseNextDue(scheduleOnly, original);
  if (
    !aligned ||
    aligned === original ||
    aligned < today ||
    aligned <= phase.start ||
    (phase.end && aligned > phase.end) ||
    phase.payments?.some((p) => !p.kind && paidService(phase, p) >= aligned) ||
    due({ ...phase, nextDue: aligned }) !== aligned
  )
    return;
  const current = due(phase);
  return current ? { current, original, aligned } : undefined;
}

/** 某天已经记下的普通付款不算「下一次扣款」：今天该扣而没记（推算、待缴）的仍算今天 */
export function isPaidOnDay(c: Pick<Charge, 'date' | 'unpaid' | 'sub'>, day: string): boolean {
  return c.date === day && !c.unpaid && !!c.sub.payments?.some((p) => !p.kind && p.date === day);
}

/** 查找下一次扣款的日期上限：覆盖最长周期、提前扣款天数、赠送期与已预缴的账单 */
export function nextChargeHorizon(s: Subscription, from: string, minDays = 396, lookAheadCycles = 2): string {
  return chargeLookupWindow(s, from, minDays, lookAheadCycles).until;
}

function chargeLookupWindow(s: Subscription, from: string, minDays: number, lookAheadCycles = 2) {
  const phases = phaseSubs(s);
  const span = Math.max(0, ...phases.map((p) => (p.cycle.unit === 'lifetime' ? 0 : cycleDays(p.cycle))));
  const lead = Math.max(0, ...phases.map((p) => maxChargeLead(p)));
  const bonusExtra = Math.max(0, ...phases.map((p) => (p.bonus && validDay(p.bonus.until) && p.bonus.until > from ? diffDays(from, p.bonus.until) : 0)));
  let lastPrepaid: string | undefined;
  let allocationThrough: string | undefined;
  for (const phase of phases) {
    if (!isSeparate(phase) || !phase.payments?.some((p) => !p.kind)) continue;
    const { bills, pending, truncatedThrough } = settleBills(phase, from);
    const prepaid = bills.findLast((b) => b.status === 'prepaid')?.date;
    if (prepaid && (!lastPrepaid || prepaid > lastPrepaid)) lastPrepaid = prepaid;
    if (pending.length && truncatedThrough && (!allocationThrough || truncatedThrough < allocationThrough)) allocationThrough = truncatedThrough;
  }
  const lastDue = phases
    .map((p) => p.nextDue)
    .filter((d): d is string => !!d && validDay(d))
    .sort()
    .at(-1);
  const lastCovered = [lastPrepaid, lastDue]
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);
  const prepaidExtra = lastCovered && lastCovered > from ? diffDays(from, lastCovered) : 0;
  const days = Math.max(minDays, Math.ceil(span * Math.max(2, lookAheadCycles)) + lead + Math.max(bonusExtra, prepaidExtra) + 32);
  const until = addFutureDays(from, days);
  return { until: allocationThrough && allocationThrough < until ? allocationThrough : until, allocationThrough };
}

export function renewalDates(s: Subscription, from: string): { nextCharge?: string; serviceExpires?: string; cancelBy?: string; allocationPending?: true } {
  s = migrateRenewalRules(s);
  const { until, allocationThrough } = chargeLookupWindow(s, from, 32);
  // 与 nextCharge 同一口径：跳过分开记已缴的账单与今天已记下的付款
  const charge = chargesBetween(s, from, until, from).find((c) => !c.kind && !c.paidOn && !isPaidOnDay(c, from));
  const md = manualDue(s, from);
  if (md && md.date >= from && (!charge || md.date < charge.date)) {
    return { nextCharge: md.date, serviceExpires: md.date };
  }
  if (!charge) return allocationThrough ? { allocationPending: true } : {};
  if (charge.sub.cycle.unit === 'lifetime') return {};
  const rule = renewalRuleAt(charge.sub, charge.date);
  // 后付费的账单为已用完的一期付款，没有「服务到期」
  if (isPostpaid(charge.sub)) return { nextCharge: charge.date };
  const rawExpiry = charge.serviceDate ?? chargeServicePeriod(charge.sub, charge.date).from;
  // 今天刚好是新阶段/新订阅的首日（无实付记录、无提前扣款）：今天不是到期日，到期日是这一期结束
  const serviceExpires =
    charge.date === from && rawExpiry === from && charge.date === billingAnchor(charge.sub)
      ? chargeServicePeriod(charge.sub, charge.date, charge.serviceDate).until
      : rawExpiry;
  return {
    nextCharge: charge.date,
    serviceExpires,
    cancelBy: rule.cancelLeadDays > 0 ? addDays(charge.date, -rule.cancelLeadDays) : undefined,
  };
}

/** 非续费默认截在下次现金扣款之前；已过取消截止时须再承担下一期。 */
export function nonrenewalDate(s: Subscription, today: string): string | undefined {
  const dates = renewalDates(s, today);
  if (dates.allocationPending) return undefined;
  // 后付费：没有预付期，默认用到当期结束（下张账单前一天），最后一张账单照出
  if (isPostpaid(currentPhase(s, today))) return dates.nextCharge ? addDays(dates.nextCharge, -1) : today;
  if (!dates.nextCharge) return billingPeriod(s, today).paidThrough;
  if (dates.cancelBy && today > dates.cancelBy) return billingPeriod(s, dates.nextCharge).paidThrough;
  return addDays(dates.nextCharge, -1);
}
/**
 * 这一笔扣款后来退回的钱：同一阶段、同一币种、日期落在这笔的服务期内的退款（原样返回，金额为负）。
 * 退款、补差这类非周期扣款本身没有对应的退款；终身买断按扣款日之后算
 */
export function refundsOf(c: Charge): Payment[] {
  if (c.kind || c.projected) return [];
  const p = c.sub.cycle.unit === 'lifetime' ? { from: c.date, until: '9999-12-31' } : chargeServicePeriod(c.sub, c.date, c.serviceDate);
  return (c.sub.payments ?? []).filter((x) => x.kind === 'refund' && (x.currency ?? c.sub.currency) === c.currency && x.date >= p.from && x.date < p.until);
}

/** 服务覆盖期不随现金日提前；实付落在预定扣款上时恢复原始月末日号。 */
export function chargeServicePeriod(s: Subscription, cashDate: string, serviceDate?: string): { from: string; until: string } {
  const offset = s.renewalOffsetDays ?? 0;
  const anchor = renewalAnchor(s, cashDate);
  const first = firstCycle(s, anchor);
  const guess = Math.max(first, Math.round(diffDays(anchor, cashDate) / cycleDays(s.cycle)));
  const maxLead = maxChargeLead(s);
  const original = billingAnchor(s);
  if (isPostpaid(s)) {
    // 不在边界当天付（1 月 5 日才交 12 月电费，锚点没能还原到原始边界）：结清的是付款日前最近结束的一期
    if (anchor !== original) {
      const base = firstCycle(s, original);
      const near = Math.max(base, Math.round(diffDays(original, cashDate) / cycleDays(s.cycle)));
      // 当天另有一笔正常扣款的边界已由那笔结清（4 月 30 日交了 4 月账单，5 月 3 日补交的是 3 月的）
      const onTime = new Set((s.payments ?? []).filter((p) => !p.kind && p.date !== cashDate).map((p) => p.date));
      // 往前几期都已结清（重复扣款）时仍归最近结束的一期，不落到不在边界上的时段
      let latest: number | undefined;
      for (let k = near + 1; k > base && k >= near - 2; k--) {
        const due = renewalDate(s, nthCharge(original, s.cycle, k));
        if (due > cashDate) continue;
        latest ??= k;
        if (onTime.has(due)) continue;
        latest = k;
        break;
      }
      if (latest != null) {
        const boundary = nthCharge(original, s.cycle, latest);
        const prev = nthCharge(original, s.cycle, latest - 1);
        return { from: serviceDate ?? (prev === original ? prev : addDays(prev, offset)), until: addDays(boundary, offset) };
      }
    }
    // 后付费：账单覆盖刚结束的 [上一边界, 本边界)
    for (let k = Math.max(first, guess - 2); k <= guess + Math.ceil(maxLead / cycleDays(s.cycle)) + 2; k++) {
      const boundary = nthCharge(anchor, s.cycle, k);
      if (renewalDate(s, boundary) !== cashDate) continue;
      const prev = nthCharge(anchor, s.cycle, k - 1);
      return { from: serviceDate ?? (prev === original ? prev : addDays(prev, offset)), until: addDays(boundary, offset) };
    }
    const until = addDays(cashDate, renewalRuleAt(s, cashDate).chargeLeadDays);
    return { from: serviceDate ?? addDays(nthCharge(addDays(until, -offset), s.cycle, -1), offset), until };
  }
  const extend = (until: string) => {
    // 校正开始日后，最后一笔已记付款的服务截止日以选定日期为准，付款日不变。
    // 暂停、关联可用期和跳期预付有各自的覆盖规则，不把未使用的中间期算进来。
    if (s.nextDue && s.nextDue > (serviceDate ?? cashDate) && !isSeparate(s) && !s.pauses?.length && !s.bundleAvail && !s.stop && s.cycle.unit !== 'lifetime') {
      const end = isManual(s) ? s.nextDue : addDays(s.nextDue, renewalRuleAt(s, s.nextDue).chargeLeadDays);
      if (
        Math.abs(diffDays(until, end)) < cycleDays(s.cycle) / 2 &&
        (!s.payments?.length ||
          (s.billingStart &&
            s.billingStart >= s.start &&
            s.payments.some((p) => !p.kind && p.date === cashDate) &&
            !s.payments.some((p) => !p.kind && p.date > cashDate)))
      )
        until = end;
    }
    return extendBonus(s, until);
  };
  // 提前续费：现金日不在边界上，按它结清的那一期找边界；优先原锚点以保留月底日号
  if (serviceDate && s.payments?.some((p) => p.date === cashDate && p.serviceDate === serviceDate)) {
    const base = firstCycle(s, original);
    const near = Math.max(base, Math.round(diffDays(original, serviceDate) / cycleDays(s.cycle)));
    for (let k = Math.max(base, near - 2); k <= near + 2; k++) {
      const boundary = nthCharge(original, s.cycle, k);
      if (boundary === serviceDate || addDays(boundary, offset) === serviceDate)
        return { from: serviceDate, until: extend(addDays(nthCharge(original, s.cycle, k + 1), offset)) };
    }
    return { from: serviceDate, until: extend(addDays(nthCharge(addDays(serviceDate, -offset), s.cycle, 1), offset)) };
  }
  for (let k = Math.max(first, guess - 2); k <= guess + Math.ceil(maxLead / cycleDays(s.cycle)) + 2; k++) {
    const boundary = nthCharge(anchor, s.cycle, k);
    if (renewalDate(s, boundary, boundary === original) === cashDate)
      return {
        from: serviceDate ?? (boundary === original ? boundary : addDays(boundary, offset)),
        until: extend(addDays(nthCharge(anchor, s.cycle, k + 1), offset)),
      };
  }
  const from = serviceDate ?? addDays(cashDate, renewalRuleAt(s, cashDate).chargeLeadDays);
  return { from, until: extend(addDays(nthCharge(addDays(from, -offset), s.cycle, 1), offset)) };
}

/**
 * 归期日：后付费的周期账单按它结清的服务期末日算（9 月 1 日交的 8 月电费归 8 月 31 日），与读数同一天；
 * 其余（预付费、退款、调整）按扣款日。详情页的柱子位置、扣款记录分年用它，日历与现金统计仍按扣款日
 */
export function chargeDay(c: Pick<Charge, 'sub' | 'date' | 'serviceDate' | 'kind'>): string {
  return !c.kind && isPostpaid(c.sub) ? addDays(chargeServicePeriod(c.sub, c.date, c.serviceDate).until, -1) : c.date;
}

/** 一段日子 [first, last] 的中间一天：后付费账单与用量的柱子画在所属周期中间，不贴着下个月的刻度 */
export function midDay(first: string, last: string): string {
  return addDays(first, Math.floor(diffDays(first, last) / 2));
}

/** 服务端全记录写入也保留规则历史；不依赖客户端是否携带历史项。多阶段时各段只读自身字段，绝不把顶层 nextDue 或续费规则泄漏到历史阶段。 */
export function reconcileRenewalRules(previous: Subscription | undefined, next: Subscription, today: string): Subscription {
  next = migrateRenewalRules(next);
  if (!previous) {
    const clean = <T extends { renewalHistory?: unknown[]; renewalOffsetDays?: number }>(x: T): T => {
      const hasEmptyHistory = Array.isArray(x.renewalHistory) && !x.renewalHistory.length;
      const hasZeroOffset = x.renewalOffsetDays === 0;
      if (!hasEmptyHistory && !hasZeroOffset) return x;
      const out = { ...x };
      if (hasEmptyHistory) delete out.renewalHistory;
      if (hasZeroOffset) delete out.renewalOffsetDays;
      return out;
    };
    const cleaned = clean(next);
    return cleaned.phases?.length ? { ...cleaned, phases: cleaned.phases.map(clean) } : cleaned;
  }
  previous = migrateRenewalRules(previous);
  if (!next.phases?.length) return preserveRenewalHistory(previous, next, today);
  const old = phaseSubs(previous);
  const cleanBase: Subscription = {
    ...next,
    phases: undefined,
    expires: undefined,
    billingStart: undefined,
    renewal: undefined,
    chargeLeadDays: undefined,
    cancelLeadDays: undefined,
    renewalHistory: undefined,
    renewalOffsetDays: undefined,
    contract: undefined,
    stop: undefined,
    billing: undefined,
    methodId: undefined,
    region: undefined,
    priceHistory: undefined,
    intro: undefined,
    bonus: undefined,
    payments: undefined,
    nextDue: undefined,
    bundle: undefined,
    end: undefined,
  };
  const phases = next.phases.map((p) => {
    const before = old.find((v) => v.start === p.start);
    if (!before) {
      // 新阶段如果显式传了空的 renewalHistory / 0 偏移，清掉占位值
      const out = { ...p };
      if (Array.isArray(out.renewalHistory) && !out.renewalHistory.length) delete out.renewalHistory;
      if (out.renewalOffsetDays === 0) delete out.renewalOffsetDays;
      return out;
    }
    const revised = preserveRenewalHistory(before, { ...cleanBase, ...p }, today);
    const out = { ...p };
    if (revised.renewalHistory !== undefined) out.renewalHistory = revised.renewalHistory;
    else delete out.renewalHistory;
    if (revised.renewalOffsetDays !== undefined) out.renewalOffsetDays = revised.renewalOffsetDays;
    else delete out.renewalOffsetDays;
    if (revised.nextDue !== undefined) out.nextDue = revised.nextDue;
    else delete out.nextDue;
    if (revised.payments !== p.payments) {
      if (revised.payments !== undefined) out.payments = revised.payments;
      else delete out.payments;
    }
    return out;
  });
  const last = phases.reduce((a, b) => (b.start >= a.start ? b : a));
  const out: Subscription = { ...next, phases };
  if (last.renewalHistory !== undefined) out.renewalHistory = last.renewalHistory;
  else delete out.renewalHistory;
  if (last.renewalOffsetDays !== undefined) out.renewalOffsetDays = last.renewalOffsetDays;
  else delete out.renewalOffsetDays;
  return out;
}

interface PendingRenewal {
  kind: 'auto' | 'bill' | 'manual';
  phase: Subscription;
  date: string;
  amount: number;
  currency: string;
}

/** 提醒和体检共用。手动到期只是选择，不写入扣款排期；并行阶段的实际扣款独立保留。 */
export function pendingRenewals(s: Subscription, today: string, until: string, includeOverdue = false): PendingRenewal[] {
  const events: PendingRenewal[] = [];
  const stopped = isStopped(effectiveStatus(s, today));
  for (const c of chargesBetween(s, today, until, today)) {
    if (c.kind || c.paidOn || isPaidOnDay(c, today)) continue;
    const phase = c.sub;
    if (stopped && !isPostpaid(phase)) continue;
    // 追踪起点之前的账单视为已缴，只有明确待缴的余款才提示。
    if (isSeparate(phase) && c.unpaid !== 'due') continue;
    // 手动阶段生效后的推算行是已购服务，只有未来切入手动阶段的首笔另列。
    if (isManual(phase) && phase.start <= today) continue;
    if (phase.cycle.unit === 'lifetime' && c.date === today) continue;
    const kind = isManual(phase) ? 'manual' : isSeparate(phase) ? 'bill' : 'auto';
    events.push({ kind, phase, date: c.date, amount: c.amount, currency: c.currency });
  }
  const due = manualDue(s, today);
  if (due && (includeOverdue || due.date >= today) && due.date <= until) {
    const phase = currentPhase(s, today);
    events.push({ kind: 'manual', phase, date: due.date, amount: priceAt(phase, due.date), currency: phase.currency });
    events.sort((a, b) => a.date.localeCompare(b.date));
  }
  return events;
}

/** 同一订阅的下次扣款与手动到期可能来自两个并行阶段，即使同日也不能合并。 */
export function nextRenewals(s: Subscription, today: string, until?: string, includeOverdue = false): PendingRenewal[] {
  const horizon = until ?? (!s.phases?.length && s.cycle.unit === 'lifetime' ? s.start : nextChargeHorizon(s, today));
  const events = pendingRenewals(s, today, horizon, includeOverdue);
  const first = events[0];
  if (!first) return [];
  const other = events.find((e) => (e.kind === 'manual') !== (first.kind === 'manual'));
  return other ? [first, other] : [first];
}

/** 今天及以后的第一次扣款；今天该扣的仍算下次扣款，今天已记的付款不算。界面、MCP 与提醒都传今天；
 * 按某天起的排期推算（第二个参数不是今天）时传 asOf = false，那天记下的付款照样算一笔 */
export function nextCharge(s: Subscription, today: string, asOf = true): string | undefined {
  if (!s.phases?.length && s.cycle.unit === 'lifetime') {
    if (isFreeBundlePhase(s)) return undefined;
    if (s.bundleAvail && !availCoversDay(s.bundleAvail, s.start)) return undefined;
    return s.start > today ? s.start : undefined;
  }
  // 后付费停止后还有最后一张账单，交给 chargesBetween 判断
  if (s.stop && s.stop.date <= today && !isPostpaid(s)) return undefined;
  // 提前续费后下一笔可能在将近两个周期之后；分开记时已预缴的账单（带 paidOn）不算下一笔
  const horizon = nextChargeHorizon(s, today);
  // 今天已经记下的付款是已扣的钱，不是下一笔；今天该扣而没记（推算、待缴）的仍算今天
  const found = chargesBetween(s, today, horizon, today).find((c) => !c.kind && !c.paidOn && !(asOf && isPaidOnDay(c, today)))?.date;
  // 手动续订未过期或今日到期时返回到期日（逾期则不返回过去日期，由 manualDue 单独呈现）
  const md = manualDue(s, today);
  const manual = md && md.date >= today ? md.date : undefined;
  if (manual && (!found || manual < found)) return manual;
  return found;
}

/** 整段账的起点：开始日前提前付的首期（paysFirstPeriod）也属于扣款记录；挪开始日留下的更早记录不算 */
export function historyStart(s: Subscription): string {
  return phaseSubs(s)
    .flatMap((p) => (p.payments ?? []).filter((x) => !x.kind && paysFirstPeriod(p, x.date)))
    .reduce((a, p) => (p.date < a ? p.date : a), s.start);
}

/** 两个日期中较晚的一天；开始日前提前付的首期不能让退订日早于开始日 */
export const latestDay = (a: string | undefined, b: string): string => (a && a > b ? a : b);

export function lastCharge(s: Subscription, today: string): string | undefined {
  // 分开记时没缴的账单（待缴、逾期）不是扣款：最后一次扣款是最近一期缴过（含推算期视为已缴）的账单
  const all = chargesBetween(s, historyStart(s), today, today).filter((c) => !c.kind && !c.unpaid);
  return all[all.length - 1]?.date;
}

/** 停止前原账期。按原始锚点推算，保留月末夹紧、nextDue、实付与赠送期。 */
export function billingPeriod(s: Subscription, at: string): { from: string; paidThrough: string; paid: number; days: number } {
  if (s.phases?.length) return billingPeriod(currentPhase(s, at), at);
  // 分开记：账期只看账单周期，缴了没有、哪天缴的不影响「本期」
  if (isSeparate(s)) return periodAsRecorded({ ...s, payments: undefined, nextDue: undefined, settlement: undefined }, at);
  return periodAsRecorded(settleLegacyEarly(s), at);
}

function periodAsRecorded(s: Subscription, at: string, skipPauseCheck = false): { from: string; paidThrough: string; paid: number; days: number } {
  // 修正服务开始日后，之前的实付/计费锚点仍决定已付账期。
  const paidFrom = [s.start, s.billingStart, s.nextDue, ...(s.payments ?? []).filter((p) => !p.kind).map((p) => p.date)]
    .filter((d): d is string => !!d)
    .sort()[0];
  const availPausedFrom = (() => {
    const avail = s.bundleAvail;
    if (!avail || availCoversDay(avail, at)) return undefined;
    const hit = avail.pauses.find((p) => p.from <= at && (!p.to || at < p.to));
    if (hit) return hit.from;
    const prevEnd = avail.spans
      .filter((sp) => sp.to && sp.to < at)
      .map((sp) => sp.to!)
      .sort()
      .at(-1);
    return prevEnd ? addDays(prevEnd, 1) : undefined;
  })();
  const pausedFrom = skipPauseCheck
    ? undefined
    : [s.pauses?.find((p) => p.from <= at && at < p.to)?.from, pausedFromOf(s), availPausedFrom].filter((d): d is string => !!d && d <= at).sort()[0];
  if (pausedFrom && at >= pausedFrom) {
    // 暂停后没有新账期：已付期算到暂停前那期（或暂停后记下的最后一笔实付），停在这之后就没有未用天数
    const paid = (s.payments ?? [])
      .filter((p) => !p.kind && p.date >= pausedFrom && p.date <= at)
      .map((p) => p.date)
      .sort()
      .at(-1);
    const before = s.pauses?.filter((p) => p.to <= pausedFrom);
    const prevDay = addDays(pausedFrom, -1);
    if (!paid && prevDay < paidFrom) return { from: s.start, paidThrough: at, paid: 0, days: 1 };
    const period = periodAsRecorded({ ...s, pausedAt: undefined, pauses: before, stop: s.stop && { ...s.stop, pausedAt: undefined } }, paid ?? prevDay, !!paid);
    return period.paidThrough < at ? { ...period, paidThrough: at } : period;
  }
  const open = {
    ...s,
    stop: undefined,
    end: undefined,
    // 还没开始的暂停不影响 at 所在的账期
    pauses: s.pauses?.filter((p) => p.from <= at),
    status: s.status === 'trial' || ((s.stop || s.status === 'paused') && s.trialEnd) ? ('trial' as const) : ('active' as const),
  };
  if (isPostpaid(s)) {
    // 后付费没有预付：已付 0、不可退款、不浪费，用到哪天算到哪天；from 为 at 所在服务期的起点
    const span = Math.ceil(cycleDays(s.cycle) * 2) + maxChargeLead(s) + 32;
    const next = chargesBetween({ ...open, bundleAvail: undefined }, addDays(at, 1), addDays(at, span), at).find((c) => !c.kind);
    const period = next ? chargeServicePeriod(s, next.date, next.serviceDate) : undefined;
    const from = period && period.from <= at ? period.from : s.start <= at ? s.start : at;
    return { from, paidThrough: at, paid: 0, days: Math.max(1, diffDays(from, period?.until ?? addDays(at, 1))) };
  }
  // 账期按完整计费规则推算：导入边界（estimateFrom）只决定统计里算不算边界前的推算扣款，
  // 不能让当前账期的那一笔消失，否则已付金额为 0、退款上限和浪费天数全错
  const paidOpen = { ...open, start: paidFrom, estimateFrom: undefined };
  const past = chargesAsRecorded(paidOpen, paidFrom, at, at).filter((c) => !c.kind);
  const last = past.at(-1);
  // 恢复后还在被暂停跳过的那一期里：账期按原节奏算，但这期没付过钱
  const freeBundle = isFreeBundlePhase(s);
  const noAvail = { ...paidOpen, pauses: undefined, bundleAvail: undefined };
  let naturalOpen = noAvail;
  if (!freeBundle && s.nextDue && (open.pauses?.length || s.bundleAvail)) {
    // savePayment 在父订阅或自身暂停时会把 nextDue 跳到暂停后的下一期（如 04-01，提前扣款时为 03-27）；
    // 若最后实付至 s.nextDue 之间缺省生成的自然扣款日全被暂停/不可用跳过，则账期与被跳期识别必须按未跳期节奏算。
    const lastPaidObj = (s.payments ?? [])
      .filter((p) => !p.kind && p.date < s.nextDue!)
      .sort((a, b) => a.date.localeCompare(b.date))
      .at(-1);
    const unskippedUntil = lastPaidObj ? chargeServicePeriod(noAvail, lastPaidObj.date, lastPaidObj.serviceDate).until : undefined;
    const unskippedNext = unskippedUntil ? chargeOfService(noAvail, unskippedUntil) : undefined;
    const unskipped = { ...noAvail, nextDue: unskippedNext && unskippedNext < s.nextDue ? unskippedNext : undefined };
    const afterDay = lastPaidObj ? addDays(lastPaidObj.date, 1) : paidFrom;
    const skippedOn = (c: Charge) =>
      (s.bundleAvail ? !availCoversDay(s.bundleAvail, c.serviceDate ?? c.date) : false) ||
      (s.pauses ?? []).some((p) => p.from <= c.date && c.date < p.to) ||
      (!!pausedFromOf(s) && c.date >= pausedFromOf(s)!);
    const missing = afterDay < s.nextDue ? chargesAsRecorded(unskipped, afterDay, addDays(s.nextDue, -1), at).filter((c) => !c.kind) : [];
    if (missing.length && missing.every(skippedOn)) naturalOpen = unskipped;
  }
  const natural =
    !freeBundle && (open.pauses?.length || s.bundleAvail)
      ? chargesAsRecorded(naturalOpen, paidFrom, at, at)
          .filter((c) => !c.kind && (!c.serviceDate || c.serviceDate <= at || c.date === last?.date))
          .at(-1)
      : last;
  const skipped = !!natural && (!last || natural.date > last.date);
  const current = skipped ? natural : last;
  // 这期没有扣款，账期从恢复日算，不显示一个不存在的扣款日
  const resumedAt = skipped
    ? [...(open.pauses ?? []).map((p) => p.to), ...(s.bundleAvail?.pauses ?? []).map((p) => p.to), ...(s.bundleAvail?.spans ?? []).map((sp) => sp.from)]
        .filter((d): d is string => !!d && d <= at && (!natural || d > natural.date))
        .sort()
        .at(-1)
    : undefined;
  const sinceResume = (day: string) => (resumedAt && resumedAt > day ? resumedAt : day);
  // 提前续费：现金日早于服务日，服务开始后账期从服务日算
  const from = sinceResume(current?.serviceDate && current.serviceDate <= at ? current.serviceDate : (current?.date ?? s.start));
  // 下一账期开始日：实付的提前续费按它结清的那一期算；被暂停跳过的账单不能延长当前已付期的覆盖长度
  const nextPaid = (day?: string) => s.payments?.find((p) => p.date === day && p.serviceDate)?.serviceDate ?? day;
  let horizon = addDays(at, Math.ceil(cycleDays(s.cycle) === Infinity ? 366 : cycleDays(s.cycle) * 2) + 32);
  if (naturalOpen.nextDue && validDay(naturalOpen.nextDue) && naturalOpen.nextDue > horizon) horizon = naturalOpen.nextDue;
  const next =
    s.cycle.unit === 'lifetime'
      ? addDays(at, 1)
      : isManual(s)
        ? (manualDueOf(s) ?? nthCharge(from, s.cycle, 1))
        : freeBundle
          ? nthCharge(from, s.cycle, 1)
          : (nextPaid(chargesAsRecorded(naturalOpen, addDays(at, 1), horizon, at).find((c) => !c.kind)?.date) ?? nthCharge(from, s.cycle, 1));
  if (!isManual(s) && ((s.chargeLeadDays ?? 0) > 0 || s.renewalHistory?.length)) {
    const service = current ? chargeServicePeriod(s, current.date, current.serviceDate) : { from: s.start, until: next };
    const serviceFrom = sinceResume(service.from);
    return {
      from: serviceFrom,
      paidThrough: addDays(service.until, -1),
      paid:
        last && !skipped
          ? chargesAsRecorded(paidOpen, last.date, at, at)
              .filter((c) => c.amount > 0 && c.kind !== 'failed')
              .reduce((sum, c) => sum + c.amount, 0)
          : 0,
      days: Math.max(1, diffDays(serviceFrom, service.until)),
    };
  }
  const paidThrough = addDays(next, -1);
  const paid =
    last && !skipped
      ? chargesAsRecorded(paidOpen, last.date, at, at)
          .filter((c) => c.amount > 0 && c.kind !== 'failed')
          .reduce((a, c) => a + c.amount, 0)
      : 0;
  return { from, paidThrough, paid, days: Math.max(1, diffDays(from, next)) };
}

/**
 * 提前续费已付、续上的那期还没开始时，today 所在的服务期（上一期，until 为续上那期的第一天）。
 * billingPeriod() 在这段时间已经指向续上的那期（停用、退款按它算已付到哪天），「本期」显示用这里。
 */
export function periodBeforeRenewal(s: Subscription, today: string): { from: string; until: string } | undefined {
  const cur = currentPhase(s, today);
  if (cur.cycle.unit === 'lifetime' || isPostpaid(cur) || isSeparate(cur)) return undefined;
  const paid = settleLegacyEarly(cur).payments?.filter((p) => !p.kind && p.date <= today && !!p.serviceDate) ?? [];
  const early = paid.filter((p) => today < p.serviceDate!).sort((a, b) => a.serviceDate!.localeCompare(b.serviceDate!))[0];
  if (!early?.serviceDate) return undefined;
  // 付这笔之前的那天还在上一期里，起点与提前续费前显示的一致（月末日号、开始日偏移都不变）；
  // 那天若在另一笔提前续费的空档里，起点是那笔已开始的服务日
  const before = addDays(early.date, -1);
  const prior = before < cur.start ? cur.start : billingPeriod(cur, before).from;
  const started = paid
    .map((p) => p.serviceDate!)
    .filter((d) => d <= today)
    .sort()
    .at(-1);
  const from = [cur.start, prior, started ?? ''].sort().at(-1)!;
  return { from: from > today ? today : from, until: early.serviceDate };
}

/** 在 at 停止时校验用的账期：先付费按今天已付到哪天；后付费随时可停，账期截到 at */
export function stopBillingPeriod(s: Subscription, at: string, today: string) {
  const day = isPostpaid(s) || at < today || pausedFromOf(s) ? at : today;
  // 停在最后一笔续费当天或之前：停用后这笔不算提前续费，这里要同样算
  return s.payments?.some((p) => !p.kind && p.date >= at) ? periodAsRecorded(s, day) : billingPeriod(s, day);
}

/** 退款的已付基数：恢复后被跳过的那一期已付为 0，退的是暂停前最后一笔 */
function refundablePaid(s: Subscription, paid: number, at: string): number {
  const paidOn = !paid && s.pauses?.length ? lastCharge(s, at) : undefined;
  if (!paidOn) return paid;
  return chargesBetween(s, paidOn, at, at)
    .filter((c) => c.amount > 0 && c.kind !== 'failed')
    .reduce((a, c) => a + c.amount, 0);
}

export function stopSummary(s: Subscription, asOf = '9999-12-31') {
  if (!s.stop) return undefined;
  const period = billingPeriod(s, s.stop.date);
  const unusedDays = Math.min(period.days, Math.max(0, diffDays(s.stop.date, s.stop.paidThrough)));
  const prorated = (period.paid * unusedDays) / period.days;
  const refunded = (s.payments ?? []).filter((p) => p.kind === 'refund' && p.date >= s.stop!.date && p.date <= asOf).reduce((a, p) => a - p.amount, 0);
  // 商家通常按天退剩余部分：退回金额达到按天折算额即视为全额退款
  const paid = refundablePaid(s, period.paid, s.stop.date);
  const refundStatus: 'none' | 'full' | 'partial' =
    refunded < 0.005 ? 'none' : refunded + 0.005 >= (period.paid ? Math.min(prorated, paid) : paid) ? 'full' : 'partial';
  const unusedValue = refundStatus === 'full' ? 0 : Math.max(0, prorated - refunded);
  return {
    ...s.stop,
    refunded,
    refundStatus,
    unusedDays,
    unusedValue,
    /** 真正浪费的天数：没退回的钱按日价折算，部分退款时短于 unusedDays */
    wastedDays: prorated > 0 ? Math.round((unusedDays * unusedValue) / prorated) : 0,
    suggestedRefund: Math.round(prorated * 100) / 100,
    paid,
  };
}

export function validDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(parseDay(day)) && fmtDay(parseDay(day)) === day;
}

export function stopError(s: Subscription): string | undefined {
  const stop = s.stop;
  // 被停用但日期不详：没有 stop 也没有 end；有结束日却没有 stop 信息仍不合格
  if (!stop) return s.status === 'terminated' && s.end ? t('mcp.error.needStop') : undefined;
  if (!['cancel', 'terminate'].includes(stop.kind) || !validDay(stop.date) || !validDay(stop.paidThrough)) return t('mcp.error.notDate', { what: 'stop' });
  if (stop.date < s.start) return t('mcp.error.stopBeforeStart');
  if (stop.date > stop.paidThrough) return t('mcp.error.stopAfterPaidThrough');
  if (stop.paidThrough !== billingPeriod(s, stop.date).paidThrough) return t('mcp.error.invalidPaidThrough');
  if (s.end !== stop.date || (stop.kind === 'cancel' && stop.reason)) return t('mcp.error.invalidStop');
  return undefined;
}

/** 所有写入入口共用：逐账期限制退款总额，settled 只影响卡上实退，不改变原币上限。 */
export function paymentError(s: Subscription): string | undefined {
  for (const p of s.payments ?? []) {
    if (!validDay(p.date)) return t('mcp.error.notDate', { what: 'payment.date' });
    if (p.serviceDate != null && !validDay(p.serviceDate)) return t('mcp.error.notDate', { what: 'payment.serviceDate' });
    if (!Number.isFinite(p.amount) || (p.settled && (!Number.isFinite(p.settled.amount) || !p.settled.currency))) return t('core.subError.price');
    if (p.periods != null && (p.kind || !isSeparate(s) || !Array.isArray(p.periods) || !p.periods.every((d) => typeof d === 'string' && validDay(d))))
      return t('mcp.error.invalidInput', { field: 'periods' });
    const funding = fundingError(p);
    if (funding) return funding;
    if (p.kind !== 'refund') continue;
    if (p.currency && p.currency !== s.currency) return t('mcp.error.refundCurrency');
    if (p.amount > 0 || (p.settled && p.settled.amount > 0)) return t('mcp.error.invalidRefund');
    if (isPostpaid(s)) {
      // 后付费：退款以退款日前最近一张账单为上限
      const bill = chargesBetween(s, s.start, p.date, p.date)
        .filter((c) => !c.kind && c.amount > 0)
        .at(-1);
      const refunded = -(s.payments ?? [])
        .filter((r) => r.kind === 'refund' && !!bill && r.date >= bill.date && r.date <= p.date)
        .reduce((a, r) => a + r.amount, 0);
      if (!bill || refunded > bill.amount + 0.005) return t('mcp.error.refundExceedsPaid');
      continue;
    }
    const stopPeriod = s.stop && p.date >= s.stop.date;
    const period = billingPeriod(s, stopPeriod ? s.stop!.date : s.end && p.date > s.end ? s.end : p.date);
    const paidOn = lastCharge(s, stopPeriod ? s.stop!.date : p.date);
    const refundFrom = paidOn && paidOn < period.from ? paidOn : period.from;
    const refunded = -(s.payments ?? [])
      .filter((r) => r.kind === 'refund' && r.date >= refundFrom && (stopPeriod || r.date <= period.paidThrough))
      .reduce((a, r) => a + r.amount, 0);
    if (refunded > refundablePaid(s, period.paid, p.date) + 0.005) return t('mcp.error.refundExceedsPaid');
  }
  return undefined;
}

// ---------- 金额 ----------

export const FALLBACK_FX: FxTable = {
  base: 'USD',
  fetchedAt: '2026-10-19',
  rates: {
    USD: 1,
    CNY: 7.12,
    HKD: 7.78,
    TWD: 32.1,
    JPY: 151.5,
    EUR: 0.92,
    GBP: 0.77,
    TRY: 41.9,
    NGN: 1530,
    PHP: 58.4,
    INR: 88.6,
    KRW: 1390,
    SGD: 1.3,
    MYR: 4.25,
    THB: 34.2,
    VND: 26300,
    IDR: 16400,
    AUD: 1.52,
    CAD: 1.39,
    BRL: 5.4,
    ARS: 1400,
    EGP: 48.5,
    PKR: 281,
    RUB: 81,
    UAH: 41.5,
    KZT: 535,
    CHF: 0.8,
  },
};

export function convert(amount: number, from: string, to: string, fx: FxTable): number {
  if (from === to) return amount;
  const a = fx.rates[from] ?? FALLBACK_FX.rates[from];
  const b = fx.rates[to] ?? FALLBACK_FX.rates[to];
  if (!a || !b) return NaN;
  return (amount / a) * b;
}

/** 成员的加入日：缺省为开始合租那天，再缺省为订阅开始日 */
export function memberSince(s: Subscription, m: Pick<ShareMember, 'joined'>): string {
  return m.joined ?? s.share?.since ?? s.start;
}

/** 订阅自身的最后收款日（不含父订阅暂停/结束截断，供 memberPeriods/memberCollection 保留预收期次归属） */
function ownShareLastDay(s: Pick<Subscription, 'end' | 'status' | 'pausedAt' | 'stop'>): string | undefined {
  const pausedFrom = pausedFromOf(s);
  const paused = pausedFrom ? addDays(pausedFrom, -1) : undefined;
  return [s.end, paused].filter((d): d is string => !!d).sort()[0];
}

/** 合租向成员收钱的最后一天：订阅结束日；暂停中的订阅到暂停前一天（与 memberDues 同一口径，暂停期间不生成新的应收期） */
export function shareLastDay(s: Pick<Subscription, 'end' | 'status' | 'pausedAt' | 'stop' | 'bundleAvail' | 'phases'>): string | undefined {
  const own = ownShareLastDay(s);
  let parentCut: string | undefined;
  if (!s.phases?.length && s.bundleAvail) {
    const openPause = s.bundleAvail.pauses.find((p) => !p.to);
    const parentPaused = openPause && openPause.from !== '0000-01-01' ? addDays(openPause.from, -1) : undefined;
    const parentEnded =
      s.bundleAvail.ended?.kind === 'stop' ? addDays(s.bundleAvail.ended.date, -1) : s.bundleAvail.ended?.kind === 'end' ? s.bundleAvail.ended.date : undefined;
    parentCut = [parentPaused, parentEnded].filter((d): d is string => !!d).sort()[0];
  }
  return [own, parentCut].filter((d): d is string => !!d).sort()[0];
}

/** 加入日当天生效，退出日当天已离开。 */
export function memberAboard(m: { joined?: string; left?: string }, day: string): boolean {
  return (!m.joined || m.joined <= day) && (!m.left || m.left > day);
}

/** 我实际承担的比例（合租发起人扣除他人份额；加入的成员 price 本就是自己那份） */
export function myShareFactor(s: Subscription, day: string): number {
  // 代付：全额由对方承担
  if (s.proxy) return 0;
  const sh = s.share;
  if (!sh || sh.role !== 'owner' || s.price <= 0) return 1;
  const others = sh.members.reduce((t, m) => t + (m.exempt || !memberAboard(m, day) ? 0 : (memberFeePoint(m, day)?.share ?? m.share) || 0), 0);
  return Math.max(0, (s.price - others) / s.price);
}

/**
 * 每月折算（原币，全额）。多阶段订阅按 day 当天的阶段算，币种为 currentPhase 的币种；
 * 换区后新旧两段并行时两边都在真实付钱，按两段之和计（另一段按 fx 折成当前段的币种，缺省用内置汇率）
 */
export function monthlyGross(s: Subscription, day?: string, fx: FxTable = FALLBACK_FX): number {
  if (s.phases?.length) {
    if (!day) return monthlyGross(phaseSubs(s).pop()!);
    const cur = currentPhase(s, day);
    const others = activePhases(s, day).filter((v) => v.start !== cur.start);
    // 并行段折算不了（缺汇率）时整体为 NaN，不把那一段当成 0
    return others.reduce((a, v) => a + convert(monthlyGross(v, day), v.currency, cur.currency, fx), monthlyGross(cur, day));
  }
  if (s.cycle.unit === 'lifetime') return 0;
  // 手动续订过期未续时不再计入当前月度固定成本（MRR），续费后恢复
  if (day && isManual(s)) {
    const due = manualDueOf(s);
    if (due && day >= due) return 0;
  }
  const p = day ? priceAt(s, day) : s.price;
  // 有赠送时长：这一期的钱摊到「周期 + 赠送」上，赠送结束后恢复正常
  const b = s.bonus;
  const days = cycleDays(s.cycle) + (b && (!day || day < b.until) ? Math.max(0, diffDays(b.from, b.until)) : 0);
  return (p * DAYS_PER_MONTH) / days;
}

/** monthlyGross's plan-price basis, retaining each concurrent phase's native currency. */
export function monthlyPriceTotal(state: AppState, s: Subscription, day: string, to = state.settings.baseCurrency): FxTotal {
  s = bundleView(s, state.subscriptions);
  if (!s.phases?.length) return convertedTotal(state, monthlyGross(s, day), s.currency, undefined, to);
  const cur = currentPhase(s, day);
  return sumTotals([cur, ...activePhases(s, day).filter((v) => v.start !== cur.start)].map((v) => monthlyPriceTotal(state, v, day, to)));
}

/** 计入每月成本的阶段：day 当天在跑的各段（并行时都算），都不在跑时取最近的一段 */
function billedPhases(s: Subscription, day: string): Subscription[] {
  const vs = activePhases(s, day);
  return vs.length ? vs : [currentPhase(s, day)];
}

/**
 * 每月折算到本位币、我承担的部分；多阶段订阅按 day 所在阶段的价格和币种算，并行的几段相加。
 * 给了 methodId 时只算用这个支付方式付的那几段（钱包按卡统计）
 */
export function monthlyMine(state: AppState, s: Subscription, day: string, methodId?: string): number {
  return billedMonthly(state, bundleView(s, state.subscriptions), day, methodId).mine;
}

/** 计费中各段的每月全额与我承担的部分（本位币）；折算不了时返回 NaN。monthlyMine 与 totals 共用 */
function billedMonthly(state: AppState, s: Subscription, day: string, methodId?: string): { gross: number; mine: number } {
  let gross = 0;
  let mine = 0;
  for (const v of billedPhases(s, day)) {
    const route = paymentRouteAt(v, day);
    if ((methodId !== undefined && route.methodId !== methodId) || !['active', 'ending'].includes(effectiveStatus(v, day))) continue;
    const m = convert(monthlyGross(v, day), v.currency, state.settings.baseCurrency, state.fx);
    gross += m;
    mine += m * myShareFactor(v, day);
  }
  return { gross, mine };
}

/** Monthly totals keep the billing/status and built-in current-FX fallback rules. */
export function monthlyTotal(state: AppState, s: Subscription, day: string, methodId?: string, gross = false, to = state.settings.baseCurrency): FxTotal {
  s = bundleView(s, state.subscriptions);
  return sumTotals(
    billedPhases(s, day)
      .filter((v) => (methodId === undefined || paymentRouteAt(v, day).methodId === methodId) && ['active', 'ending'].includes(effectiveStatus(v, day)))
      .map((v) => {
        const original = monthlyGross(v, day) * (gross ? 1 : myShareFactor(v, day));
        return amountTotal(original, v.currency, convert(original, v.currency, to, state.fx));
      }),
  );
}

/** 按指定视角（'funding' 最终出钱池 / 'channel' 扣款入口 / 'any' 链路上任一节点）统计单个订阅在某张卡上的月度成本 */
export function monthlyTotalByBasis(
  state: AppState,
  s: Subscription,
  day: string,
  methodId: string,
  basis: 'funding' | 'channel' | 'any',
  gross = false,
  to = state.settings.baseCurrency,
): FxTotal {
  s = bundleView(s, state.subscriptions);
  return sumTotals(
    billedPhases(s, day)
      .filter((v) => {
        if (!['active', 'ending'].includes(effectiveStatus(v, day))) return false;
        const route = paymentRouteAt(v, day);
        if (basis === 'any') return routeHops(route).includes(methodId);
        const owner = basis === 'funding' ? (route.fundingMethodId ?? route.methodId) : route.methodId;
        return owner === methodId;
      })
      .map((v) => {
        const original = monthlyGross(v, day) * (gross ? 1 : myShareFactor(v, day));
        return amountTotal(original, v.currency, convert(original, v.currency, to, state.fx));
      }),
  );
}
export interface Totals {
  partial: { mrr: FxTotal; gross: FxTotal; recover: FxTotal };
  mrr: number; // 我承担的部分，正数，展示时加负号
  grossMrr: number;
  recoverMrr: number; // 合租每月回血
  activeCount: number;
  incomplete: boolean;
}

export function totals(state: AppState, today: string): Totals {
  state = resolveState(state);
  let mrr = 0;
  let gross = 0;
  let count = 0;
  for (const s of state.subscriptions) {
    // 代付是替别人付的钱，不算我的订阅，也不计入数量与总额
    if (s.proxy) continue;
    const st = effectiveStatus(s, today);
    if (st !== 'active' && st !== 'ending' && st !== 'trial') continue;
    // 数量只算正在计费的；试用期不计入数量与金额（和列表的「订阅中」一致）
    if (st !== 'trial') count++;
    // 试用期不计入数量与金额
    if (st === 'trial') continue;
    // 换区后新旧两段并行时两边都在付钱，都计入
    const m = billedMonthly(state, s, today);
    gross += m.gross;
    mrr += m.mine;
  }
  const eligible = state.subscriptions.filter((s) => !s.proxy && ['active', 'ending'].includes(effectiveStatus(s, today)));
  const mine = sumTotals(eligible.map((s) => monthlyTotal(state, s, today)));
  const full = sumTotals(eligible.map((s) => monthlyTotal(state, s, today, undefined, true)));
  return {
    partial: { mrr: mine, gross: full, recover: sumTotals([full, scaleTotal(mine, -1)]) },
    mrr,
    grossMrr: gross,
    recoverMrr: gross - mrr,
    activeCount: count,
    incomplete: !Number.isFinite(mrr) || !Number.isFinite(gross),
  };
}

// ---------- 余额续航 ----------

export interface RunwayForecastItem extends Charge {
  balanceAfter: number;
  amountInMethod: number;
  partial: FxTotal;
  balancePartial: FxTotal;
  /** 本笔由上游通道（App Store / Apple Pay / 微信等）透传或溢流过来时的直接上游通道 id */
  fromChannelId?: string;
  /** 本笔上游经过的完整透传/溢流通道链路（按扣款顺序，用于多跳提示） */
  viaChain?: string[];
  /** 差额补足时上游通道余额已抵扣的金额（通道币种） */
  channelCovered?: { amount: number; currency: string };
  /** 通道余额不足时溢流到下一跳资金池的金额（通道币种） */
  spilledTo?: { methodId: string; amount: number };
}

export interface Runway {
  partial: { current: FxTotal; monthlyDrain: FxTotal; topUp12m: FxTotal };
  method: PaymentMethod;
  /** 今天的估算余额（asOf 之后的扣款已扣除） */
  current: number;
  monthlyDrain: number;
  /** 余额首次不足以支付的那笔扣款；今天这笔不够时就是今天；current 始终扣到今天，充值和校准都以它为准 */
  shortfall?: Charge;
  /** 触发 shortfall 那笔扣款在账户币种里的实际需求额（差额溢流时为溢流部分而非整笔原价） */
  shortfallAmount?: number;
  /** 扣那一笔之前还剩多少 */
  beforeShortfall?: number;
  /** 有下一跳兜底源时首次余额耗尽/转扣的日期（不视为断供 shortfall） */
  depletesOn?: string;
  /** 触发首次转扣时的策略：'split' 表示余额扣至 0 且差额转下一跳；'whole' 表示余额未动、整笔跳过转下一跳 */
  depletesMode?: 'split' | 'whole';
  /** 触发余额耗尽/转扣的那笔扣款 */
  depletesCharge?: Charge;
  /** 余额耗尽/转扣后流向的目标资金池 id */
  depletesToMethodId?: string;
  /** 校准之后到今天已经扣掉的金额（账户币种） */
  spentSince: number;
  /** 今天到期的扣款：校准日设为今天时，它们算已包含在余额里 */
  dueToday: Array<Charge & { amountInMethod: number }>;
  /** 余额还能完整支付的期数 */
  coveredCharges: number;
  runsOutOn?: string;
  /** 撑满未来 12 个月还需充值多少（账户币种） */
  topUp12m: number;
  /** 有扣款或月消耗缺汇率：从那一笔起余额、充值额为 NaN，不跳过 */
  incomplete: boolean;
  /** 有下游兜底源且余额不足时，因整笔跳过或差额补足而溢出到下一跳的扣款明细（date >= today） */
  spilled?: Array<{ subId: string; date: string; toMethodId: string }>;
  /** 校准日为今天（balanceAsOf >= today）时，归属本账户且当日到期的订阅 id（口径上算已含在今日余额里） */
  settledToday?: string[];
  /** 完整推演，供充值计划使用；明细单独截断 */
  forecast: RunwayForecastItem[];
  upcoming: RunwayForecastItem[];
  /** 设了余额到期日、到期时还有余额：那天作废多少（账户币种）；早于今天的表示已经作废 */
  expiring?: { date: string; amount: number };
}

/**
 * 在表单里改余额：填的是今天的数，校准日跟着到今天，否则旧校准日之后的扣款会再扣一遍。
 * 手动选过日期的按选的算；改回原来的数等于没改；清空余额时校准日一起清。
 */
export function editedBalance(m: Pick<PaymentMethod, 'balance' | 'balanceAsOf'>, balance: number | undefined, today: string, picked?: string) {
  if (balance == null) return { balance: undefined, balanceAsOf: undefined };
  const balanceAsOf = picked ?? (balance === m.balance ? m.balanceAsOf : undefined) ?? today;
  return { balance, balanceAsOf };
}

/** 仍有效的余额到期日：早于校准日（未来校准日按今天算）的视为已失效，返回 undefined */
export function liveExpiry(m: Pick<PaymentMethod, 'balance' | 'balanceAsOf' | 'balanceExpires'>, today: string): string | undefined {
  if (m.balance == null || !m.balanceExpires) return undefined;
  const asOf = m.balanceAsOf && m.balanceAsOf < today ? m.balanceAsOf : today;
  return m.balanceExpires >= asOf ? m.balanceExpires : undefined;
}

interface RunwayEvent {
  c: Charge;
  share: number;
  /** 本节点之后剩余的有序兜底/路由链（含显式多跳与尾随 defaultFundingId）；非空即有兜底，不触发本节点断供 */
  remainingChain?: string[];
  /** 直接把本笔传过来的上游通道/子池 id */
  fromChannelId?: string;
  /** 经过的完整上游链路 */
  viaChain?: string[];
  channelCovered?: { amount: number; currency: string };
  /** 上游通道因缺汇率导致余量与溢流比例未知时向下游传播的不确定标记，防止底卡假健康 */
  uncertain?: boolean;
}

/**
 * 全账本多跳瀑布流余额续航引擎（支持 1–3 跳显式路由 + 子池串行 defaultFundingId 顺延）：
 * 1. 信用额度池（花呗、分付、信用卡）不参与储值余额续航推演；
 * 2. 任意长度链路上的无余额透传节点（如 国区 App Store → 微信支付 → 零钱通）自动透明穿透到首个带余额节点，绝不丢事件；
 * 3. 带余额节点若仍有下游兜底链，按 balanceShortfallMode（split 差额补足 / whole 整笔跳过转下一跳）逐跳按 Kahn DAG 拓扑序推演，
 *    区分 depletesMode ('split' | 'whole')，不误报断供、不重复扣减；
 * 4. 每张卡严格只扣除 date > 各自 balanceAsOf 的扣款，避免不同校准日导致的历史双算。
 */
export function runwaysFor(state: AppState, today: string, horizonMonths = 36): Map<string, Runway> {
  state = resolveState(state);
  const result = new Map<string, Runway>();
  const balanced = state.methods.filter((m) => m.balance != null && m.poolRole !== 'credit');
  if (!balanced.length) return result;

  const methodById = new Map(state.methods.map((m) => [m.id, m]));
  const asOfOf = (m: PaymentMethod) => (m.balanceAsOf && m.balanceAsOf < today ? m.balanceAsOf : today);
  const minAsOf = balanced.reduce((min, m) => {
    const a = asOfOf(m);
    return a < min ? a : min;
  }, today);
  const horizon = addMonths(today, Math.max(12, horizonMonths));
  const yearOut = addMonths(today, 12);
  const phases = state.subscriptions.flatMap(phaseSubs);
  const proxyCharges = new Map(
    state.subscriptions.filter((s) => s.proxy?.charged?.length).map((s) => [s.id, new Map(s.proxy!.charged!.map((c) => [c.charge, c]))]),
  );

  // 收集每张余额卡的初始事件及账户间的溢流依赖图（支持任意深度 DAG 拓扑排序模拟）
  const eventsByMethod = new Map<string, RunwayEvent[]>();
  const pushEvent = (id: string, ev: RunwayEvent) => {
    const list = eventsByMethod.get(id);
    if (list) list.push(ev);
    else eventsByMethod.set(id, [ev]);
  };
  const settledTodayByMethod = new Map<string, Set<string>>();
  const markSettledToday = (id: string, subId: string) => {
    let set = settledTodayByMethod.get(id);
    if (!set) {
      set = new Set();
      settledTodayByMethod.set(id, set);
    }
    set.add(subId);
  };
  const balancedIds = new Set(balanced.map((m) => m.id));
  const depOut = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>(balanced.map((m) => [m.id, 0]));
  const subOrder = new Map(state.subscriptions.map((s, i) => [s.id, i]));
  const addEdge = (fromId: string, toId: string) => {
    if (fromId === toId || !balancedIds.has(fromId) || !balancedIds.has(toId)) return;
    let set = depOut.get(fromId);
    if (!set) {
      set = new Set();
      depOut.set(fromId, set);
    }
    if (!set.has(toId)) {
      set.add(toId);
      inDegree.set(toId, (inDegree.get(toId) ?? 0) + 1);
    }
  };

  /** 把显式路由链与尾节点的 defaultFundingId 顺延链拼接成无环完整扣款链 */
  const buildFullChain = (explicitHops: readonly string[], followDefault = true): string[] => {
    const chain: string[] = [];
    const seen = new Set<string>();
    for (const id of explicitHops) {
      if (!id || seen.has(id) || !methodById.has(id)) continue;
      seen.add(id);
      chain.push(id);
    }
    if (!chain.length || !followDefault) return chain;
    let cur = methodById.get(chain[chain.length - 1])?.defaultFundingId;
    while (cur && !seen.has(cur) && methodById.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = methodById.get(cur)?.defaultFundingId;
    }
    return chain;
  };
  // 顶层通道上 fundingMethodId=undefined 严格表示「仅用本账户余额」，不得静默滑到 defaultFundingId；
  // 仅当订阅显式配置了下游（>=2 跳）或落在内部子资金池（如零钱→零钱通）时才顺延尾节点的 defaultFundingId。
  const chargeChain = (explicitHops: readonly string[]): string[] => {
    if (!explicitHops.length) return [];
    return buildFullChain(explicitHops, explicitHops.length > 1 || isSubPocket(methodById.get(explicitHops[0])));
  };

  // 把各余额账户的 defaultFundingId 兜底边纳入 DAG，保证子池串行（零钱 → 零钱通 → 银行卡）按拓扑序推演
  for (const m of balanced) {
    const chain = buildFullChain([m.id], true);
    const balSeq = chain.filter((id) => balancedIds.has(id));
    for (let i = 0; i < balSeq.length - 1; i++) addEdge(balSeq[i], balSeq[i + 1]);
  }

  const rangeStart = minAsOf < today ? addDays(minAsOf, 1) : today;
  for (const phase of phases) {
    for (const c of cashChargesBetween(phase, rangeStart, horizon, today)) {
      if (c.funding?.length) {
        for (const src of chargeSources(c)) {
          if (src.methodId && src.share > 0 && balancedIds.has(src.methodId)) {
            const targetM = methodById.get(src.methodId)!;
            if (c.date === today && asOfOf(targetM) >= today && c.kind !== 'failed' && c.amount > 0) {
              markSettledToday(src.methodId, c.sub.id);
            }
            const chain = buildFullChain([src.methodId], isSubPocket(targetM));
            const remaining = chain.slice(1);
            pushEvent(src.methodId, { c, share: src.share, ...(remaining.length ? { remainingChain: remaining } : {}) });
          }
        }
        continue;
      }
      const route = resolveChargeRoute(c.sub, c.date, c);
      const explicit = routeHops(route);
      if (!explicit.length) continue;
      const fullChain = chargeChain(explicit);
      const firstBalIdx = fullChain.findIndex((id) => balancedIds.has(id));
      if (firstBalIdx < 0) continue;
      const balSeq = fullChain.slice(firstBalIdx).filter((id) => balancedIds.has(id));
      for (let i = 0; i < balSeq.length - 1; i++) addEdge(balSeq[i], balSeq[i + 1]);
      const targetId = fullChain[firstBalIdx];
      if (c.date === today && asOfOf(methodById.get(targetId)!) >= today && c.kind !== 'failed' && c.amount > 0) {
        markSettledToday(targetId, c.sub.id);
      }
      const viaChain = fullChain.slice(0, firstBalIdx);
      const remainingChain = fullChain.slice(firstBalIdx + 1);
      pushEvent(targetId, {
        c,
        share: 1,
        ...(viaChain.length ? { fromChannelId: viaChain[0], viaChain } : {}),
        ...(remainingChain.length ? { remainingChain } : {}),
      });
    }
  }

  const simulate = (method: PaymentMethod, extraEvents: RunwayEvent[] = []): { runway: Runway; spills: Map<string, RunwayEvent[]> } => {
    const asOf = asOfOf(method);
    const events = [...(eventsByMethod.get(method.id) ?? []), ...extraEvents]
      .filter((ev) => ev.c.date > asOf)
      .sort(
        (a, b) =>
          a.c.date.localeCompare(b.c.date) ||
          (a.c.kind === 'refund' ? -1 : 0) - (b.c.kind === 'refund' ? -1 : 0) ||
          (subOrder.get(a.c.sub.id) ?? 0) - (subOrder.get(b.c.sub.id) ?? 0) ||
          a.c.sub.id.localeCompare(b.c.sub.id),
      );
    const spills = new Map<string, RunwayEvent[]>();
    const resolveDisplayFallback = (remaining: readonly string[] | undefined): string | undefined => {
      if (!remaining?.length) return undefined;
      return remaining.find((id) => balancedIds.has(id)) ?? remaining[remaining.length - 1];
    };
    const addSpill = (ev: RunwayEvent, spillShare: number, extra?: { channelCovered?: { amount: number; currency: string }; uncertain?: boolean }) => {
      const rem = ev.remainingChain;
      if (!rem?.length) return;
      const nextIdx = rem.findIndex((id) => balancedIds.has(id));
      if (nextIdx < 0) return;
      const targetId = rem[nextIdx];
      const skipped = rem.slice(0, nextIdx);
      const nextVia = [...(ev.viaChain ?? []), method.id, ...skipped];
      const nextRemaining = rem.slice(nextIdx + 1);
      const nextEv: RunwayEvent = {
        c: ev.c,
        share: spillShare,
        fromChannelId: method.id,
        viaChain: nextVia,
        ...(nextRemaining.length ? { remainingChain: nextRemaining } : {}),
        ...(extra?.channelCovered ? { channelCovered: extra.channelCovered } : {}),
        ...(extra?.uncertain ? { uncertain: true } : {}),
      };
      const list = spills.get(targetId);
      if (list) list.push(nextEv);
      else spills.set(targetId, [nextEv]);
    };

    let bal = method.balance!;
    const forecast: RunwayForecastItem[] = [];
    const spilled: NonNullable<Runway['spilled']> = [];
    let shortfall: Charge | undefined;
    let shortfallAmount: number | undefined;
    let beforeShortfall: number | undefined;
    let depletesOn: string | undefined;
    let depletesMode: 'split' | 'whole' | undefined;
    let depletesCharge: Charge | undefined;
    let depletesToMethodId: string | undefined;
    let spentSince = 0;
    const dueToday: Runway['dueToday'] = [];
    let covered = 0;
    let current = bal;
    let incomplete = false;
    let balancePartial = amountTotal(method.balance!, method.currency, method.balance!);
    let currentPartial = balancePartial;
    const expires = liveExpiry(method, today);
    let expiring: Runway['expiring'];
    let yearBal = bal;
    let yearPartial = balancePartial;
    const mode = method.balanceShortfallMode ?? 'split';

    const expire = () => {
      if (expiring || !expires) return;
      expiring = { date: expires, amount: Number.isFinite(bal) ? Math.max(0, bal) : NaN };
      if (bal > 0) {
        bal = 0;
        balancePartial = amountTotal(0, method.currency, 0);
      }
      if (expires < today) {
        current = bal;
        currentPartial = balancePartial;
      }
      if (expires <= yearOut) {
        yearBal = bal;
        yearPartial = balancePartial;
      }
    };

    for (const ev of events) {
      const { c, share, remainingChain, fromChannelId, viaChain, channelCovered, uncertain } = ev;
      const hasFallback = !!remainingChain?.length;
      const fallbackDisplayId = resolveDisplayFallback(remainingChain);
      if (expires && c.date > expires) expire();
      const entry = proxyCharges.get(c.sub.id)?.get(c.date);
      const settled = c.kind === 'failed' ? undefined : entry?.amount != null ? { amount: entry.amount, currency: entry.currency ?? c.currency } : c.settled;
      const amt = uncertain ? NaN : chargeBaseOrNaN(state, { ...c, settled }, method.currency) * share;
      const partial = uncertain ? amountTotal(c.amount * share, c.currency, NaN) : scaleTotal(chargeTotal(state, { ...c, settled }, method.currency), share);

      if (!Number.isFinite(amt)) {
        incomplete = true;
        balancePartial = sumTotals([balancePartial, scaleTotal(partial, -1)]);
        if (hasFallback) addSpill(ev, share, { uncertain: true });
        if (c.date <= today) {
          currentPartial = balancePartial;
          bal = NaN;
          current = NaN;
          yearBal = NaN;
          yearPartial = balancePartial;
          continue;
        }
        bal = NaN;
        forecast.push({
          ...c,
          balanceAfter: bal,
          amountInMethod: amt,
          partial,
          balancePartial,
          ...(fromChannelId ? { fromChannelId } : {}),
          ...(viaChain?.length ? { viaChain } : {}),
          ...(channelCovered ? { channelCovered } : {}),
        });
        if (c.date <= yearOut) {
          yearBal = bal;
          yearPartial = balancePartial;
        }
        continue;
      }

      // 若上游余额已因前面某笔缺汇率变为 NaN，对有兜底卡的正向扣款向下游传播不确定事件，绝不静默丢扣款让底卡假健康
      if (hasFallback && amt > 0 && c.kind !== 'failed' && !Number.isFinite(bal)) {
        addSpill(ev, share, { uncertain: true });
        if (c.date > today) {
          forecast.push({
            ...c,
            balanceAfter: NaN,
            amountInMethod: NaN,
            partial: amountTotal(c.amount * share, c.currency, NaN),
            balancePartial: { ...balancePartial, incomplete: true },
            ...(fromChannelId ? { fromChannelId } : {}),
            ...(viaChain?.length ? { viaChain } : {}),
            ...(channelCovered ? { channelCovered } : {}),
          });
        }
        continue;
      }

      // 有下游兜底源的正向扣款：按 split / whole 策略溢出，不把余额扣成负数、也不误报断供
      if (hasFallback && amt > 0 && c.kind !== 'failed' && Number.isFinite(bal) && bal - amt < -1e-9) {
        const hadBalance = bal > 1e-9;
        const coveredAmt = mode === 'split' && hadBalance ? bal : 0;
        const spillAmt = amt - coveredAmt;
        const spillRatio = amt > 0 ? spillAmt / amt : 1;
        // 仅当账户原本有正余额并因该笔耗尽/跳过转扣时记录 depletesOn，并注明 depletesMode ('split' | 'whole')
        if (hadBalance && c.date >= today && !depletesOn) {
          depletesOn = c.date;
          depletesMode = mode;
          depletesCharge = c;
          depletesToMethodId = fallbackDisplayId;
        }
        if (c.date >= today && fallbackDisplayId) {
          spilled.push({ subId: c.sub.id, date: c.date, toMethodId: fallbackDisplayId });
        }
        addSpill(ev, share * spillRatio, coveredAmt > 1e-9 ? { channelCovered: { amount: coveredAmt, currency: method.currency } } : undefined);
        if (coveredAmt > 1e-9) {
          const coveredRatio = coveredAmt / amt;
          const coveredPartial = scaleTotal(partial, coveredRatio);
          bal = 0;
          balancePartial = amountTotal(0, method.currency, 0);
          if (c.date === today && !c.kind) dueToday.push({ ...c, amountInMethod: coveredAmt });
          if (c.date <= today) {
            spentSince += coveredAmt;
            current = bal;
            currentPartial = balancePartial;
            yearBal = bal;
            yearPartial = balancePartial;
          } else {
            forecast.push({
              ...c,
              balanceAfter: 0,
              amountInMethod: coveredAmt,
              partial: coveredPartial,
              balancePartial,
              ...(fromChannelId ? { fromChannelId } : {}),
              ...(viaChain?.length ? { viaChain } : {}),
              ...(fallbackDisplayId ? { spilledTo: { methodId: fallbackDisplayId, amount: spillAmt } } : {}),
            });
            if (c.date <= yearOut) {
              yearBal = bal;
              yearPartial = balancePartial;
            }
          }
        }
        continue;
      }

      balancePartial = sumTotals([balancePartial, scaleTotal(partial, -1)]);
      if (c.date === today && !c.kind && amt !== 0) dueToday.push({ ...c, amountInMethod: amt });
      if (!shortfall && !hasFallback && c.date >= today && amt > 0 && bal - amt < -1e-9) {
        shortfall = c;
        shortfallAmount = amt;
        beforeShortfall = bal;
      }
      if (c.date <= today) {
        if (!shortfall) spentSince += amt;
        currentPartial = balancePartial;
        bal -= amt;
        current = bal;
        yearBal = bal;
        yearPartial = balancePartial;
        continue;
      }
      bal -= amt;
      if (!shortfall && Number.isFinite(bal)) covered++;
      forecast.push({
        ...c,
        balanceAfter: bal,
        amountInMethod: amt,
        partial,
        balancePartial,
        ...(fromChannelId ? { fromChannelId } : {}),
        ...(viaChain?.length ? { viaChain } : {}),
        ...(channelCovered ? { channelCovered } : {}),
      });
      if (c.date <= yearOut) {
        yearBal = bal;
        yearPartial = balancePartial;
      }
    }

    if (expires && expires <= horizon) expire();
    const settledToday = settledTodayByMethod.get(method.id);
    return {
      spills,
      runway: {
        partial: {
          current: currentPartial,
          monthlyDrain: amountTotal(0, method.currency, 0),
          topUp12m: scaleTotal(yearPartial, -1),
        },
        method,
        current,
        monthlyDrain: 0,
        incomplete,
        shortfall,
        ...(shortfallAmount != null ? { shortfallAmount } : {}),
        beforeShortfall,
        ...(depletesOn ? { depletesOn, depletesMode, depletesCharge, depletesToMethodId } : {}),
        spentSince,
        dueToday,
        coveredCharges: covered,
        runsOutOn: shortfall?.date,
        topUp12m: Number.isFinite(yearBal) ? Math.max(0, -yearBal) : NaN,
        ...(spilled.length ? { spilled } : {}),
        ...(settledToday?.size ? { settledToday: [...settledToday] } : {}),
        forecast,
        upcoming: forecast.slice(0, 60),
        ...(expiring && expiring.amount > 0.005 ? { expiring } : {}),
      },
    };
  };

  // 按 DAG 拓扑序逐层模拟（支持 2 跳、3 跳、子池顺延及汇合链路，异常成环时兜底顺次补完）
  const queue = balanced.filter((m) => (inDegree.get(m.id) ?? 0) === 0).map((m) => m.id);
  const order: string[] = [];
  const visited = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    order.push(id);
    for (const nextId of depOut.get(id) ?? []) {
      const deg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) queue.push(nextId);
    }
  }
  for (const m of balanced) {
    if (!visited.has(m.id)) order.push(m.id);
  }

  const incomingSpills = new Map<string, RunwayEvent[]>();
  for (const id of order) {
    const m = methodById.get(id)!;
    const { runway, spills } = simulate(m, incomingSpills.get(id) ?? []);
    result.set(id, runway);
    for (const [toId, list] of spills) {
      const target = incomingSpills.get(toId);
      if (target) target.push(...list);
      else incomingSpills.set(toId, [...list]);
    }
  }

  // 计算每张余额卡的稳定月消耗（monthlyDrain），支持 1–3 跳透传与子池顺延，避免 whole 虚高或把远期兜底误算进当前月扣
  const livePhases = phases.filter((s) => ['active', 'ending'].includes(effectiveStatus(s, today)));
  const nearHorizon = addMonths(today, 1);
  for (const m of balanced) {
    const r = result.get(m.id)!;
    const forecastSubIds = new Set(
      r.forecast.filter((x) => x.date <= yearOut && (x.amountInMethod > 0 || !Number.isFinite(x.amountInMethod))).map((x) => x.sub.id),
    );
    const drainSubs: Subscription[] = [];
    for (const s of livePhases) {
      const fullChain = chargeChain(routeHops(paymentRouteAt(s, today)));
      const idx = fullChain.indexOf(m.id);
      if (idx < 0) continue;
      const upstreamBalanced = fullChain.slice(0, idx).filter((id) => balancedIds.has(id));
      const hasDownstream = idx < fullChain.length - 1;
      if (upstreamBalanced.length === 0) {
        if (!hasDownstream) {
          drainSubs.push(s);
        } else {
          // 首个带余额节点且有下游兜底：仅当未来 12 个月内本池真正承担该订阅且不会很快耗尽时算稳定月消耗
          const mode = m.balanceShortfallMode ?? 'split';
          const canCoverWhole =
            mode !== 'whole' || !Number.isFinite(r.current) || r.current >= convert(currentPrice(s, today), s.currency, m.currency, state.fx) - 1e-9;
          const sustained = !r.depletesOn || r.depletesOn > yearOut;
          if (canCoverWhole && (r.current > 0.005 || !Number.isFinite(r.current)) && sustained && (forecastSubIds.has(s.id) || r.current > 0.005)) {
            drainSubs.push(s);
          }
        }
      } else if (forecastSubIds.has(s.id)) {
        // 上游有带余额节点：仅当上游全部已空或 1 个月内即溢流/整笔跳过时计入当前月消耗（数月后才兜底的只进 12m 推演与补款，不误抬当月卡面口径）
        const upstreamSpillingNow = upstreamBalanced.every((upId) => {
          const up = result.get(upId);
          return !up || up.current <= 0.005 || (!!up.depletesOn && up.depletesOn <= nearHorizon);
        });
        if (upstreamSpillingNow) drainSubs.push(s);
      }
    }
    let monthlyDrain = 0;
    for (const s of drainSubs) monthlyDrain += convert(monthlyGross(s, today), s.currency, m.currency, state.fx);
    if (!Number.isFinite(monthlyDrain)) r.incomplete = true;
    r.monthlyDrain = monthlyDrain;
    r.partial.monthlyDrain = sumTotals(
      drainSubs.map((s) => amountTotal(monthlyGross(s, today), s.currency, convert(monthlyGross(s, today), s.currency, m.currency, state.fx))),
    );
  }

  return result;
}

/** 从今天起 days 天内余额最多会差多少（账户币种）；够用或算不出时为 0 */
export function shortWithin(r: Runway, today: string, days: number): number {
  const until = addDays(today, days);
  let low = r.current;
  for (const c of r.forecast) {
    if (c.date > until) break;
    low = Math.min(low, c.balanceAfter);
  }
  return Number.isFinite(low) && low < -0.005 ? -low : 0;
}

/** 这条订阅在 day 的扣款轮不上余额：那天真要扣钱、而余额到时已经不够。免费的（$0 域名）不花余额，不算 */
export function chargeShort(r: Runway | undefined, subId: string, day: string | undefined): boolean {
  if (!r?.shortfall || !day) return false;
  if (r.shortfall.sub.id === subId && r.shortfall.date === day) return true;
  return r.forecast.some((c) => c.sub.id === subId && c.date === day && c.amountInMethod > 0 && c.balanceAfter < -0.005);
}

export type NextChargeBalanceStatus =
  | { kind: 'short'; need: number; hasOtherSoon: boolean }
  | { kind: 'spills'; fallbackId: string }
  | { kind: 'depletes'; date: string; fallbackId: string }
  | { kind: 'shortLater' }
  | { kind: 'ok'; fallbackId?: string };

/**
 * 某条订阅的下一次扣款（due）在带余额账户（r）上的真实状态：
 * - 显式检查 r.spilled / r.forecast / r.dueToday / r.settledToday，不靠「没查到」反推 spills，
 *   避免多余额层级（如商城余额 ¥100 → 微信零钱 ¥180）中未触及的下游池误报转扣；
 * - 整笔跳过（whole）或余额为 ¥0 且有兜底卡时，r.spilled 精确命中返回 spills；
 * - 0 元订阅（免费域名等）不耗余额，返回 undefined。
 */
export function nextChargeBalanceState(
  r: Runway | undefined,
  subId: string,
  due: string | undefined,
  price: number,
  today: string,
): NextChargeBalanceStatus | undefined {
  if (!r || r.incomplete || !due || price <= 0) return undefined;
  if (chargeShort(r, subId, due)) {
    const windowDays = Math.max(30, r.method.lowRunwayDays ?? 0);
    const need = shortWithin(r, today, windowDays);
    const horizon = addDays(today, windowDays);
    const hasOtherSoon = r.forecast.some((c) => c.date <= horizon && c.sub.id !== subId && c.amountInMethod > 0);
    return { kind: 'short', need, hasOtherSoon };
  }
  const inSpilled = r.spilled?.find((c) => c.subId === subId && c.date === due);
  if (inSpilled) {
    return { kind: 'spills', fallbackId: inSpilled.toMethodId };
  }
  const inForecast = r.forecast.find((c) => c.sub.id === subId && c.date === due);
  if (inForecast?.spilledTo) {
    return { kind: 'spills', fallbackId: inForecast.spilledTo.methodId };
  }
  const fallbackId = r.depletesToMethodId ?? r.method.defaultFundingId;
  const inDueToday = due === today && r.dueToday.some((c) => c.sub.id === subId);
  const inSettledToday = due === today && !!r.settledToday?.includes(subId);
  if (!inDueToday && !inForecast && !inSettledToday) {
    return undefined;
  }
  if (inSettledToday && r.current <= 0 && fallbackId) {
    return { kind: 'spills', fallbackId };
  }
  if (r.depletesOn && fallbackId && (r.depletesMode !== 'whole' || r.depletesCharge?.sub.id === subId)) {
    return { kind: 'depletes', date: r.depletesOn, fallbackId };
  }
  if (r.shortfall) {
    return { kind: 'shortLater' };
  }
  return { kind: 'ok', ...(fallbackId ? { fallbackId } : {}) };
}

export interface RouteBalanceHealth {
  targetId: string;
  runway: Runway;
  status: NextChargeBalanceStatus;
}

/**
 * 在多跳支付链路中按扣款顺序（商城 → 钱包子池 → 底卡）挑选最值得展示的余额状态，
 * 并在连续溢流（如商城 ¥0 → 零钱 ¥0/¥3 → 银行卡，含隐式 defaultFundingId 顺延）时追到最终实际扣款方，
 * 若下游顺延池无兜底且断供则优先暴露该断供节点。
 */
export function routeBalanceHealth(
  runways: Map<string, Runway>,
  chargeTargetIds: readonly string[],
  subId: string,
  due: string | undefined,
  price: number,
  today: string,
): RouteBalanceHealth | undefined {
  if (!due || price <= 0) return undefined;
  const candidates: RouteBalanceHealth[] = [];
  for (const targetId of chargeTargetIds) {
    const runway = runways.get(targetId);
    const status = nextChargeBalanceState(runway, subId, due, price, today);
    if (runway && status) candidates.push({ targetId, runway, status });
  }
  const short = candidates.find((c) => c.status.kind === 'short');
  if (short) return short;
  const firstSpill = candidates.find((c) => c.status.kind === 'spills');
  if (firstSpill && firstSpill.status.kind === 'spills') {
    const visited = new Set<string>([firstSpill.targetId]);
    let curFallbackId = firstSpill.status.fallbackId;
    while (curFallbackId && !visited.has(curFallbackId)) {
      visited.add(curFallbackId);
      const nextRunway = runways.get(curFallbackId);
      if (!nextRunway) break;
      const nextStatus = nextChargeBalanceState(nextRunway, subId, due, price, today);
      if (nextStatus?.kind === 'short') {
        return { targetId: curFallbackId, runway: nextRunway, status: nextStatus };
      }
      if (nextStatus?.kind === 'spills') {
        curFallbackId = nextStatus.fallbackId;
        continue;
      }
      if (!nextStatus && due === today && nextRunway.current <= 0 && nextRunway.method.defaultFundingId) {
        curFallbackId = nextRunway.method.defaultFundingId;
        continue;
      }
      break;
    }
    return { ...firstSpill, status: { kind: 'spills', fallbackId: curFallbackId } };
  }
  return candidates[0];
}

export function runwayFor(method: PaymentMethod, state: AppState, today: string, horizonMonths = 36): Runway | undefined {
  if (method.balance == null || method.poolRole === 'credit') return undefined;
  const has = state.methods.some((m) => m.id === method.id);
  const nextState = has
    ? { ...state, methods: state.methods.map((m) => (m.id === method.id ? method : m)) }
    : { ...state, methods: [...state.methods, method] };
  return runwaysFor(nextState, today, horizonMonths).get(method.id);
}

// ---------- 合租 ----------

export interface MemberDue {
  sub: Subscription;
  member: NonNullable<Subscription['share']>['members'][number];
  /** 最早未覆盖的收款起始日 */
  dueFor: string;
  owed: number;
  currency: string;
  periodsOwed: number;
  /** Native unpaid amounts when a fee-currency change cannot be consolidated. */
  originals?: Record<string, number>;
}

export { LIFETIME_BILL_MONTHS, validBillMonths };

/** 旧成员未设置周期时沿用订阅周期。 */
export function memberBillMonths(s: Subscription, m: ShareMember, day?: string): number {
  const months = Math.round(memberFeePoint(m, day)?.billEvery ?? m.billEvery ?? cycleDays(s.cycle) / DAYS_PER_MONTH);
  return Math.min(LIFETIME_BILL_MONTHS, Math.max(1, Number.isFinite(months) ? months : LIFETIME_BILL_MONTHS));
}

/** 无历史的旧成员继续读原字段；历史按生效日读取，不依赖系统时间。 */
export function memberFeePoint(m: ShareMember, day?: string) {
  const history = [...(m.feeHistory ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  return history.filter((p) => !day || p.from <= day).at(-1) ?? history[0];
}

/** 合租收款币种：设置里选过的，否则本位币。memberRate 等收费计算一律传它，不再各自缺省 */
export function collectCurrencyOf(settings: Pick<Settings, 'collectCurrency' | 'baseCurrency'>): string {
  return settings.collectCurrency ?? settings.baseCurrency;
}

/** collectCurrency：旧成员只填了 fee、没填 feeCurrency 时的收费币种，传 collectCurrencyOf(settings) */
export function memberRate(s: Subscription, m: ShareMember, day: string, collectCurrency: string) {
  const point = memberFeePoint(m, day);
  const billEvery = memberBillMonths(s, m, day);
  const amount = point?.fee ?? m.fee ?? ((m.share || 0) * billEvery) / (cycleDays(s.cycle) / DAYS_PER_MONTH);
  const currency = point?.currency ?? (m.fee != null ? (m.feeCurrency ?? collectCurrency) : s.currency);
  return { amount: Math.round(amount * 100) / 100, currency, billEvery };
}

/** 车的收款节奏基准日：存过的为准，否则依次取开始合租日、最早一笔收款抵扣的期、订阅开始日 */
export function collectionAnchor(s: Subscription): string {
  if (s.share?.collectFrom) return s.share.collectFrom;
  if (s.share?.since) return s.share.since;
  const starts = (s.share?.members ?? []).flatMap((m) => (m.receipts ?? []).flatMap((r) => r.periods));
  return starts.sort()[0] ?? s.start;
}

/**
 * 某天适用的收款基准日：成员钉了自己的基准日（车改过收款日）时用它；
 * 车的收款日（collectFrom）只对生效日起的期起作用，之前的期沿用开始合租时的节奏，不会倒推切出碎期
 */
function anchorOn(s: Subscription, m: ShareMember, day: string): string {
  if (m.anchor) return m.anchor;
  const from = s.share?.collectFrom;
  if (!from || day >= from) return collectionAnchor(s);
  const before = collectionAnchor({ ...s, share: { ...s.share!, collectFrom: undefined } });
  return before < from ? before : from;
}

/** 包含 day 的对齐期。每次从原始 anchor 加月，短月夹紧不会累积漂移。 */
export function collectionPeriod(s: Subscription, m: ShareMember, day: string) {
  const anchor = anchorOn(s, m, day);
  const every = memberBillMonths(s, m, memberSince(s, m));
  const monthIndex = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
  let k = Math.floor((monthIndex(day) - monthIndex(anchor)) / every);
  while (addMonths(anchor, k * every) > day) k--;
  while (addMonths(anchor, (k + 1) * every) <= day) k++;
  const from = addMonths(anchor, k * every);
  const next = addMonths(anchor, (k + 1) * every);
  return { from, until: addDays(next, -1), next };
}

/** 重新起算前剩下的天数不超过 7 天、也不超过一期的十分之一时，并进前一期（月付最多 3 天） */
const STUB_DAYS = 7;

/**
 * 成员的应收期：从加入日起按条款切——首期对齐车的收款节奏，之后按成员自己的周期接着切；
 * 与收没收钱无关，所以可以单独收第 3 期、留着第 2 期。到退出日、订阅结束或 last 为止
 */
export function memberPeriods(s: Subscription, m: ShareMember, last: string, collectCurrency: string, legacyDrift = false): Period[] {
  const out: Period[] = [];
  const end = ownShareLastDay(s);
  const settledKeys = [...(m.receipts ?? []), ...(m.waivers ?? [])].flatMap((x) => x.periods);
  const laterPhaseAfter = (day: string) => !!s.phases?.some((p) => p.start > day);
  for (let from = memberSince(s, m), guard = 0; from <= last && guard < 1200; guard++) {
    if ((m.left && from >= m.left) || (end && from > end)) break;
    const c = memberCollection(s, m, from, collectCurrency, legacyDrift);
    const ph = s.phases?.length ? phaseAt(s, c.from) : s;
    const avail = ph?.bundleAvail;
    if (avail) {
      const keepSettled = settledKeys.some((k) => k >= c.from && k <= c.until);
      if (!keepSettled) {
        const hasLaterSettled = settledKeys.some((k) => k >= c.next);
        if (avail.undatedStop) {
          if (!laterPhaseAfter(c.from) && !hasLaterSettled) break;
          if (c.next <= from) break;
          from = c.next;
          continue;
        }
        if (availActiveDays(avail, c.from, addDays(c.until, 1)) === 0) {
          const endedBefore = !!avail.ended && !avail.spans.some((sp) => !sp.to || sp.to >= c.from);
          const openPaused = avail.pauses.some((p) => !p.to && p.from <= c.from);
          if ((endedBefore || openPaused) && !laterPhaseAfter(c.from) && !hasLaterSettled) break;
          if (c.next <= from) break;
          from = c.next;
          continue;
        }
      }
    }
    out.push({ key: c.from, from: c.from, until: c.until, due: c.amount, currency: c.currency });
    if (c.next <= from) break;
    from = c.next;
  }
  return out;
}

/**
 * 成员的应收账：各期加上收款、免收推算出的状态。至少算到 through（缺省今天），
 * 收款、免收抵扣到更晚的期（提前收）时一直算到那一期
 */
export function memberLedger(s: Subscription, m: ShareMember, today: string, collectCurrency: string, through = today) {
  const keys = [...(m.receipts ?? []), ...(m.waivers ?? [])].flatMap((x) => x.periods);
  const last = keys.reduce((a, k) => (k > a ? k : a), through);
  return settle(memberPeriods(s, m, last, collectCurrency), m, today);
}

/**
 * 成员每期从哪天起收：最近一次节奏重起（restarts）那天的日子，否则是收款基准日的日子。
 * 29–31 号起收的，短月夹到月底后下一期回到原来的日子，不会一路漂到 28 号
 */
function collectionDayOf(s: Subscription, m: ShareMember, from: string): number {
  const restart = (m.restarts ?? [])
    .filter((r) => r <= from)
    .sort()
    .at(-1);
  return Number((restart ?? anchorOn(s, m, from)).slice(8, 10));
}
/** 把某天挪到同月的第 day 号（短月夹到月底），只往后挪 */
function onCollectionDay(date: string, day: number): string {
  const last = Number(addDays(addMonths(date.slice(0, 8) + '01', 1), -1).slice(8, 10));
  const want = Math.min(day, last);
  return want > Number(date.slice(8, 10)) ? `${date.slice(0, 8)}${String(want).padStart(2, '0')}` : date;
}

/** 只有首次未收款的加入期对齐统一日；之后按成员自己的覆盖起点收完整一期。 */
export function memberCollection(s: Subscription, m: ShareMember, from: string, collectCurrency: string, legacyDrift = false) {
  const joined = memberSince(s, m);
  const first = collectionPeriod(s, m, joined);
  const isFirst = from === joined;
  const rate = memberRate(s, m, from, collectCurrency);
  const natural = isFirst
    ? first.next
    : legacyDrift
      ? addMonths(from, rate.billEvery)
      : onCollectionDay(addMonths(from, rate.billEvery), collectionDayOf(s, m, from));
  // 收款节奏从某天起重新起算（比如订阅断过又在别的日子续上）：这一期截到那天前一天，按天折算
  const restart = (m.restarts ?? []).filter((r) => r > from && r < natural).sort()[0];
  // 期满后不到半个月就重新起算：中间剩下的几天并进这一期，不单独切出按天折算的碎期
  const stub = (r: string) => diffDays(natural, r) <= Math.min(STUB_DAYS, diffDays(from, natural) / 10);
  // 旧版切法（legacyDrift）只用来对齐迁移前的期，保持原样不并
  const stretch = restart || legacyDrift ? undefined : (m.restarts ?? []).filter((r) => r > natural && stub(r)).sort()[0];
  const next = restart ?? stretch ?? natural;
  const until = isFirst && m.left && m.left <= next ? addDays(m.left, -1) : addDays(next, -1);
  const partial = (isFirst && (joined > first.from || until < first.until)) || !!restart;
  let amount = rate.amount;
  if (partial && !isFirst) amount = (amount * (diffDays(from, until) + 1)) / (diffDays(from, addDays(natural, -1)) + 1);
  else if (partial) {
    const mode = m.firstPeriod ?? 'prorate';
    amount =
      mode === 'free'
        ? 0
        : (m.firstAmount ?? (mode === 'full' ? amount : (amount * Math.max(0, diffDays(from, until) + 1)) / (diffDays(first.from, first.until) + 1)));
  }
  const fixed = m.periodDues?.find((d) => d.from === from);
  if (fixed) amount = fixed.amount;
  const end = ownShareLastDay(s);
  if (m.exempt || until < from || (m.left && from >= m.left) || (end && from > end)) amount = 0;
  return { from, until, next: addDays(until, 1) > from ? addDays(until, 1) : next, amount: Math.round(amount * 100) / 100, currency: rate.currency, partial };
}

/**
 * 最早一期还没结清的起始日（欠着的或还没到期的）；免费首期、已免收的期跳过。
 * 都结清了（比如已退出）时返回最后一期之后的那天
 */
export function memberUnpaidFrom(s: Subscription, m: ShareMember): string {
  const joined = memberSince(s, m);
  if (m.exempt) return joined;
  for (let years = 2; years <= 128; years *= 2) {
    // 收费币种只影响各期的币种标签，不影响结清状态，这里不需要设置
    const { periods } = memberLedger(s, m, joined, s.currency, addMonths(joined, 12 * years));
    const open = periods.find((p) => !isSettled(p));
    if (open) return open.from;
    const last = periods.at(-1);
    const end = shareLastDay(s.phases?.length ? phaseSubs(s).at(-1)! : s);
    if (last && ((m.left && addDays(last.until, 1) >= m.left) || (end && addDays(last.until, 1) > end))) return addDays(last.until, 1);
  }
  return joined;
}

export function memberDues(s: Subscription, today: string, collectCurrency: string, fxState?: Pick<AppState, 'fx' | 'fxHistory' | 'settings'>): MemberDue[] {
  if (!s.share || s.share.role !== 'owner') return [];
  const parentOpenPause = s.bundleAvail?.pauses.find((p) => !p.to);
  const stop = [
    shareLastDay(s),
    (s.status === 'paused' && !s.pausedAt) || parentOpenPause?.from === '0000-01-01' ? addDays(today, -1) : undefined,
    undatedStop(s) || s.bundleAvail?.undatedStop ? latestDay(lastCharge(s, today), s.start) : undefined,
    today,
  ]
    .filter((d): d is string => !!d)
    .sort()[0];
  return s.share.members.map((m) => {
    const dueFor = memberUnpaidFrom(s, m);
    const currency = memberCollection(s, m, dueFor, collectCurrency).currency;
    const until = m.left && m.left <= stop ? addDays(m.left, -1) : stop;
    let owed = 0;
    let periodsOwed = 0;
    const originals: Record<string, number> = {};
    if (!m.exempt) {
      // 欠着的期：已经开始、没收也没免的；中间收过的期不算，可以不连续
      for (const period of memberLedger(s, m, until, collectCurrency).periods.filter((p) => p.status === 'due')) {
        originals[period.currency] = (originals[period.currency] ?? 0) + period.due;
        if (period.due !== 0 && period.currency !== currency && !fxState) throw new Error('FX state required for member fee currency changes');
        owed +=
          period.due === 0 || period.currency === currency
            ? period.due
            : convertOn(period.due, period.currency, currency, today, fxState!.fxHistory, fxState!.fx);
        periodsOwed++;
      }
    }
    return { sub: s, member: m, dueFor, owed: Math.round(owed * 100) / 100, currency, periodsOwed, ...(!Number.isFinite(owed) ? { originals } : {}) };
  });
}

/** FNV-1a 32 位哈希：同样的文本得到同样的值，供稳定 id、配色与公开页 id 脱敏 */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** History's rounded-month rule is shared by every gap-duration label. */
export function durationLabel(days: number, kind: 'duration' | 'gap' = 'duration'): string {
  const months = Math.round(days / DAYS_PER_MONTH);
  const key = kind === 'gap' ? (months >= 1 ? 'editor.history.gapMonths' : 'editor.history.gapDays') : months >= 1 ? 'list.gantt.months' : 'list.gantt.days';
  return t(key, { count: months >= 1 ? months : days });
}
