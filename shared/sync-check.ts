import type { AppState, PaymentMethod, Subscription } from './types.ts';
import { walletCashRows } from './billing.ts';
import { sha256Bytes } from './sha256.ts';
import { rateOn } from './fx.ts';
// App 同步协议（v1）的常量与纯函数：协议版本、设置白名单、补丁字段表、规范化。服务器与客户端共用，见 docs/sync-api.md。

/** 协议版本：只增可选字段不升；与备份格式版本无关 */
export const SYNC_PROTOCOL = 1;
export const MIN_CLIENT_PROTOCOL = 1;
/** 一个请求最多带的操作数 */
export const MAX_MUTATIONS = 300;
/** 一页对象的大致字节上限；单条超限时单独成页 */
export const PAGE_BYTES = 2 * 1024 * 1024;

/**
 * 同步的设置字段；其余字段（渠道凭据、公开页、导航、语言等）只留在各自一端。
 * 服务器下发前按它投影，写入时只覆盖这些字段、原地保留私有字段。
 */
export const SYNC_SETTINGS: readonly string[] = [
  'baseCurrency',
  'collectCurrency',
  'defaultMethodId',
  'categories',
  'signedAmounts',
  'gainColor',
  'weekStart',
  'timezone',
  'remindDays',
  'notifyHour',
  'monthlyDigest',
  'displayName',
  'avatar',
  'publicHidden',
];
const SYNC_SETTINGS_SET = new Set(SYNC_SETTINGS);
export const isSyncedSetting = (k: string) => SYNC_SETTINGS_SET.has(k);

/** 设置的同步视图：只留白名单字段；投影为空返回 undefined（视为不存在） */
export function projectSettings(settings: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!settings) return undefined;
  const out = Object.fromEntries(Object.entries(settings).filter(([k]) => SYNC_SETTINGS_SET.has(k)));
  return Object.keys(out).length ? out : undefined;
}

/**
 * patch@1 允许直接改的顶层字段 → 服务器上执行它的工具参数名。
 * 付款、阶段、价格、周期、状态、余额、充值等牵动派生值的字段必须走意图（工具重算）。
 */
export const PATCH_FIELDS = {
  sub: {
    name: 'name',
    icon: 'icon',
    url: 'url',
    manageUrl: 'manage_url',
    category: 'category',
    tags: 'tags',
    methodId: 'method',
    region: 'region',
    remindDays: 'remind_days',
    showOnPublic: 'show_on_public',
    account: 'account',
    notes: 'notes',
    expires: 'expires',
    trialEnd: 'trial_end',
    chargeLeadDays: 'chargeLeadDays',
    cancelLeadDays: 'cancelLeadDays',
  },
  method: {
    name: 'name',
    color: 'color',
    region: 'region',
    notes: 'notes',
    lowRunwayDays: 'lowRunwayDays',
    brand: 'brand',
    logo: 'logo',
    logoWide: 'logoWide',
    order: 'order',
    bank: 'bank',
    network: 'network',
    phone: 'phone',
    url: 'url',
    balanceExpires: 'balanceExpires',
    fallbackMethodId: 'fallbackMethodId',
    fee: 'fee',
    points: 'points',
  },
} as const satisfies Record<string, Record<string, string>>;

/** 键排序后的 JSON：两端比较内容、计算 replace 期望哈希都用它 */
export function canonicalJson(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x)
              .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
              .sort()
              .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
          )
        : x;
  return JSON.stringify(sort(v) ?? null);
}

/** replace@1 的期望哈希：规范化 JSON 的 SHA-256（十六进制） */
export async function contentHash(v: unknown): Promise<string> {
  return sha256Bytes(new TextEncoder().encode(canonicalJson(v)));
}

/** 对象键：sub/<id>、method/<id>、kv/settings、kv/people、fx/<date> */
export type SyncKind = 'sub' | 'method' | 'kv' | 'fx';
export function splitKey(key: string): { kind: SyncKind; id: string } | undefined {
  const i = key.indexOf('/');
  if (i < 1) return undefined;
  const kind = key.slice(0, i);
  const id = key.slice(i + 1);
  if (!id || !['sub', 'method', 'kv', 'fx'].includes(kind)) return undefined;
  if (kind === 'kv' && id !== 'settings' && id !== 'people') return undefined;
  return { kind: kind as SyncKind, id };
}

export type RejectCode = 'target_deleted' | 'field_changed' | 'expect_failed' | 'id_conflict' | 'invalid';

export type SyncViewId = string;
export interface LedgerCapabilities {
  readonly schema: readonly string[];
  readonly compute: readonly string[];
  readonly protocol: readonly string[];
  readonly presentation: readonly string[];
}
export interface LedgerRequirements {
  readonly activeSchema: readonly string[];
  readonly requiresRead: readonly string[];
  readonly requiresCompute: readonly string[];
  readonly requiresWrite: readonly string[];
}
export interface FeatureRequirement {
  readonly server?: readonly string[];
  readonly engine?: readonly string[];
  readonly runtime?: readonly string[];
  readonly presentation?: readonly string[];
  readonly ops?: readonly string[];
}
export const EMPTY_CAPABILITIES: LedgerCapabilities = { schema: [], compute: [], protocol: [], presentation: [] };
export const SERVER_CAPABILITIES: LedgerCapabilities = {
  schema: ['method.fallback.v1', 'method.fee.v1', 'method.points.v1'],
  compute: ['balance.book.v1', 'funding.resolve.v1'],
  protocol: ['projection.v1', 'method.topUp.v1', 'method.calibration.v1', 'method.delete.v1', 'tx.atomic.v1'],
  presentation: [],
};

export function parseCapabilities(raw: unknown): LedgerCapabilities {
  if (raw == null) return EMPTY_CAPABILITIES;
  const invalid = () => {
    throw Object.assign(new Error('invalid_capabilities'), { code: 'invalid_capabilities' });
  };
  if (typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const result = { ...EMPTY_CAPABILITIES };
  for (const [key, list] of Object.entries(raw)) {
    if (!Object.hasOwn(result, key) || !Array.isArray(list)) return invalid();
    const values = new Set<string>();
    for (const item of list) {
      if (typeof item !== 'string' || !item.trim() || values.has(item)) return invalid();
      values.add(item);
    }
    result[key as keyof LedgerCapabilities] = [...values];
  }
  return result;
}

export function supportsFeature(
  req: FeatureRequirement,
  ctx: Partial<Record<'server' | 'engine' | 'runtime' | 'presentation', LedgerCapabilities>> & { ops?: Record<string, [number, number]> },
): boolean {
  for (const layer of ['server', 'engine', 'runtime', 'presentation'] as const) {
    const caps = ctx[layer] ?? EMPTY_CAPABILITIES;
    if (req[layer]?.some((item) => !Object.values(caps).some((list) => list.includes(item)))) return false;
  }
  return (req.ops ?? []).every((op) => {
    const match = /^([a-z_]+)(?:@(\d+))?$/.exec(op);
    const range = match && ctx.ops?.[match[1]];
    const version = Number(match?.[2] ?? 1);
    return !!range && range[0] <= version && version <= range[1];
  });
}

export function computeViewId(caps: LedgerCapabilities, activeSchema: readonly string[]): SyncViewId {
  const visible = [...new Set(activeSchema)].filter((x) => caps.schema.includes(x)).sort();
  return visible.length ? 'ledger.v1/' + visible.map(encodeURIComponent).join('/') : 'ledger.v1';
}

const ordered = <T>(items: T[]) =>
  items
    .map((item) => ({ item, key: canonicalJson(item) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((x) => x.item);

// Count references, not array positions. A new or reordered payment must not
// conceal a missing occurrence on another date, in another phase or of another amount.
function methodHistory(sub: Subscription) {
  type Counts = Map<string, number>;
  const byMethod = new Map<string, { defaults: Counts; payments: Counts; funding: Counts }>();
  function refs(id: string) {
    let entry = byMethod.get(id);
    if (!entry) {
      entry = { defaults: new Map(), payments: new Map(), funding: new Map() };
      byMethod.set(id, entry);
    }
    return entry;
  }
  function add(counts: Counts, key: string) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const part of [sub, ...(sub.phases ?? [])]) {
    const phase = part === sub ? '' : part.start;
    if (part.methodId) add(refs(part.methodId).defaults, phase);
    for (const payment of part.payments ?? []) {
      const row = [phase, payment.date, payment.serviceDate, payment.kind, payment.amount];
      const methodId = payment.funding?.length ? undefined : (payment.methodId ?? part.methodId);
      if (methodId) add(refs(methodId).payments, canonicalJson(row));
      for (const f of payment.funding ?? []) add(refs(f.methodId).funding, canonicalJson([...row, f.amount]));
    }
  }
  return byMethod;
}

const lostRef = (old: Map<string, number>, current?: Map<string, number>) => [...old].some(([key, count]) => (current?.get(key) ?? 0) < count);

export function unboundMethodsBetween(
  beforeSub: Subscription | undefined,
  afterSub: Subscription | undefined,
  beforeDefault?: unknown,
  afterDefault?: unknown,
): string[] {
  const lost = new Set<string>();
  if (beforeSub && !afterSub) for (const id of methodHistory(beforeSub).keys()) lost.add(id);
  if (beforeSub && afterSub) {
    const next = methodHistory(afterSub);
    for (const [id, old] of methodHistory(beforeSub)) {
      const current = next.get(id);
      if (lostRef(old.funding, current?.funding) || lostRef(old.payments, current?.payments) || lostRef(old.defaults, current?.defaults)) lost.add(id);
    }
  }
  if (typeof beforeDefault === 'string' && beforeDefault && afterDefault !== beforeDefault) lost.add(beforeDefault);
  return [...lost];
}

export function methodReferencesBasis(st: AppState, methodId: string) {
  const refs: unknown[] = st.methods.filter((m) => m.fallbackMethodId === methodId).map((m) => ({ via: m.id }));
  for (const sub of st.subscriptions) {
    for (const phase of [sub, ...(sub.phases ?? [])]) {
      const ref = { sub: sub.id, phase: phase === sub ? null : phase.start };
      if (phase.methodId === methodId) refs.push(ref);
      for (const p of phase.payments ?? []) {
        if (p.funding?.length ? p.funding.some((f) => f.methodId === methodId) : (p.methodId ?? phase.methodId) === methodId)
          refs.push({
            ...ref,
            date: p.date,
            amount: p.amount,
            currency: p.currency ?? phase.currency,
            kind: p.kind,
            methodId: p.methodId,
            settled: p.settled,
            funding: p.funding && ordered(p.funding),
          });
      }
    }
  }
  return { methodId, defaultMethod: st.settings.defaultMethodId === methodId, references: ordered(refs) };
}
export const methodReferencesHash = (st: AppState, id: string) => contentHash(methodReferencesBasis(st, id));

type Anchor = Pick<PaymentMethod, 'currency' | 'balance' | 'balanceAsOf' | 'balanceExpires'>;
const anchor = (m: Anchor | undefined) =>
  m ? { currency: m.currency, balance: m.balance ?? null, balanceAsOf: m.balanceAsOf ?? null, balanceExpires: m.balanceExpires ?? null } : null;
export const balanceAnchorHash = (method: Anchor | undefined) => contentHash(anchor(method));

export function balanceBasis(st: AppState, methodId: string, throughDay: string) {
  const method = st.methods.find((m) => m.id === methodId);
  const rows: unknown[] = [];
  if (method && method.balance != null) {
    const { charges } = walletCashRows(method, st, throughDay);
    for (const { c, share, partial } of charges) {
      if (c.date > throughDay) break;
      const entry = c.sub.proxy?.charged?.find((x) => x.charge === c.date);
      const proxy = !c.kind && entry?.amount != null ? { amount: entry.amount, currency: entry.currency ?? c.currency } : undefined;
      const from = (c.settled ?? proxy)?.currency ?? c.currency;
      const date = c.paidOn ?? c.date;
      const rate = (currency: string) =>
        rateOn(c.projected ? undefined : st.fxHistory, currency, date) ?? { rate: st.fx.rates[currency] ?? null, date: st.fx.fetchedAt?.slice(0, 10) ?? null };
      rows.push({
        sub: c.sub.id,
        phase: c.sub.start,
        date: c.date,
        paidOn: c.paidOn,
        kind: c.kind,
        amount: c.amount,
        currency: c.currency,
        share,
        ...(method.fee || method.fallbackMethodId || (c.sub.methodId !== method.id && !c.methodId && !c.funding) ? { via: c.sub.methodId, cost: partial } : {}),
        settled: c.settled,
        proxy,
        fx: from === method.currency ? null : [rate(from), rate(method.currency)],
      });
    }
  }
  return {
    methodId,
    anchor: anchor(method),
    ...(method?.fee || method?.fallbackMethodId ? { fee: method.fee, fallbackMethodId: method.fallbackMethodId } : {}),
    timezone: st.settings.timezone,
    throughDay,
    charges: ordered(rows),
  };
}
export const balanceBasisHash = (st: AppState, id: string, throughDay: string) => contentHash(balanceBasis(st, id, throughDay));

export const encodeRejectReason = (reason: string, message = '') => '[' + reason + ']' + (message ? ' ' + message : '');
export function parseRejectReason(detail: string): { reason?: string; detail: string } {
  const match = /^\[([a-z][a-z0-9_]*)\](?: |$)/.exec(detail);
  return match ? { reason: match[1], detail: detail.slice(match[0].length) } : { detail };
}
