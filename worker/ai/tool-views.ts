import { missingMethodPhases } from '../../shared/payment-methods.ts';
import { netCost } from '../../shared/transfers.ts';
import { perkStatus, resalesForPerk, resaleValue } from '../../shared/perks.ts';
import { sumTotals, amountTotal, chargesTotal, dueTotal, type FxTotal } from '../../shared/fx-total.ts';
import { personSummary } from '../../shared/avatar.ts';
import {
  renewalDates,
  chargeMethodId,
  chargeFundingMethodId,
  activePhases,
  cashChargesBetween,
  currentPhase,
  cycleLabel,
  diffDays,
  effectiveStatus,
  isManual,
  isSeparate,
  lastCharge,
  manualDue,
  collectionAnchor,
  type MemberDue,
  memberCollection,
  memberUnpaidFrom,
  monthlyGross,
  monthlyPriceTotal,
  myShareFactor,
  nextCharge,
  overdueBills,
  phaseSubs,
  priceAt,
  stopSummary,
  upcomingPhase,
  type Charge,
} from '../../shared/billing.ts';
import { currentContract } from '../../shared/contract.ts';
import { bundleSource, bundleView, childrenOf, displayCycle, followsParent } from '../../shared/bundle.ts';
import { paymentRouteAt } from '../../shared/payment-chain.ts';
import { chargeBaseOrNaN, toBaseOrNaN } from '../../shared/fx.ts';
import { type LedgerPeriod } from '../../shared/receivables.ts';
import { personAmounts, type PersonLedger } from '../../shared/people.ts';
import type { AppState, Person, ShareMember, Subscription } from '../../shared/types.ts';
import { carRule, followsCar, memberPaidThrough } from '../../shared/carpool.ts';
import { filesForReceipt, type FileMeta } from '../../shared/files.ts';
import { meterSource, meterSummary, meterView, spreadUnitPrice, type MeterRow } from '../../shared/meters.ts';

export function money(st: AppState, amount: number, currency: string, date?: string, to = st.settings.baseCurrency) {
  const conv = !Number.isFinite(amount) ? NaN : currency === to ? amount : toBaseOrNaN(st, amount, currency, date, to);
  return { amount: fin(amount), currency, converted: fin(conv), convertedCurrency: to, ...partialOut(amountTotal(amount, currency, conv)) };
}

export const round = (n: number) => Math.round(n * 100) / 100;

/** Additive partial totals; existing null and FX-gap fields retain their meaning. */
export const partialOut = (total: FxTotal) => ({
  known_total: round(total.value),
  unconverted: Object.fromEntries(Object.entries(total.unconverted).map(([c, v]) => [c, round(v)])),
});
export const fin = (n: number): number | null => (Number.isFinite(n) ? round(n) : null);

export function fxGaps() {
  const missing = new Set<string>();
  let gap = false;
  return {
    /** 记录 v；不是有限数时标记缺汇率，原样返回 v */
    note(v: number | null | undefined, ccy?: string) {
      if (v == null || !Number.isFinite(v)) {
        gap = true;
        if (ccy) missing.add(ccy);
      }
      return v;
    },
    out: () => ({ incomplete: gap, fx_missing: [...missing].sort() }),
  };
}

export const VIA_EN: Record<string, string> = { 微信: 'WeChat', 邮箱: 'Email', 手机: 'Phone', 其他: '' };

export const contactLine = (p: Pick<Person, 'contactVia' | 'contact'>) => {
  if (!p.contact) return null;
  const via = p.contactVia ? (VIA_EN[p.contactVia] ?? p.contactVia) : '';
  return via ? `${via} ${p.contact}` : p.contact;
};

export function personRow(st: AppState, l: PersonLedger, out: string, today: string) {
  const conv = (v: number) => fin(toBaseOrNaN(st, v, st.settings.baseCurrency, undefined, out));
  const partial = personAmounts(st, l, today, out);
  return {
    ...partialOut(partial.owed),
    totals: { owed: partialOut(partial.owed), received: partialOut(partial.received) },
    person_id: l.person.id || null,
    name: l.person.name,
    contact: contactLine(l.person),
    note: l.person.note ?? null,
    has_avatar: !!l.person.avatar,
    record: personSummary(l.person),
    owed: conv(l.owed),
    periods_owed: l.periodsOwed,
    received: conv(l.received),
    last_paid: l.lastPaid ?? null,
    in: l.items.map((i) => ({
      subscription_id: i.sub.id,
      name: i.sub.name,
      kind: i.kind,
      member_id: i.member?.id ?? null,
      ...(i.member ? { account: i.member.account ?? null } : {}),
      active: i.active,
      left: i.member?.left && i.member.left <= today ? i.member.left : null,
      owed: conv(i.owed),
      periods_owed: i.periodsOwed,
      received: conv(i.received),
      last_paid: i.lastPaid ?? null,
      paid_until: i.paidUntil ?? null,
      ...(i.member ? { leave_refund: i.member.leaveRefund ?? null } : {}),
    })),
  };
}

export function periodsOut(periods: LedgerPeriod[], subId?: string, files?: readonly FileMeta[]) {
  return periods.map((p) => {
    const attached = subId && files && p.receipt ? filesForReceipt(files, subId, p.receipt.id) : [];
    return {
      period: p.key,
      from: p.from,
      until: p.until,
      due: p.due,
      currency: p.currency,
      status: p.status,
      receipt_id: p.receipt?.id ?? null,
      waiver_id: p.waiver?.id ?? null,
      ...(attached.length ? { file_ids: attached.map((f) => f.id) } : {}),
    };
  });
}

export function collectionSummary(st: AppState, s: Subscription, m: ShareMember, due: MemberDue | undefined, today: string) {
  const rule = s.share?.role === 'owner' ? carRule(st, s, today) : undefined;
  const currency = collectCcy(st);
  const first = memberCollection(s, m, m.joined ?? s.share?.since ?? s.start, currency);
  const next = memberCollection(s, m, memberUnpaidFrom(s, m), currency);
  return {
    follows_rule: rule ? followsCar(st, s, m, today) : false,
    collect_from: collectionAnchor(s),
    paid_until: memberPaidThrough(s, m, today, currency) ?? null,
    leave_refund: m.leaveRefund ?? null,
    first_collection: first,
    next_collection: next,
    next_collection_date: next.from,
    overdue_days: due && due.periodsOwed > 0 && next.from < today ? diffDays(next.from, today) : 0,
    is_first_period: next.from <= first.until,
    pending_amount: { ...money(st, due?.owed ?? 0, due?.currency ?? next.currency), ...(due ? partialOut(dueTotal(st, due)) : {}) },
  };
}

export function ruleOut(st: AppState, s: Subscription, today: string) {
  const r = carRule(st, s, today);
  return { fee: r.fee, currency: r.currency, every_months: r.billEvery, stored: !!s.share?.rule };
}

/** 当前合同期：until 含当天，renews_on 为续约日；不续约时 renews_on 为 null */
function contractView(s: Subscription, today: string) {
  const c = currentContract(s, today);
  return c ? { contract: { from: c.from, until: c.until, renews_on: c.renews ? c.next : null, notice_by: c.noticeBy ?? null } } : {};
}

export type Scope = 'mine' | 'share_owner' | 'share_member' | 'proxy';

export const kindOf = (s: Subscription): Scope =>
  s.proxy ? 'proxy' : s.share?.role === 'owner' ? 'share_owner' : s.share?.role === 'member' ? 'share_member' : 'mine';

/** 服务到期日：有下次未付扣款时沿用 renewalDates；无后续扣款但最终阶段有未过期的结束日（如已付清的不续订或即将生效的不续订阶段）时回退到该结束日 */
export function serviceExpiresOf(view: Subscription, today: string): string | null {
  const fromRenewal = renewalDates(view, today).serviceExpires;
  if (fromRenewal) return fromRenewal;
  const st = effectiveStatus(view, today);
  if (st === 'ended' || st === 'terminated' || st === 'lifetime') return null;
  const latest = phaseSubs(view).at(-1);
  if (!latest || latest.cycle.unit === 'lifetime' || latest.status === 'terminated' || !latest.end || latest.end < today) return null;
  return latest.end;
}

/** 多阶段订阅存在尚未生效的新阶段时，在预览/读取输出里带出下一阶段摘要（避免当前阶段仍为 active / stop:null 时引起歧义） */
export function upcomingPhaseOut(view: Subscription, today: string) {
  if (!view.phases?.length) return undefined;
  const up = upcomingPhase(view, today);
  if (!up) return undefined;
  return {
    start: up.start,
    status: effectiveStatus(up, up.start),
    end: up.end ?? null,
    bonus: up.bonus ?? null,
    stop: stopSummary(up, up.start) ?? null,
  };
}

export function netCostOut(st: AppState, s: Subscription, today: string, out?: string) {
  const c = netCost(st, s, today, out ?? st.settings.baseCurrency);
  return {
    ...partialOut(c.partial),
    currency: c.currency,
    service: fin(c.service),
    bought: fin(c.bought),
    sold: fin(c.sold),
    recovered: fin(c.recovered),
    incomplete: c.incomplete,
    net: fin(c.net),
    holding_from: c.from,
    holding_until: c.until,
    holding_days: c.days,
    per_month: fin(c.perMonth),
    per_day: fin(c.perDay),
    complete: !c.incomplete && !s.estimateFrom,
  };
}

export function perksOut(st: AppState, s: Subscription, today: string, out?: string) {
  return (s.perks ?? []).map((p) => {
    const rows = resalesForPerk(s, p.id).filter((r) => r.date <= today);
    const total = sumTotals(rows.map((r) => amountTotal(r.amount, r.currency, resaleValue(st, r, out))));
    return { ...p, status: perkStatus(s, p, today), recovered: total.incomplete ? null : fin(total.value), incomplete: total.incomplete, ...partialOut(total) };
  });
}

export function row(st: AppState, s: Subscription, today: string, out?: string) {
  const view = bundleView(s, st.subscriptions);
  const cur = currentPhase(view, today);
  const next = nextCharge(view, today);
  const up = upcomingPhaseOut(view, today);
  const missing = missingMethodPhases(view, today, st.methods);
  // 换区后旧阶段还在跑：每月成本按并行各段之和，另列出同时进行的旧阶段
  const monthly = monthlyGross(view, today, st.fx);
  const parallel = view.phases?.length ? activePhases(view, today).filter((v) => v.start !== cur.start) : [];
  const bundleParent = cur.bundle?.parentId ? bundleSource(s, st.subscriptions, today)?.parent : undefined;
  const linkedChildren = childrenOf(s.id, st.subscriptions, today);
  return {
    id: s.id,
    name: s.name,
    ...(s.perks?.length
      ? {
          perks: s.perks.map((p) => ({
            id: p.id,
            name: p.name,
            ...(p.icon ? { icon: p.icon } : {}),
            status: perkStatus(view, p, today),
            used: !!p.used,
            until: p.until ?? null,
            linked_sub_id: p.linkedSubId ?? null,
          })),
        }
      : {}),
    account: s.account ?? null,
    category: s.category,
    tags: s.tags,
    status: effectiveStatus(view, today),
    kind: kindOf(s),
    price: money(st, next && (!cur.end || next < cur.end) ? priceAt(view, next) : cur.price, cur.currency, undefined, out),
    cycle: cycleLabel(displayCycle(cur, today)),
    monthly: { ...money(st, monthly, cur.currency, undefined, out), ...partialOut(monthlyPriceTotal(st, view, today, out ?? st.settings.baseCurrency)) },
    my_share_factor: round(myShareFactor(cur, today)),
    next_charge: next ?? null,
    service_expires: serviceExpiresOf(view, today),
    cancel_by: renewalDates(view, today).cancelBy ?? null,
    ...(isManual(cur) ? { renewal: 'manual' as const } : {}),
    ...(() => {
      const md = manualDue(view, today);
      return md ? { manual_due: { date: md.date, state: md.state, overdue_days: md.overdueDays } } : {};
    })(),
    ...contractView(view, today),
    last_charge: lastCharge(view, today) ?? null,
    method: st.methods.find((m) => m.id === paymentRouteAt(cur, today).methodId)?.name ?? null,
    method_id: paymentRouteAt(cur, today).methodId ?? null,
    via_method: st.methods.find((m) => m.id === paymentRouteAt(cur, today).viaMethodId)?.name ?? null,
    via_method_id: paymentRouteAt(cur, today).viaMethodId ?? null,
    funding_method: st.methods.find((m) => m.id === paymentRouteAt(cur, today).fundingMethodId)?.name ?? null,
    funding_method_id: paymentRouteAt(cur, today).fundingMethodId ?? null,
    needs_payment_method: missing.length > 0,
    ...(missing.length
      ? {
          missing_payment_method_phases: missing.map((p) => ({
            start: p.start,
            end: p.end ?? null,
            next_charge: p.date,
            amount: p.amount,
            currency: p.currency,
          })),
        }
      : {}),
    region: cur.region ?? null,
    start: s.start,
    estimate_from: s.estimateFrom ?? null,
    end: s.end ?? null,
    stop: stopSummary(cur, today) ?? null,
    has_planned_change: !!s.phases?.some((p) => p.planned),
    ...(up ? { upcoming_phase: up } : {}),
    ...(cur.bundle?.parentId
      ? {
          bundle: {
            parent_id: cur.bundle.parentId,
            parent_name: bundleParent?.name ?? null,
            follow: followsParent(cur),
            ...(bundleParent ? {} : { parent_missing: true }),
          },
        }
      : {}),
    ...(linkedChildren.length
      ? {
          linked_children: linkedChildren.map(({ sub: c, link, phase: cc, upcoming }) => {
            const cv = bundleView(c, st.subscriptions);
            const cycleDay = upcoming ? cc.start : today;
            return {
              id: c.id,
              name: c.name,
              ...(c.icon ? { icon: c.icon } : {}),
              status: effectiveStatus(cv, today),
              price: money(st, cc.price, cc.currency, undefined, out),
              cycle: cycleLabel(displayCycle(cc, cycleDay)),
              follow: link.follow !== false,
              ...(upcoming ? { upcoming: true } : {}),
            };
          }),
        }
      : {}),
    ...(parallel.length
      ? {
          also_running: parallel.map((v) => ({
            start: v.start,
            until: v.end ?? null,
            price: money(st, v.price, v.currency, undefined, out),
            cycle: cycleLabel(displayCycle(v, today)),
            region: v.region ?? null,
            method: st.methods.find((m) => m.id === paymentRouteAt(v, today).methodId)?.name ?? null,
          })),
        }
      : {}),
  };
}

export function chargeRow(st: AppState, c: Charge, out?: string) {
  const sub = st.subscriptions.find((x) => x.id === c.sub.id) ?? c.sub;
  const v = chargeBaseOrNaN(st, c, out ?? st.settings.baseCurrency);
  const fundingId = chargeFundingMethodId(c);
  return {
    date: c.date,
    subscription_id: c.sub.id,
    name: sub.name,
    amount: { amount: round(c.amount), currency: c.currency, converted: fin(v), convertedCurrency: out ?? st.settings.baseCurrency },
    my_amount: fin(v * myShareFactor(c.sub, c.date)),
    ...(Number.isFinite(v) ? {} : { fx_missing: true }),
    projected: c.projected,
    // 账单与缴费分开记：这期账单实际哪天缴的；没缴清的部分标 due / overdue
    ...(c.paidOn ? { paid_on: c.paidOn } : {}),
    ...(c.unpaid ? { unpaid: c.unpaid } : {}),
    kind: c.kind ?? 'charge',
    method: st.methods.find((m) => m.id === chargeMethodId(c))?.name ?? null,
    ...(fundingId
      ? {
          funding_method: st.methods.find((m) => m.id === fundingId)?.name ?? null,
          funding_method_id: fundingId,
        }
      : {}),
    ...(c.funding?.length
      ? {
          funding: c.funding.map((f) => ({
            method: st.methods.find((m) => m.id === f.methodId)?.name ?? null,
            method_id: f.methodId,
            ...(f.fundingMethodId
              ? { funding_method: st.methods.find((m) => m.id === f.fundingMethodId)?.name ?? null, funding_method_id: f.fundingMethodId }
              : {}),
            amount: round(f.amount),
          })),
        }
      : {}),
    ...(c.settled ? { settled: c.settled } : {}),
    ...(c.note ? { note: c.note } : {}),
  };
}

export const collectCcy = (st: AppState) => st.settings.collectCurrency ?? st.settings.baseCurrency;

export function fieldChanges(before: unknown, after: unknown, path = ''): Array<{ path: string; before: unknown; after: unknown }> {
  const leaf = (x: unknown) => x === undefined || x === null || typeof x !== 'object';
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (leaf(before) || leaf(after) || Array.isArray(before) !== Array.isArray(after))
    return [{ path: path || '$', before: before ?? null, after: after ?? null }];
  const b = before as Record<string, unknown>;
  const n = after as Record<string, unknown>;
  const keys = Array.isArray(after)
    ? [...Array(Math.max((before as unknown[]).length, (after as unknown[]).length)).keys()].map(String)
    : [...new Set([...Object.keys(b), ...Object.keys(n)])];
  return keys.flatMap((k) => fieldChanges(b[k], n[k], Array.isArray(after) ? `${path}[${k}]` : path ? `${path}.${k}` : k));
}

export const chargeCcy = (c: Charge) => (c.settled && !c.projected ? c.settled.currency : c.currency);

export function computedOf(st: AppState, s: Subscription, today: string) {
  s = bundleView(s, st.subscriptions);
  const all = cashChargesBetween(s, '1970-01-01', today, today).filter((c) => !c.projected);
  const gaps = fxGaps();
  const spent = all.reduce((sum, c) => sum + (gaps.note(chargeBaseOrNaN(st, c), chargeCcy(c)) as number), 0);
  const up = upcomingPhaseOut(s, today);
  return {
    status: effectiveStatus(s, today),
    next_charge: nextCharge(s, today) ?? null,
    service_expires: serviceExpiresOf(s, today),
    last_charge: lastCharge(s, today) ?? null,
    perks: perksOut(st, s, today),
    net_cost: netCostOut(st, s, today),
    spent_total: { amount: fin(spent), currency: st.settings.baseCurrency, charges: all.length, ...gaps.out(), ...partialOut(chargesTotal(st, all)) },
    stop: stopSummary(currentPhase(s, today), today) ?? null,
    ...(isManual(currentPhase(s, today)) ? { renewal: 'manual' as const } : {}),
    ...(() => {
      const md = manualDue(s, today);
      return md ? { manual_due: { date: md.date, state: md.state, overdue_days: md.overdueDays } } : {};
    })(),
    ...(up ? { upcoming_phase: up } : {}),
    // 账单与缴费分开记：账单日已过还没缴清的各期
    ...(phaseSubs(s).some(isSeparate) ? { unpaid_bills: unpaidOf(st, s, today) } : {}),
  };
}

function unpaidOf(st: AppState, s: Subscription, today: string) {
  const owed = overdueBills(s, today);
  const total = chargesTotal(st, owed);
  return { count: owed.length, oldest: owed[0]?.date ?? null, amount: fin(total.value), currency: st.settings.baseCurrency, ...partialOut(total) };
}

export function roundAll<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === 'number' ? round(v) : v]),
  ) as T;
}

const unitRound = (n: number) => Math.round(n * 1e4) / 1e4;

/** 业务数据：每个指标的累计、最近一期与时间窗内逐条派生（用量、期间扣款、单价，币种为扣款原币） */
export function metersOut(raw: Subscription, today: string, from: string, subs: Subscription[]) {
  const s = meterView(bundleView(raw, subs), subs);
  const one = (r: MeterRow) => ({
    reading_id: r.reading.id,
    date: r.reading.date,
    value: r.value,
    usage: r.usage ?? null,
    since: r.since ?? null,
    cost: r.cost ? round(r.cost.amount) : null,
    unit_price: r.unitPrice != null ? unitRound(r.unitPrice) : null,
    currency: r.cost?.currency ?? null,
    note: r.reading.note ?? null,
  });
  return (s.meters ?? []).map((m) => {
    const sum = meterSummary(s, m, today);
    const source = meterSource(s, m, subs);
    // 与详情页的平均单价同一口径
    const spread = spreadUnitPrice(s, sum.rows, today);
    // 来源已不存在：数据不可知，不说成用了 0
    if (m.link && !source)
      return {
        id: m.id,
        name: m.name,
        unit: m.unit,
        kind: m.kind ?? 'usage',
        linked_from: null,
        source_missing: true,
        total_usage: null,
        periods: null,
        latest: null,
        latest_unit_price: null,
        readings: [],
      };
    return {
      id: m.id,
      name: m.name,
      unit: m.unit,
      kind: m.kind ?? 'usage',
      ...(source ? { linked_from: { subscription_id: source.sub.id, subscription: source.sub.name, meter_id: source.meter.id } } : {}),
      total_usage: sum.total,
      periods: sum.periods,
      latest: sum.latest ? (spread ? { ...one(sum.latest), unit_price: null } : one(sum.latest)) : null,
      latest_unit_price: spread
        ? spread.price
          ? { date: spread.asOf, amount: unitRound(spread.price.amount), currency: spread.price.currency }
          : null
        : sum.latestPriced
          ? { date: sum.latestPriced.reading.date, amount: unitRound(sum.latestPriced.unitPrice!), currency: sum.latestPriced.cost!.currency }
          : null,
      // 摊销口径下逐条单价没有意义（只有含扣款的那条有且很高），与 latest_unit_price 打架
      readings: sum.rows.filter((r) => r.reading.date >= from).map((r) => (spread ? { ...one(r), unit_price: null } : one(r))),
    };
  });
}
