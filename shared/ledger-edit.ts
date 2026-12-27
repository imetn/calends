import { validatePeopleAvatars } from './avatar.ts';
import { CURRENCY_CODE, newShapeError } from './billing.ts';
// Ledger references and non-secret settings. Pure functions; no storage or platform APIs.
import { categoryList, cleanCategories, renameInSubs, type Category } from './categories.ts';
import { mergePeople, refsFor, syncPerson } from './people.ts';
import {
  channelsOf,
  DEFAULT_SETTINGS,
  type AppState,
  type Payment,
  type PaymentMethod,
  type Person,
  type Phase,
  type Settings,
  type Subscription,
} from './types.ts';
import { PREF_KEYS, mergePrefs } from './prefs.ts';
import { isLocale, t } from './i18n.ts';
import { clearable, objectSchema, textSchema, daySchema, nullable } from './tool-schema.ts';
import {
  canHaveDefaultFunding,
  channelsDefaultingTo,
  chargeOverride,
  chargeOverrideError,
  compactRouteHistory,
  defaultFundingError,
  isWalletContainerKind,
  layerError,
  normalizeRoute,
  parentIdError,
  paymentRouteAt,
  resolveChargeRoute,
  routeHops,
  routeUsesMethod,
  sameRoute,
  subPocketsOf,
  type PaymentRoute,
} from './payment-chain.ts';
import { PUBLIC_TITLE_MAX, validPublicAvatar, validPublicPage } from './public-layout.ts';

const START_PAGE_PATHS = ['overview', 'list', 'calendar', 'report', 'wallet', 'family', 'behalf', 'assistant', 'connect'];

export const METHOD_FIELDS = objectSchema({
  name: textSchema,
  kind: {
    type: 'string',
    enum: ['debit', 'credit', 'alipay', 'wechat', 'paypal', 'applepay', 'appstore', 'googleplay', 'giftcard', 'prepaid', 'phone', 'crypto', 'other'],
  },
  currency: textSchema,
  balance: nullable({ type: 'number' }),
  balanceAsOf: nullable(daySchema),
  balanceExpires: nullable(daySchema),
  ...Object.fromEntries(['last4', 'color', 'region', 'notes', 'brand', 'logo', 'bank', 'phone', 'url'].map((k) => [k, nullable(textSchema)])),
  network: nullable({ type: 'string', enum: ['visa', 'mastercard', 'unionpay', 'jcb', 'american-express', 'discover', 'diners', 'maestro'] }),
  logoWide: { type: 'boolean' },
  order: { type: 'integer', minimum: 0 },
  lowRunwayDays: nullable({ type: 'number', minimum: 0 }),
  cashback: nullable({ type: 'number', minimum: 0 }),
  parentId: {
    ...nullable(textSchema),
    description: 'Parent container wallet id for an internal sub-pocket (e.g. WeChat Balance / Mini Fund / Fenfu under WeChat Pay); null detaches.',
  },
  poolRole: {
    ...nullable({ type: 'string', enum: ['stored', 'credit'] }),
    description:
      "Pool role: 'stored' tracks balance runway (cash / money-market / gift card); 'credit' tracks monthly bill pressure (credit card / Huabei / Fenfu).",
  },
  defaultFundingId: {
    ...nullable(textSchema),
    description:
      'Default next-hop funding source id for a channel or sub-pocket (e.g. App Store -> WeChat, or WeChat Balance -> Mini Fund -> Bank Card); null clears.',
  },
  balanceShortfallMode: {
    ...nullable({ type: 'string', enum: ['split', 'whole'] }),
    description:
      "When a channel/sub-pocket with both balance and a fallback cannot cover a charge: 'split' (default) drains balance then bills remainder to fallback; 'whole' skips balance and bills the full charge to fallback.",
  },
});
export const TOP_UP_FIELDS = objectSchema({
  date: daySchema,
  amount: { type: 'number', minimum: 0 },
  cost: nullable({ type: 'number', minimum: 0 }),
  costCurrency: nullable(textSchema),
  note: nullable(textSchema),
});
export const SETTINGS_FIELDS = objectSchema({
  baseCurrency: textSchema,
  collectCurrency: nullable(textSchema),
  defaultMethodId: nullable(textSchema),
  signedAmounts: { type: 'boolean' },
  gainColor: { type: 'string', enum: ['green', 'red'] },
  remindDays: {
    type: 'integer',
    minimum: -1,
    maximum: 365,
    description: 'Default reminder lead days; -1 disables reminders for subscriptions without their own.',
  },
  notifyHour: { type: 'integer', minimum: 0, maximum: 23 },
  timezone: textSchema,
  publicView: { type: 'boolean' },
  publicHidden: nullable({ type: 'array', items: textSchema }),
  monthlyDigest: { type: 'boolean' },
  displayName: textSchema,
  avatar: nullable(textSchema),
  publicTitle: nullable(textSchema),
  sidebarUpcoming: { type: 'boolean' },
  upcomingDays: { type: 'integer', minimum: 0 },
  hiddenNav: nullable({ type: 'array', items: textSchema }),
  navOrder: nullable({ type: 'array', items: textSchema }),
  startPage: clearable({
    type: 'string',
    enum: START_PAGE_PATHS,
    description:
      'Startup route: use list for Subscriptions, report for Reports, family for Shared plans, behalf for Paid for others. Empty/null resets to Overview.',
  }),
  weekStart: { type: 'integer', enum: [0, 1] },
  language: nullable(textSchema),
});
export const PREF_FIELDS = objectSchema(Object.fromEntries(PREF_KEYS.map((k) => [k, nullable(textSchema)])));
export const excludedAccess =
  'Never exposes or changes authentication, passwords, Passkeys, sessions, MCP tokens, backup/restore/reset/migration, whole-ledger deletion, or outbound notification credentials. Channel access is limited to existing channel enable switches; no config/address/secret fields.';

export function applyFields<T extends object>(current: T, patch: Record<string, unknown>): T {
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as T;
}
export const referenceSummary = (subs: Subscription[]) => subs.map((s) => ({ id: s.id, name: s.name }));
export function requireMigration(references: unknown[], into: string | undefined): void {
  if (references.length && !into) throw new Error(t('mcp.error.references', { references: JSON.stringify(references) }));
}
/** 一笔扣款引用到的支付方式：单独记的、中间转发通道、最终资金池与拆分来源 */
const payMethodIds = (x: Payment) =>
  [x.methodId, x.viaMethodId, x.fundingMethodId, ...(x.funding ?? []).map((f) => f?.methodId)].filter((m): m is string => !!m);
const usesMethod = (x: Payment, id: string) => payMethodIds(x).includes(id);

type RoutedSpan = Pick<Phase, 'start' | 'methodId' | 'viaMethodId' | 'fundingMethodId' | 'paymentHistory'>;

export function methodReferences(st: AppState, id: string) {
  return [
    ...st.subscriptions.flatMap((s) => [
      ...(s.methodId === id ? [{ subscription: s.id, name: s.name, kind: 'subscription' }] : []),
      ...(s.viaMethodId === id ? [{ subscription: s.id, name: s.name, kind: 'via' }] : []),
      ...(s.fundingMethodId === id ? [{ subscription: s.id, name: s.name, kind: 'funding' }] : []),
      ...(s.phases ?? [])
        .filter((p) => p.methodId === id || p.viaMethodId === id || p.fundingMethodId === id)
        .map((p) => ({
          subscription: s.id,
          name: s.name,
          kind: p.methodId === id ? 'phase' : p.viaMethodId === id ? 'via' : 'funding',
          start: p.start,
          payments: p.payments?.length ?? 0,
        })),
      ...[s, ...(s.phases ?? [])].flatMap((p) =>
        (p.paymentHistory ?? [])
          .filter((h) => h.methodId === id || h.viaMethodId === id || h.fundingMethodId === id)
          .map((h) => ({ subscription: s.id, name: s.name, kind: 'payment_history', from: h.from })),
      ),
      // 单笔扣款单独记的支付方式也算引用：删卡时一起迁移，不留下指向已删卡的记录
      ...[s, ...(s.phases ?? [])].flatMap((p) =>
        (p.payments ?? []).filter((x) => usesMethod(x, id)).map((x) => ({ subscription: s.id, name: s.name, kind: 'payment', date: x.date })),
      ),
    ]),
    ...channelsDefaultingTo(st.methods, id).map((m) => ({ method: m.id, name: m.name, kind: 'default_funding' })),
    ...subPocketsOf(st.methods, id).map((m) => ({ method: m.id, name: m.name, kind: 'sub_pocket' })),
    ...(st.settings.defaultMethodId === id ? [{ kind: 'default_method' }] : []),
  ];
}
/**
 * 删除支付方式：所有层级的引用（订阅、阶段、中间通道、最终资金池、路由历史、单笔扣款、拆分来源、通道默认卡、子资金池、默认支付方式）一起处理。
 * into 为另一张卡的 id 时迁过去；into === null 表示清空引用（仅网页删卡用，MCP 只给迁移）；
 * 省略时有引用就拒绝。清空时 3 跳链路自动降级为合法的 2 跳或 1 跳，子池解除归属不丢数据。
 */
export function deleteMethodData(st: AppState, id: string, into?: string | null) {
  const references = methodReferences(st, id);
  if (into === id || (into && !st.methods.some((m) => m.id === into))) throw new Error(t('mcp.error.invalidTarget'));
  if (into !== null) requireMigration(references, into);
  const target = into ?? undefined;
  const uses = (pays?: Payment[]) => pays?.some((x) => usesMethod(x, id));
  const to = (m: string | undefined) => (m === id ? target : m);
  const usesHistory = (hist?: Subscription['paymentHistory']) => hist?.some((h) => h.methodId === id || h.viaMethodId === id || h.fundingMethodId === id);
  const heir = target ? st.methods.find((m) => m.id === target) : undefined;
  // 银行卡这类账户自己出钱：被删账户后面的来源（零钱等）不再接在它后面，路径到它为止
  const heirPays = !!heir && !canHaveDefaultFunding(heir.parentId === id ? { ...heir, parentId: undefined } : heir);
  /** 整条路径换掉这个账户；没经过它的原样返回 */
  const swapRoute = (r: PaymentRoute): PaymentRoute => {
    const swapped = normalizeRoute({ methodId: to(r.methodId), viaMethodId: to(r.viaMethodId), fundingMethodId: to(r.fundingMethodId) });
    if (!heirPays || !routeUsesMethod(r, id)) return swapped;
    const [methodId, ...behind] = routeHops(swapped);
    if (methodId === target) return normalizeRoute({ methodId });
    return behind[0] === target ? normalizeRoute({ methodId, fundingMethodId: target }) : swapped;
  };
  const remapRoute = (r: { methodId?: string; viaMethodId?: string; fundingMethodId?: string }, phaseFallbackMethod?: string) => {
    const methodId = r.methodId === id ? target : r.methodId;
    const effMethod = methodId ?? phaseFallbackMethod;
    const clean = r.methodId ? swapRoute(r) : normalizeRoute({ methodId: effMethod, viaMethodId: to(r.viaMethodId), fundingMethodId: to(r.fundingMethodId) });
    return {
      methodId,
      viaMethodId: clean.viaMethodId,
      fundingMethodId: clean.fundingMethodId,
    };
  };
  const moveHistory = (hist?: Subscription['paymentHistory']) =>
    compactRouteHistory(
      hist?.map((h) => {
        const next = remapRoute(h);
        return {
          from: h.from,
          ...(next.methodId ? { methodId: next.methodId } : {}),
          ...(next.viaMethodId ? { viaMethodId: next.viaMethodId } : {}),
          ...(next.fundingMethodId ? { fundingMethodId: next.fundingMethodId } : {}),
        };
      }),
    );
  // 拆分付款里的来源一起迁移；迁到同一笔里已有的来源时合并成一份
  const moveFunding = (parts: NonNullable<Payment['funding']>, to: string) => {
    const merged = new Map<string, number>();
    for (const f of parts) {
      const key = f.methodId === id ? to : f.methodId;
      merged.set(key, (merged.get(key) ?? 0) + f.amount);
    }
    return [...merged].map(([methodId, amount]) => ({ methodId, amount: Math.round(amount * 100) / 100 }));
  };
  /** 单笔付款：before、after 是它所在阶段迁移前后的样子。迁移后读回来的路径必须是原来那条换掉这张卡，不能落到阶段的默认来源上 */
  const move = (pays: Payment[] | undefined, before: RoutedSpan, after: RoutedSpan) =>
    pays?.map((x): Payment => {
      const base = paymentRouteAt(after, x.date);
      const write = (route: PaymentRoute): Payment => ({
        ...x,
        funding: undefined,
        methodId: undefined,
        viaMethodId: undefined,
        fundingMethodId: undefined,
        ...chargeOverride(base, route),
      });
      if (x.funding?.length) {
        if (!x.funding.some((f) => f.methodId === id)) return x;
        if (!target) return { ...x, funding: undefined };
        const funding = moveFunding(x.funding, target);
        // 合并后只剩一个来源：不再算拆分，记成这一笔单独的支付方式
        return funding.length > 1 ? { ...x, funding } : write({ methodId: funding[0].methodId });
      }
      if (!x.methodId && !x.viaMethodId && !x.fundingMethodId) return x;
      const moved: Payment = { ...x, methodId: to(x.methodId), viaMethodId: to(x.viaMethodId), fundingMethodId: to(x.fundingMethodId) };
      // 入口被清空：这一笔跟回所在阶段，只留下仍然成立的下游
      if (x.methodId && !moved.methodId) {
        const rest = remapRoute(x, base.methodId);
        return { ...moved, viaMethodId: rest.viaMethodId, fundingMethodId: rest.fundingMethodId };
      }
      const was = resolveChargeRoute(before, x.date, x);
      const want = swapRoute(was);
      if (!usesMethod(x, id) && sameRoute(resolveChargeRoute(after, x.date, x), want)) return x;
      // 原来就写明由入口自己付的保留原样；其余写成最少的字段，不添多余的自指
      const own = !!x.methodId && x.fundingMethodId === x.methodId;
      const plain = own || (moved.fundingMethodId !== (moved.methodId ?? base.methodId) && !chargeOverrideError(base, moved));
      return plain && sameRoute(resolveChargeRoute(after, x.date, moved), want) ? moved : write(want);
    });
  const subscriptions = st.subscriptions
    .filter(
      (s) =>
        s.methodId === id ||
        s.viaMethodId === id ||
        s.fundingMethodId === id ||
        usesHistory(s.paymentHistory) ||
        uses(s.payments) ||
        s.phases?.some((p) => p.methodId === id || p.viaMethodId === id || p.fundingMethodId === id || usesHistory(p.paymentHistory) || uses(p.payments)),
    )
    .map((s) => {
      const span = <T extends RoutedSpan & Pick<Subscription, 'payments'>>(x: T): T => {
        const moved = { ...x, ...remapRoute(x), paymentHistory: moveHistory(x.paymentHistory) };
        return { ...moved, payments: move(x.payments, x, moved) };
      };
      return { ...span(s), phases: s.phases?.map(span) };
    });
  // 默认资金卡指向此卡的通道/子池，以及归属此母钱包的子资金池：统一迁移或清空，不留悬空引用
  const surviving = st.methods.filter((m) => m.id !== id);
  const touchedMethods = new Map<string, PaymentMethod>();
  for (const m of channelsDefaultingTo(st.methods, id)) {
    const next = { ...m, defaultFundingId: target };
    if (!target || defaultFundingError(surviving, next)) delete next.defaultFundingId;
    touchedMethods.set(m.id, next);
  }
  const targetObj = target ? surviving.find((m) => m.id === target) : undefined;
  for (const child of subPocketsOf(st.methods, id)) {
    const base = touchedMethods.get(child.id) ?? { ...child };
    // 只有微信、支付宝这类钱包能装子余额；迁到银行卡时它们变成独立账户
    const nextParent = targetObj && !targetObj.parentId && targetObj.id !== child.id && isWalletContainerKind(targetObj.kind) ? targetObj.id : undefined;
    if (nextParent) base.parentId = nextParent;
    else delete base.parentId;
    if (base.defaultFundingId && defaultFundingError(surviving, base)) delete base.defaultFundingId;
    // 独立后自己就是出钱的账户，不能再带「平时的来源」和「余额不够时怎么办」，否则以后每次保存都通不过校验
    if (!canHaveDefaultFunding(base)) {
      delete base.defaultFundingId;
      delete base.balanceShortfallMode;
    }
    touchedMethods.set(child.id, base);
  }
  return {
    references,
    subscriptions,
    methods: [...touchedMethods.values()],
    settings: st.settings.defaultMethodId === id ? { ...st.settings, defaultMethodId: target } : st.settings,
  };
}
/** 删除订阅时一并去掉它在公开页隐藏列表里的 id（网页删订阅与 MCP delete_subscription 共用） */
export function deleteSubscriptionSettings(settings: Settings, id: string): Settings {
  return settings.publicHidden?.includes(id) ? { ...settings, publicHidden: settings.publicHidden.filter((x) => x !== id) } : settings;
}
/**
 * 去掉设置里已失效的引用：公开页隐藏列表中不存在的订阅、已删除的默认支付方式。
 * 旧版网页删除不清这些引用；读取时在内存里剔除，下次保存设置时自然写回干净的值，不做批量迁移。
 */
export function pruneSettingsRefs(settings: Settings, subs: Pick<Subscription, 'id'>[], methods: Pick<PaymentMethod, 'id'>[]): Settings {
  const hidden = settings.publicHidden?.filter((id) => subs.some((s) => s.id === id));
  const staleHidden = hidden && hidden.length !== settings.publicHidden!.length;
  const staleDefault = !!settings.defaultMethodId && !methods.some((m) => m.id === settings.defaultMethodId);
  if (!staleHidden && !staleDefault) return settings;
  const next = { ...settings, ...(staleHidden ? { publicHidden: hidden } : {}) };
  if (staleDefault) delete next.defaultMethodId;
  return next;
}
export function categoryEdit(st: AppState, action: string, ref: string | undefined, patch: Partial<Category>, into?: string, order?: string[]) {
  let categories = categoryList(st.settings, st.subscriptions);
  const old = categories.find((c) => c.name === ref);
  if (action !== 'create' && action !== 'reorder' && !old) throw new Error(t('mcp.error.invalidTarget'));
  const references = referenceSummary(st.subscriptions.filter((s) => s.category === ref));
  const renames: Record<string, string> = Object.create(null);
  if (action === 'reorder') {
    if (!order || order.length !== categories.length || new Set(order).size !== categories.length || order.some((n) => !categories.some((c) => c.name === n)))
      throw new Error(t('mcp.error.invalidTarget'));
    categories = order.map((n) => categories.find((c) => c.name === n)!);
  } else if (action === 'delete') {
    if (into === ref || (into && !categories.some((c) => c.name === into))) throw new Error(t('mcp.error.invalidTarget'));
    requireMigration(references, into);
    categories = categories.filter((c) => c !== old);
    if (into && ref) renames[ref] = into;
  } else {
    const next = applyFields(old ?? {}, patch) as Category;
    if (action === 'create') categories = [...categories, next];
    else {
      categories = categories.map((c) => (c === old ? next : c));
      if (next.name !== ref) renames[ref!] = next.name;
    }
  }
  const cleaned = cleanCategories(categories);
  if ('error' in cleaned) throw new Error(cleaned.error);
  return { categories: cleaned.list, subscriptions: renameInSubs(st.subscriptions, renames), references };
}
export function personReferences(st: AppState, id: string) {
  return refsFor(st.subscriptions, id).map((r) => ({
    subscription: r.sub.id,
    name: r.sub.name,
    kind: r.kind,
    ...(r.kind === 'member' ? { member: r.member.id } : {}),
  }));
}
export function personEdit(st: AppState, person: Person, deleting: boolean, into?: string) {
  const references = personReferences(st, person.id);
  if (deleting) {
    if (into === person.id || (into && !(st.people ?? []).some((p) => p.id === into))) throw new Error(t('mcp.error.invalidTarget'));
    requireMigration(references, into);
    const result = into
      ? mergePeople(st.people ?? [], st.subscriptions, person.id, into)
      : { people: (st.people ?? []).filter((p) => p.id !== person.id), subs: [] };
    return { people: result.people, subscriptions: result.subs, references };
  }
  if (!person.name.trim()) throw new Error(t('mcp.error.invalidInput', { field: 'name' }));
  const people = [...(st.people ?? []).filter((p) => p.id !== person.id), person];
  validatePeopleAvatars(people);
  return { people, subscriptions: syncPerson(st.subscriptions, person), references };
}
export function validateCurrency(st: Pick<AppState, 'fx'>, code: string): void {
  if (!CURRENCY_CODE.test(code) || !(st.fx.rates[code] > 0)) throw new Error(t('mcp.error.unsupportedCurrency', { code }));
}
/**
 * 新绑的来源要在前面的层。只用在新建绑定的入口（MCP 与助手；网页的选项本来就只列前面层）：
 * 导入、恢复备份和同步搬的是已有数据，分层以前绑下的照原样保留，不走这里。
 */
export function validateBinding(methods: readonly PaymentMethod[], m: PaymentMethod, prev?: PaymentMethod): void {
  if (!m.defaultFundingId || (m.defaultFundingId === prev?.defaultFundingId && m.kind === prev?.kind && m.parentId === prev?.parentId)) return;
  const source = methods.find((x) => x.id === m.defaultFundingId);
  if (source && layerError(source, m)) throw new Error(t('mcp.error.invalidInput', { field: 'defaultFundingId' }));
}
export function validateMethod(st: Pick<AppState, 'fx'> & Partial<Pick<AppState, 'methods'>>, m: PaymentMethod, prev?: PaymentMethod): void {
  if (!m.name?.trim()) throw new Error(t('mcp.error.invalidInput', { field: 'name' }));
  validateCurrency(st, m.currency);
  if (m.poolRole != null && m.poolRole !== 'stored' && m.poolRole !== 'credit') {
    throw new Error(t('mcp.error.invalidInput', { field: 'poolRole' }));
  }
  if (m.parentId && m.parentId !== prev?.parentId) {
    if (st.methods && parentIdError(st.methods, m)) {
      throw new Error(t('mcp.error.invalidInput', { field: 'parentId' }));
    }
  }
  if (m.balanceShortfallMode != null) {
    if (!canHaveDefaultFunding(m) || (m.balanceShortfallMode !== 'split' && m.balanceShortfallMode !== 'whole')) {
      throw new Error(t('mcp.error.invalidInput', { field: 'balanceShortfallMode' }));
    }
  }
  if (m.defaultFundingId && (m.defaultFundingId !== prev?.defaultFundingId || m.kind !== prev?.kind || m.parentId !== prev?.parentId)) {
    if (!canHaveDefaultFunding(m) || (st.methods && defaultFundingError(st.methods, m))) {
      throw new Error(t('mcp.error.invalidInput', { field: 'defaultFundingId' }));
    }
  }
}
export function safeSettings(st: AppState) {
  return {
    settings: Object.fromEntries(
      Object.keys(SETTINGS_FIELDS.properties!)
        .filter((k) => k in st.settings)
        .map((k) => [k, st.settings[k as keyof Settings]]),
    ),
    channels: channelsOf(st.settings).map((c) => ({ id: c.id, kind: c.kind, name: c.name, enabled: c.enabled })),
    prefs: Object.fromEntries(PREF_KEYS.filter((k) => st.prefs?.[k] !== undefined).map((k) => [k, st.prefs![k]])),
  };
}
/**
 * 设置写入的共用校验（网页 PUT /api/settings 与 MCP update_settings）：只校验相对 prev 改动过的字段，
 * 已存的旧值即使不再合法也不拦，避免一处历史脏数据让所有设置都存不了。公开页隐藏列表只校验新加的 id。
 */
export function checkSettings(st: Pick<AppState, 'fx' | 'methods' | 'subscriptions'>, prev: Settings, next: Settings): void {
  const changed = (k: keyof Settings) => JSON.stringify(prev[k]) !== JSON.stringify(next[k]);
  if (changed('baseCurrency')) validateCurrency(st, next.baseCurrency);
  if (next.collectCurrency && changed('collectCurrency')) validateCurrency(st, next.collectCurrency);
  if (next.defaultMethodId && changed('defaultMethodId') && !st.methods.some((m) => m.id === next.defaultMethodId))
    throw new Error(t('mcp.error.invalidTarget'));
  if (changed('timezone'))
    try {
      new Intl.DateTimeFormat('en', { timeZone: next.timezone }).format();
    } catch {
      throw new Error(t('mcp.error.invalidInput', { field: 'timezone' }));
    }
  if (next.language && changed('language') && !isLocale(next.language)) throw new Error(t('mcp.error.invalidInput', { field: 'language' }));
  if (next.gainColor !== undefined && changed('gainColor') && next.gainColor !== 'green' && next.gainColor !== 'red')
    throw new Error(t('mcp.error.invalidInput', { field: 'gainColor' }));
  if (next.startPage && changed('startPage') && !START_PAGE_PATHS.includes(next.startPage))
    throw new Error(t('mcp.error.invalidInput', { field: 'startPage' }));
  const added = next.publicHidden?.filter((id) => !prev.publicHidden?.includes(id)) ?? [];
  if (added.some((id) => !st.subscriptions.some((s) => s.id === id))) throw new Error(t('mcp.error.invalidTarget'));
  if (next.avatar && changed('avatar') && (!/^(https?:\/\/|data:image\/(png|jpeg|webp|gif|svg\+xml);base64,)/.test(next.avatar) || next.avatar.length > 300000))
    throw new Error(t('server.invalidAvatar'));
  if (next.publicTitle != null && changed('publicTitle') && (typeof next.publicTitle !== 'string' || next.publicTitle.length > PUBLIC_TITLE_MAX))
    throw new Error(t('mcp.error.invalidInput', { field: 'publicTitle' }));
  if (next.publicPage && changed('publicPage') && !validPublicAvatar(next.publicPage.avatar)) throw new Error(t('server.invalidAvatar'));
  if (next.publicPage && changed('publicPage') && !validPublicPage(next.publicPage)) throw new Error(t('mcp.error.invalidInput', { field: 'publicPage' }));
}
export function settingsEdit(
  st: AppState,
  patch: Record<string, unknown>,
  switches: Array<{ id: string; enabled: boolean }> = [],
  prefs: Record<string, string | null> = {},
) {
  const prev = { ...DEFAULT_SETTINGS, ...st.settings };
  // startPage 的空串与 null 一样删除该键（回到概览），不把 "" 存进设置
  const normalized = patch.startPage === '' ? { ...patch, startPage: null } : patch;
  const patched = { ...DEFAULT_SETTINGS, ...applyFields(st.settings, normalized) };
  // 先校验本次改动（新加的非法值报错），再剔除早已失效的旧引用
  checkSettings(st, prev, patched);
  const settings = pruneSettingsRefs(patched, st.subscriptions, st.methods);
  if (switches.length) {
    const channels = channelsOf(settings);
    if (new Set(switches.map((x) => x.id)).size !== switches.length || switches.some((x) => !channels.some((c) => c.id === x.id)))
      throw new Error(t('mcp.error.invalidTarget'));
    settings.channels = channels.map((c) => ({ ...c, enabled: switches.find((x) => x.id === c.id)?.enabled ?? c.enabled }));
  }
  return { settings, prefs: mergePrefs(st.prefs ?? {}, prefs) };
}

/** 一条订阅里引用到的所有支付方式：顶层、各阶段、中间转发通道、最终资金池、路由历史、单笔与拆分来源 */
export function methodIdsOf(s: Subscription | undefined): string[] {
  const ids = new Set<string>();
  for (const p of s ? [s, ...(s.phases ?? [])] : []) {
    if (p.methodId) ids.add(p.methodId);
    if (p.viaMethodId) ids.add(p.viaMethodId);
    if (p.fundingMethodId) ids.add(p.fundingMethodId);
    for (const h of p.paymentHistory ?? []) {
      if (h.methodId) ids.add(h.methodId);
      if (h.viaMethodId) ids.add(h.viaMethodId);
      if (h.fundingMethodId) ids.add(h.fundingMethodId);
    }
    for (const pay of p.payments ?? []) for (const m of payMethodIds(pay)) ids.add(m);
  }
  return [...ids];
}
const currenciesOf = (s: Subscription | undefined) => (s ? [s.currency, ...(s.phases ?? []).map((p) => p.currency)] : []);
/**
 * 整条订阅写入的引用校验（网页 PUT /api/subscriptions、MCP save_subscription 与其余订阅写工具共用）：
 * 新写入的支付方式必须存在，新写入的币种必须有汇率。previous 里本来就有的值放行（删卡遗留、汇率表变化），
 * 这样未改动的历史记录仍能保存，只拒绝本次新引入的非法值。字段格式（各阶段的日期、价格、币种、周期等）同样按此放行旧值，见 newShapeError。
 */
export function subRefsError(st: Pick<AppState, 'fx' | 'methods'>, previous: Subscription | undefined, next: Subscription): string | undefined {
  const shape = newShapeError(previous, next);
  if (shape) return shape;
  const knownMethods = new Set(methodIdsOf(previous));
  for (const id of methodIdsOf(next))
    if (!knownMethods.has(id) && !st.methods.some((m) => m.id === id))
      return t('mcp.error.noMethod', { q: id, list: st.methods.map((m) => t('mcp.item', { name: m.name, id: m.id })).join(t('mcp.sep')) });
  const knownCurrencies = new Set(currenciesOf(previous));
  for (const code of currenciesOf(next))
    if (!knownCurrencies.has(code))
      try {
        validateCurrency(st, code);
      } catch (e) {
        return (e as Error).message;
      }
  return undefined;
}

// Replace/delete one indexed record, with optional optimistic snapshot protection.
export function editRecord<T>(records: T[], index: number, replacement: T | undefined, expected?: T): T[] {
  if (!Number.isInteger(index) || index < 0 || index >= records.length) throw new Error(t('mcp.error.invalidTarget'));
  if (expected !== undefined && JSON.stringify(expected) !== JSON.stringify(records[index])) throw new Error(t('mcp.error.staleRecord'));
  return records.flatMap((x, i) => (i === index ? (replacement === undefined ? [] : [replacement]) : [x]));
}

/**
 * 只把这次表单里真正改动的字段合并到最新数据上：
 * 打开表单期间别处（另一个标签页、同步脚本）改过的其他字段不会被旧数据覆盖。
 */
export function mergeEdits<T extends { id: string }>(original: T, edited: T, latest: T | undefined): T {
  // 打开表单期间在别处被删掉了：不按旧表单把它写回来
  if (!latest) throw new Error(t('ui.error.deletedElsewhere'));
  const out: Record<string, unknown> = { ...latest };
  const keys = new Set([...Object.keys(original), ...Object.keys(edited)]);
  for (const k of keys) {
    const a = (original as Record<string, unknown>)[k];
    const b = (edited as Record<string, unknown>)[k];
    if (JSON.stringify(a) !== JSON.stringify(b)) out[k] = b;
  }
  return out as T;
}
