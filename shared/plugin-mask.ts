// 插件出境投影：与 maskForPublic 同级的白名单。插件只能拿到这里按授权投影逐字段构造的数据，
// 绝不透传原始实体（不用对象展开），以后账本新增的字段不会被顺带交给插件。
// 公开上下文强制与 public:projected 取交集，只给 maskForPublic 的结果。
import { addDays, cashChargesBetween, collectCurrencyOf, currentPhase, effectiveStatus, memberDues, memberLedger, migrateStored, todayIn } from './billing.ts';
import { bundleView, resolveState } from './bundle.ts';
import { carRule } from './carpool.ts';
import { maskForPublic } from './mask.ts';
import { mrrOn } from './metrics.ts';
import { effectiveDataScopes, isDay, PLUGIN_CONTEXTS, type PluginContext } from './plugin-contract.ts';
import type { AppState, CycleUnit, MethodKind, Payment } from './types.ts';

export interface PluginOverview {
  baseCurrency: string;
  today: string;
  /** 计入支出的订阅数（不含代付） */
  subscriptionCount: number;
  /** 当前在计费的订阅数 */
  activeCount: number;
  /** 本位币月成本；汇率缺失时为 null，不当成 0 */
  monthly: number | null;
}

export interface PluginSubscription {
  id: string;
  name: string;
  category: string;
  tags: string[];
  price: number;
  currency: string;
  cycle: { unit: CycleUnit | 'lifetime'; every: number };
  status: ReturnType<typeof effectiveStatus>;
  start: string;
  end?: string;
  nextDue?: string;
  region?: string;
  methodId?: string;
  /** 是否有合租：只给布尔值，成员、分摊与收款都不出境 */
  shared: boolean;
}

export interface PluginCharge {
  subscriptionId: string;
  date: string;
  amount: number;
  currency: string;
  projected: boolean;
  kind?: Payment['kind'];
}

export interface PluginMethod {
  id: string;
  name: string;
  kind: MethodKind;
  currency: string;
  region?: string;
}

export interface PluginFx {
  base: string;
  rates: Record<string, number>;
  fetchedAt: string;
}

/** people:summary：名册里的人只给 ID、称呼与有无头像；只出现在代付里的人整条不出境 */
export interface PluginPerson {
  id: string;
  name: string;
  hasAvatar: boolean;
}

/** share:summary：合租的结构，不含成员称呼与联系方式；成员数不含车主本人 */
export interface PluginShare {
  subscriptionId: string;
  role: 'owner' | 'member';
  seats: number;
  memberCount: number;
  activeMemberCount: number;
  ruleCurrency?: string;
  ruleBillEvery?: number;
}

export type PluginCollectionStatus = 'owed' | 'settled' | 'exempt' | 'left';

/**
 * share:collections：每位成员的收款状态；待收金额按成员自己的收费币种。
 * 免费成员明确给 0；算不出（缺汇率、收费数据缺失或账目计算失败）时 pendingAmount 与 paidCount 都为 null，绝不当成 0 或已结清。
 */
export interface PluginShareCollection {
  subscriptionId: string;
  memberId: string;
  personId?: string;
  name: string;
  status: PluginCollectionStatus;
  currency: string;
  pendingAmount: number | null;
  paidCount: number | null;
}

export interface PluginProjection {
  overview?: PluginOverview;
  subscriptions?: PluginSubscription[];
  charges?: PluginCharge[];
  /** charges 达到 PLUGIN_CHARGE_LIMIT 上限时为 true，避免插件误以为拿到全部流水 */
  chargesTruncated?: boolean;
  methods?: PluginMethod[];
  fx?: PluginFx;
  people?: PluginPerson[];
  shares?: PluginShare[];
  shareCollections?: PluginShareCollection[];
  /** public:projected：公开页同一份脱敏结果的隔离副本 */
  public?: AppState;
}

export interface PluginMaskOptions {
  /** 计算用的“今天”；缺省按账本时区 */
  today?: string;
  /** subscriptions:charges 的时间窗（含两端），缺省为今天往前 365 天到今天 */
  from?: string;
  to?: string;
}

/** 流水时间窗最长 3 年，单次最多 5000 笔：插件拿到的是窗口化的金额流水，不是整本账 */
export const PLUGIN_CHARGE_WINDOW_DAYS = 366 * 3;
export const PLUGIN_CHARGE_LIMIT = 5000;

const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);
const opt = <K extends string, V>(key: K, v: V | undefined): Partial<Record<K, V>> => (v === undefined || v === '' ? {} : ({ [key]: v } as Record<K, V>));

function cloneFx(fx: AppState['fx']): AppState['fx'] {
  const rates: Record<string, number> = {};
  for (const [k, v] of Object.entries(fx.rates)) if (typeof v === 'number' && Number.isFinite(v)) rates[k] = v;
  return { base: fx.base, rates, fetchedAt: fx.fetchedAt };
}

function cloneFxHistory(h: AppState['fxHistory']): AppState['fxHistory'] {
  if (!h) return undefined;
  const out: NonNullable<AppState['fxHistory']> = {};
  for (const [day, row] of Object.entries(h)) {
    const copy: Record<string, number> = {};
    for (const [k, v] of Object.entries(row)) if (typeof v === 'number' && Number.isFinite(v)) copy[k] = v;
    out[day] = copy;
  }
  return out;
}

function chargeWindow(today: string, o: PluginMaskOptions): [string, string] {
  let to = o.to && isDay(o.to) ? o.to : today;
  let from = o.from && isDay(o.from) ? o.from : addDays(today, -365);
  if (from > to) [from, to] = [to, from];
  const earliest = addDays(to, -PLUGIN_CHARGE_WINDOW_DAYS);
  return [from < earliest ? earliest : from, to];
}

/**
 * 按授权投影账本。grants 里不认识的权限忽略；未知 context 一律 fail-closed 返回空对象；
 * context 为 public 时只认 public:projected。代付订阅整条不出境：名称本身就可能指向对方。
 */
export function maskForPlugin(state: AppState, grants: readonly string[], context: PluginContext, o: PluginMaskOptions = {}): PluginProjection {
  if (!(PLUGIN_CONTEXTS as readonly string[]).includes(context)) return {};
  const scopes = new Set(effectiveDataScopes(grants, context));
  const out: PluginProjection = {};
  if (scopes.has('public:projected')) {
    const pub = maskForPublic(state);
    out.public = { ...pub, fx: cloneFx(pub.fx), ...(pub.fxHistory ? { fxHistory: cloneFxHistory(pub.fxHistory) } : {}) };
  }
  if (context === 'public') return out;

  const today = o.today && isDay(o.today) ? o.today : todayIn(state.settings.timezone);
  const needSubs = scopes.has('overview:summary') || scopes.has('subscriptions:summary') || scopes.has('subscriptions:charges');
  const subs = needSubs ? resolveState({ ...state, subscriptions: state.subscriptions.map(migrateStored) }).subscriptions.filter((s) => !s.proxy) : [];

  if (scopes.has('overview:summary')) {
    out.overview = {
      baseCurrency: state.settings.baseCurrency,
      today,
      subscriptionCount: subs.length,
      activeCount: subs.filter((s) => ['active', 'trial', 'ending', 'lifetime'].includes(effectiveStatus(s, today))).length,
      monthly: finite(mrrOn(state, today)),
    };
  }

  if (scopes.has('subscriptions:summary')) {
    out.subscriptions = subs.map((s): PluginSubscription => {
      const cur = currentPhase(s, today);
      return {
        id: s.id,
        name: s.name,
        category: s.category,
        tags: s.tags.filter((x) => typeof x === 'string').map((x) => x),
        price: cur.price,
        currency: cur.currency,
        cycle: { unit: cur.cycle.unit, every: cur.cycle.every },
        status: effectiveStatus(s, today),
        start: s.start,
        ...opt('end', s.end),
        ...opt('nextDue', cur.nextDue ?? s.nextDue),
        ...opt('region', cur.region ?? s.region),
        ...opt('methodId', cur.methodId ?? s.methodId),
        shared: !!s.share,
      };
    });
  }

  if (scopes.has('subscriptions:charges')) {
    const [from, to] = chargeWindow(today, o);
    const all: PluginCharge[] = [];
    for (const s of subs) {
      for (const c of cashChargesBetween(s, from, to, today)) {
        // 只给金额、币种、日期与类型；备注、实扣币种、拆分来源与缴费日都不出境
        all.push({ subscriptionId: s.id, date: c.date, amount: c.amount, currency: c.currency, projected: c.projected, ...opt('kind', c.kind) });
      }
    }
    all.sort((a, b) => a.date.localeCompare(b.date) || a.subscriptionId.localeCompare(b.subscriptionId));
    if (all.length > PLUGIN_CHARGE_LIMIT) {
      out.charges = all.slice(0, PLUGIN_CHARGE_LIMIT);
      out.chargesTruncated = true;
    } else {
      out.charges = all;
      out.chargesTruncated = false;
    }
  }

  if (scopes.has('methods:summary')) {
    out.methods = state.methods.map((m): PluginMethod => ({ id: m.id, name: m.name, kind: m.kind, currency: m.currency, ...opt('region', m.region) }));
  }

  if (scopes.has('fx:rates')) {
    const rates: Record<string, number> = {};
    for (const [k, v] of Object.entries(state.fx.rates)) if (/^[A-Z]{3}$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) rates[k] = v;
    out.fx = { base: state.fx.base, rates, fetchedAt: state.fx.fetchedAt };
  }

  // 下面三项只在 app 上下文生效（effectiveDataScopes 已把 cron 过滤掉），这里再判断一次，双保险
  if (context !== 'app') return out;
  const shareSubs =
    scopes.has('share:summary') || scopes.has('share:collections') ? state.subscriptions.map(migrateStored).filter((s) => !s.proxy && !!s.share) : [];

  if (scopes.has('people:summary')) {
    // 被非代付订阅里的合租成员引用过、或谁都没引用的人可以出境；只在代付里出现的人是私密联系人
    const inShare = new Set<string>();
    const inProxy = new Set<string>();
    for (const s of state.subscriptions) {
      if (s.proxy) {
        // 代付订阅里的一切人（代付对象与它名下的合租成员）都算私密联系人，先登记再跳过
        if (s.proxy.personId) inProxy.add(s.proxy.personId);
        for (const m of s.share?.members ?? []) if (m.personId) inProxy.add(m.personId);
        continue;
      }
      for (const m of s.share?.members ?? []) if (m.personId) inShare.add(m.personId);
    }
    out.people = (state.people ?? [])
      .filter((p) => inShare.has(p.id) || !inProxy.has(p.id))
      .map((p): PluginPerson => ({ id: p.id, name: p.name, hasAvatar: typeof p.avatar === 'string' && p.avatar.length > 0 }));
  }

  if (scopes.has('share:summary')) {
    out.shares = shareSubs.map((s): PluginShare => {
      const share = s.share!;
      const members = share.members ?? [];
      const base: PluginShare = {
        subscriptionId: s.id,
        role: share.role === 'member' ? 'member' : 'owner',
        seats: share.seats,
        memberCount: members.length,
        activeMemberCount: members.filter((m) => !(m.left && m.left <= today)).length,
      };
      if (base.role === 'member') return base;
      let rule: { currency: string; billEvery: number } | undefined;
      try {
        rule = carRule(state, s, today);
      } catch {
        rule = share.rule;
      }
      return { ...base, ...opt('ruleCurrency', rule?.currency), ...(rule && Number.isFinite(rule.billEvery) ? { ruleBillEvery: rule.billEvery } : {}) };
    });
  }

  if (scopes.has('share:collections')) {
    const collect = collectCurrencyOf(state.settings);
    const rows: PluginShareCollection[] = [];
    for (const raw of shareSubs) {
      if (raw.share!.role !== 'owner') continue;
      const s = bundleView(raw, state.subscriptions);
      let dues: ReturnType<typeof memberDues> | undefined;
      try {
        dues = memberDues(s, today, collect, state);
      } catch {
        dues = undefined;
      }
      for (const m of s.share?.members ?? []) {
        const d = dues?.find((x) => x.member.id === m.id);
        let paidCount: number | null = null;
        try {
          paidCount = memberLedger(s, m, today, collect).periods.filter((p) => p.status === 'paid').length;
        } catch {
          paidCount = null;
        }
        // 汇率缺失、收费数据缺失或计算失败都给 null：绝不把算不出的待收当成 0；明确免费（算得出的 0）照常给 0
        const pending = d && Number.isFinite(d.owed) && paidCount !== null ? d.owed : null;
        if (pending === null) paidCount = null;
        const status: PluginCollectionStatus =
          m.left && m.left <= today ? 'left' : m.exempt ? 'exempt' : !d || d.periodsOwed > 0 || pending === null ? 'owed' : 'settled';
        rows.push({
          subscriptionId: s.id,
          memberId: m.id,
          ...opt('personId', m.personId),
          name: m.name,
          status,
          currency: d?.currency ?? collect,
          pendingAmount: pending,
          paidCount,
        });
      }
    }
    out.shareCollections = rows;
  }
  return out;
}
