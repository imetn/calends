import { paymentEstimate } from '../../shared/funding-resolve.ts';
import { retainExtensions } from '../../shared/sync-projection.ts';
import {
  preserveRenewalHistory,
  setSettlement,
  cashChargesBetween,
  currentPhase,
  fromPoints,
  isManual,
  isSeparate,
  effectiveStatus,
  isStopped,
  pauseDay,
  phaseSubs,
  pointsMethodOf,
  type PointsPaymentMethod,
  uid,
} from '../../shared/billing.ts';
import {
  editPhase,
  removePhase,
  changePrice,
  editPricePoint,
  removePricePoint,
  affectedPriceCharges,
  confirmPlan,
  deletePayment,
  dropPlan,
  prependPlan,
  renewManual,
  resume,
  savePayment,
  setPhaseMethod,
  paymentsOn,
  switchPlan,
  upgradePlan,
  upgradeQuote,
  syncPhase,
  toEditForm,
  stopSubscription,
  reactivate,
  cancelAtEnd,
  stopUndated,
  movePhaseStart,
  paymentsOutsideMovedPhase,
} from '../../shared/phases.ts';
import { editStop } from '../../shared/stop-form.ts';
import { iconInput } from '../../shared/icon.ts';
import type { Payment, Perk, Subscription } from '../../shared/types.ts';
import { t } from '../../shared/i18n.ts';
import { billingSchema, drySchema, nullable, objectSchema as obj, renewalSchema, requireOneOf } from '../../shared/tool-schema.ts';
import { BONUS_DESCRIPTION, SETTLED_BEFORE, SETTLEMENT, SUBSCRIPTION_SCHEMA } from '../../shared/subscription-schema.ts';
import { prepareSubWrite } from '../../shared/sub-write.ts';
import { validateCurrency, deleteSubscriptionSettings } from '../../shared/ledger-edit.ts';
import { buildLinkedSubRecord, resolveResaleOwner } from '../../shared/perks.ts';
import { hasMethodHistory } from '../../shared/payment-methods.ts';
import { bundleView, hasAnyBundleLink, validBundleParent } from '../../shared/bundle.ts';
import { netCostOut } from './tool-views.ts';
import { cleanTransfers } from '../../shared/transfers.ts';
import { allChildrenOf, bundleLinkError, isFreeBundlePhase } from '../../shared/bundle.ts';
import { meterLinkError, meterView, removeMeter, stableId } from '../../shared/meters.ts';
import type { AppState, Meter, Reading } from '../../shared/types.ts';
import type { CategoryCreation, Tool } from './tool-kit.ts';
import {
  state,
  findSub,
  DATE,
  SUBREF,
  SUBREF_EXACT,
  CYCLE,
  CONTRACT,
  contractInput,
  BUNDLE,
  bundleInput,
  ICON_DESCRIPTION,
  SHIFT_BILLING,
  CATEGORY,
  CATEGORY_CREATE,
  FUNDING,
  decodeEntities,
  commit,
  persist,
  writeLedger,
  str,
  num,
  date,
  allPayments,
  refundInput,
  assertNotDuplicate,
  defaultCategory,
  methodRef,
  fundingOf,
  subscriptionCategory,
  dropNulls,
  serviceFill,
} from './tool-kit.ts';
import { EXACT_SUBSCRIPTION_FILTERS, subscriptionRows } from './read-tools.ts';
import { row, fieldChanges, computedOf } from './tool-views.ts';

const LEAD_CHARGE =
  'Days before each service period starts that the provider charges (e.g. charged Dec 22 for a year starting Jan 1 = 10); start and service periods stay unchanged.';
const LEAD_CANCEL = 'Provider cancellation deadline before renewal. This does not set a reminder. Use remind_days for notification timing.';

// Only the shortcut tools accept "auto". Stored records and phase edits keep their existing schema.
const RENEWAL_INPUT = nullable({
  ...renewalSchema,
  enum: ['manual', 'auto'],
  description: 'Use "manual" to require explicit renewal, or "auto" to enable automatic renewal. null is equivalent to "auto".',
});

const PERK_ITEM = obj(
  {
    id: { type: 'string', description: 'Optional stable perk id; omitted generates a new id.' },
    name: { type: 'string' },
    icon: { type: 'string', description: ICON_DESCRIPTION },
    from: DATE,
    until: DATE,
    cycle: CYCLE,
    used: { type: 'boolean' },
    linkedSubId: { type: 'string' },
    note: { type: 'string' },
  },
  ['name'],
);
const PERKS_INPUT = {
  type: 'array',
  items: PERK_ITEM,
  description:
    'Non-subscription perks attached to this plan (quotas, API credits, discount vouchers). Omit id to generate one; omit dates to follow the parent subscription. When icon is omitted, an exact service-name match fills the catalog icon; pass icon="" to keep the default tag.',
};

function perksInput(st: AppState, raw: unknown): Perk[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw new Error(t('mcp.error.invalidInput', { field: 'perks' }));
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(t('mcp.error.invalidInput', { field: `perks[${i}]` }));
    const p = item as Record<string, unknown>;
    const cyc = p.cycle as { unit?: Perk['cycle'] extends infer C ? (C extends { unit: infer U } ? U : never) : never; every?: number } | undefined;
    const note = str(p.note)?.trim();
    const name = decodeEntities(String(p.name ?? '').trim());
    const icon = p.icon === undefined ? serviceFill(st, name, { url: true, category: true }).icon : iconInput(p.icon);
    return {
      id: str(p.id)?.trim() || uid(),
      name,
      ...(icon ? { icon } : {}),
      ...(p.from != null ? { from: date(p.from, `perks[${i}].from`) } : {}),
      ...(p.until != null ? { until: date(p.until, `perks[${i}].until`) } : {}),
      ...(cyc?.unit ? { cycle: { unit: cyc.unit, every: Math.max(1, Number(cyc.every ?? 1)) } } : {}),
      ...(p.used ? { used: true } : {}),
      ...(str(p.linkedSubId) ? { linkedSubId: str(p.linkedSubId) } : {}),
      ...(note ? { note } : {}),
    };
  });
}

function resolvePointsWallet(st: AppState, methodId: string | undefined, explicitCurrency: string | undefined, field: string): PointsPaymentMethod {
  if (!methodId) throw new Error(t('mcp.error.invalidInput', { field: `${field} requires a points wallet` }));
  const pm = pointsMethodOf(st.methods, methodId);
  if (!pm) throw new Error(t('mcp.error.invalidInput', { field: `${field} requires a payment method with points configured` }));
  if (explicitCurrency && explicitCurrency.toUpperCase() !== pm.currency) {
    throw new Error(t('mcp.error.invalidInput', { field: `${field} currency must match ${pm.currency}` }));
  }
  return pm;
}

function resolvePointsIntro(
  raw: Record<string, unknown>,
  st: AppState,
  methodId: string | undefined,
  currency: string,
  field: string,
): NonNullable<Subscription['intro']> {
  const hasPrice = raw.price != null;
  const hasPts = raw.points_price != null;
  if (hasPrice === hasPts) throw new Error(t('mcp.error.invalidInput', { field: `${field} (pass exactly one of price or points_price)` }));
  const until = date(raw.until, `${field}.until`);
  if (!hasPts) return { price: num(raw.price, `${field}.price`), until };
  const pm = resolvePointsWallet(st, methodId, currency, `${field}.points_price`);
  return { price: fromPoints(num(raw.points_price, `${field}.points_price`), pm.points), until };
}

export const create_subscription: Tool = {
  name: 'create_subscription',
  description:
    'Create a subscription. Provide price (fiat per cycle) OR points_price (points per cycle when method is a points wallet; currency defaults to the wallet currency and converts deterministically via points.rate). price is 0 for a free perk bundled with a parent subscription. currency and cycle are required unless bundle is provided (they default from the parent subscription’s current phase) or points_price is provided. Pass renewal="manual" (with optional next_due) for manual-renewal subscriptions that do not auto-charge on expiry. For a free bundled perk (bundle + price 0, no positive intro), omitting method leaves it without a payment method instead of applying the default card. Same name and start date with explicitly different login accounts are independent subscriptions. Otherwise a possible duplicate requires force=true. Use dry_run=true to preview first. When icon is omitted, a name or alias exactly matching a common service (see search_services) fills icon, url if omitted and category if omitted; service_match reports the result, and icon="" skips it. Call list_categories first and reuse an existing code/name. Unknown categories fail; use save_category action=create or create_category=true with optional category_icon/category_color to explicitly create one. Past records can be created already stopped: status=cancelled with end = last service day, or status=cancelled / terminated without end when the stop date is unknown. method=null creates it without a payment method (no default). For a complete record with phases or stop details use save_subscription.',
  write: true,
  inputSchema: requireOneOf(
    obj(
      {
        name: { type: 'string' },
        price: { type: 'number', minimum: 0 },
        points_price: {
          type: 'number',
          minimum: 0,
          description: 'Per-cycle price in points units (mutually exclusive with price; requires a points wallet method).',
        },
        currency: { type: 'string', description: 'ISO code, e.g. USD, CNY, TRY. Optional when bundle is given (defaults to parent currency).' },
        cycle: { ...CYCLE, description: `${CYCLE.description} Optional when bundle is given (defaults to parent cycle).` },
        bundle: {
          ...BUNDLE,
          properties: {
            ...BUNDLE.properties,
            end: DATE,
            after: obj({ price: { type: 'number', minimum: 0 }, currency: { type: 'string' }, cycle: CYCLE, method: { type: 'string' } }, ['price']),
            from_perk: { type: 'string', description: 'Parent perk id or unique exact name to activate in the same transaction.' },
          },
        },
        billing: billingSchema,
        renewal: RENEWAL_INPUT,
        remind_days: {
          type: 'integer',
          minimum: 0,
          maximum: 60,
          description: 'Days before the due date to remind the user. 0 means on the due date. Omit to use the global setting.',
        },
        next_due: {
          ...DATE,
          description:
            'Next regular charge date. For a prorated calendar month or year, give the first full billing date, keep renewal automatic unless explicitly manual, and record the partial first charge in payments.',
        },
        start: {
          ...DATE,
          description:
            'First service / purchase date (postpaid: first service day); with chargeLeadDays the first charge is that many days earlier. Defaults to today.',
        },
        category: { ...CATEGORY, description: `${CATEGORY.description} Defaults to the existing Tools category; if absent, specify an existing category.` },
        ...CATEGORY_CREATE,
        tags: { type: 'array', items: { type: 'string' } },
        method: {
          type: ['string', 'null'],
          description: 'Payment method id or name. Omitted uses the default payment method; null means no payment method.',
        },
        region: { type: 'string', description: 'ISO country code for region-priced stores (App Store TR, NG…).' },
        url: {
          type: 'string',
          description: 'For a website, supply its homepage URL and omit icon. Calends derives the favicon automatically. Never guess an icon URL.',
        },
        icon: { type: 'string', description: ICON_DESCRIPTION },
        notes: { type: 'string' },
        manage_url: { type: 'string' },
        show_on_public: {
          type: 'boolean',
          description:
            'Only controls whether a domain name is unmasked on the public page. To hide or show the entire subscription, use update_settings.visibility.',
        },
        perks: PERKS_INPUT,
        account: { type: 'string', description: 'Login account: email, phone number (for carriers) or username shown on the receipt.' },
        status: {
          type: 'string',
          enum: ['active', 'trial', 'cancelled', 'terminated'],
          default: 'active',
          description:
            'cancelled / terminated: already stopped. cancelled + end: did not renew after end (last service day). terminated + end: the provider disabled it on end. Without end the stop date is unknown.',
        },
        trial_end: { ...DATE, description: 'Use with status=trial. The first paid day after the initial free period.' },
        bonus: { ...obj({ from: DATE, until: DATE }, ['from', 'until']), description: BONUS_DESCRIPTION },
        chargeLeadDays: { type: 'integer', minimum: 0, maximum: 3660, description: LEAD_CHARGE },
        cancelLeadDays: { type: 'integer', minimum: 0, maximum: 3660, description: LEAD_CANCEL },
        contract: CONTRACT,
        end: { ...DATE, description: 'Last inclusive service date. For a final free interval this is one day BEFORE bonus.until.' },
        intro: requireOneOf(
          {
            type: 'object',
            properties: {
              price: { type: 'number', minimum: 0 },
              points_price: { type: 'number', minimum: 0 },
              until: DATE,
            },
            required: ['until'],
            description: 'Intro price until a date (pass exactly one of price or points_price).',
          },
          ['price', 'points_price'],
        ),
        payments: {
          type: 'array',
          description:
            'Actual past charges with their real amounts (e.g. a monthly bill history). When given they become the whole charge history, so include EVERY period, including ones equal to price; future charges continue at price from the last one. Dates on or after start and not after today.',
          items: obj(
            {
              date: DATE,
              amount: { type: 'number', minimum: 0, description: 'Positive; refunds are stored negative.' },
              kind: { type: 'string', enum: ['charge', 'refund', 'adjust', 'failed'], default: 'charge' },
              method: {
                type: ['string', 'null'],
                description: 'Payment method id or name used for this one charge; omitted or null uses the subscription method.',
              },
              settled: obj({ amount: { type: 'number', minimum: 0 }, currency: { type: 'string' } }, ['amount', 'currency']),
              funding: FUNDING,
              note: { type: 'string' },
            },
            ['date', 'amount'],
          ),
        },
        force: { type: 'boolean', default: false },
        id: { type: 'string', description: 'Internal: keep this id (used when confirming an earlier draft).' },
        dry_run: drySchema,
      },
      ['name'],
    ),
    ['price', 'points_price'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const name = decodeEntities(String(a.name ?? '').trim());
    const start = date(a.start, 'start', today);
    const bundle = bundleInput(st, a.bundle);
    const parent = bundle ? st.subscriptions.find((x) => x.id === bundle.parentId) : undefined;
    const parentCur = parent ? currentPhase(parent, today) : undefined;
    const hasPrice = a.price != null;
    const hasPointsPrice = a.points_price != null;
    if (hasPrice === hasPointsPrice) {
      throw new Error(t('mcp.error.invalidInput', { field: 'pass exactly one of price or points_price' }));
    }
    const explicitCurrency = str(a.currency)?.toUpperCase();
    const resolvedInputMethodId = a.method === null ? undefined : a.method !== undefined ? methodRef(st, a.method) : st.settings.defaultMethodId;
    const pointsWallet = hasPointsPrice ? resolvePointsWallet(st, resolvedInputMethodId, explicitCurrency, 'points_price') : undefined;
    const currency = (explicitCurrency ?? pointsWallet?.currency ?? parentCur?.currency ?? '').toUpperCase();
    if (!currency) throw new Error(t('mcp.error.invalidInput', { field: 'currency' }));
    const cyc = (a.cycle ?? parentCur?.cycle) as { unit?: Subscription['cycle']['unit']; every?: number } | undefined;
    if (!cyc?.unit) throw new Error(t('mcp.error.invalidInput', { field: 'cycle' }));
    // 历史扣款：按日期排序，必须落在开始日到今天之间
    const payments = (Array.isArray(a.payments) ? (a.payments as Array<Record<string, unknown>>) : [])
      .map((p): Payment => {
        const d = date(p.date, 'payments.date');
        if (d < start || d > today) throw new Error(t('mcp.error.paymentOutOfRange', { date: d }));
        const kind = str(p.kind) ?? 'charge';
        const sign = kind === 'refund' ? -1 : 1;
        const settled = p.settled as { amount: unknown; currency: unknown } | undefined;
        const funding = fundingOf(st, p.funding, sign);
        if (funding && p.method != null) throw new Error(t('core.subError.funding'));
        return {
          date: d,
          amount: sign * Math.abs(num(p.amount, 'payments.amount')),
          ...(kind !== 'charge' ? { kind: kind as Payment['kind'] } : {}),
          ...(settled ? { settled: { amount: sign * Math.abs(num(settled.amount, 'settled.amount')), currency: String(settled.currency).toUpperCase() } } : {}),
          ...(p.method != null ? { methodId: methodRef(st, p.method) } : {}),
          ...(funding ? { funding } : {}),
          ...(str(p.note) ? { note: str(p.note) } : {}),
        };
      })
      .sort((x, y) => x.date.localeCompare(y.date));
    if (!st.fx.rates[currency]) throw new Error(t('mcp.error.unsupportedCurrency', { code: currency }));
    const account = str(a.account)?.trim();
    if (!a.force) assertNotDuplicate(st, name, start, account);
    const service = a.icon === undefined ? serviceFill(st, name, { url: a.url !== undefined, category: a.category !== undefined }) : undefined;
    const category = a.category === undefined ? { name: service?.category ?? defaultCategory(st) } : subscriptionCategory(st, a.category, a);
    const price = pointsWallet ? fromPoints(num(a.points_price, 'points_price'), pointsWallet.points) : num(a.price, 'price');
    const intro = a.intro ? resolvePointsIntro(a.intro as Record<string, unknown>, st, resolvedInputMethodId, currency, 'intro') : undefined;
    const freeBundle = isFreeBundlePhase({ bundle, price, intro });
    const perks = perksInput(st, a.perks);
    let sub: Subscription = {
      // 确认草稿时沿用草稿里生成的 id，后续基于它的草稿（合租、成员）才能对上
      id: str(a.id) && !st.subscriptions.some((s) => s.id === str(a.id)) ? str(a.id)! : uid(),
      name,
      category: category.name,
      tags: Array.isArray(a.tags) ? a.tags.map(String) : [],
      price,
      currency,
      cycle: { unit: cyc.unit, every: Math.max(1, Number(cyc.every ?? 1)) },
      ...(bundle ? { bundle } : {}),
      ...(a.billing === 'postpaid' ? { billing: 'postpaid' as const } : {}),
      ...(a.renewal === 'manual' ? { renewal: 'manual' as const } : {}),
      ...(a.remind_days !== undefined ? { remindDays: Number(a.remind_days) } : {}),
      start,
      chargeLeadDays: a.chargeLeadDays == null ? undefined : Number(a.chargeLeadDays),
      cancelLeadDays: a.cancelLeadDays == null ? undefined : Number(a.cancelLeadDays),
      contract: contractInput(a.contract),
      status: (['trial', 'cancelled', 'terminated'].includes(String(a.status)) ? a.status : 'active') as Subscription['status'],
      // null 明确不绑定支付方式；免费附赠省略时不套默认卡；普通订阅省略时才用默认的
      methodId: a.method === null ? undefined : a.method !== undefined ? methodRef(st, a.method) : freeBundle ? undefined : st.settings.defaultMethodId,
      region: str(a.region)?.toUpperCase(),
      url: str(a.url) ?? service?.url,
      manageUrl: str(a.manage_url),
      ...(a.show_on_public != null ? { showOnPublic: !!a.show_on_public } : {}),
      icon: service?.icon ?? iconInput(a.icon),
      notes: str(a.notes),
      account,
      trialEnd: a.trial_end ? date(a.trial_end, 'trial_end') : undefined,
      ...(a.bonus ? { bonus: a.bonus as Subscription['bonus'] } : {}),
      nextDue: a.next_due ? date(a.next_due, 'next_due') : undefined,
      end: a.end ? date(a.end, 'end') : undefined,
      intro,
      ...(perks?.length ? { perks } : {}),
      ...(payments.length ? { payments } : {}),
      createdAt: today,
    };
    if (sub.end && sub.end < start) throw new Error(t('mcp.error.stopBeforeStart'));
    // 被停用且知道日期：按提供方停用记一个 stop（原已付服务期由计费规则推出）
    if (sub.status === 'terminated' && sub.end) {
      if (sub.end > today) throw new Error(t('mcp.error.invalidStop'));
      sub = stopSubscription({ ...sub, status: 'active', end: undefined }, today, 'terminate', sub.end, undefined, undefined, st.subscriptions);
    }
    const options = a.bundle as
      { end?: string; after?: { price: number; currency?: string; cycle?: Subscription['cycle']; method?: string }; from_perk?: string } | undefined;
    if (options?.end !== undefined || options?.after !== undefined) {
      if (!parent || !parentCur || bundle?.follow !== false || !options?.end || options.end < start || a.end)
        throw new Error(t('mcp.error.invalidInput', { field: 'bundle.end (requires follow=false, end >= start)' }));
      const afterCurrency = options.after?.currency?.toUpperCase();
      if (afterCurrency) validateCurrency(st, afterCurrency);
      const linked = buildLinkedSubRecord(
        {
          ...sub,
          follow: false,
          end: options.end,
          after: options.after && { ...options.after, currency: afterCurrency, methodId: methodRef(st, options.after.method) },
        },
        parent,
        parentCur,
      );
      if (
        linked.phases &&
        (payments.length ||
          intro ||
          sub.status !== 'active' ||
          sub.contract ||
          sub.bonus ||
          a.billing ||
          sub.renewal ||
          a.trial_end ||
          a.chargeLeadDays != null ||
          a.cancelLeadDays != null)
      )
        throw new Error(t('mcp.error.invalidInput', { field: 'use save_subscription for custom phase details' }));
      sub = { ...sub, bundle: linked.bundle, methodId: linked.methodId, ...linked, tags: sub.tags };
    }
    if (parent && options?.from_perk !== undefined) {
      const perk = findPerk(parent, options.from_perk);
      if (perk.used || perk.linkedSubId) throw new Error(t('mcp.error.invalidInput', { field: 'from_perk (already used)' }));
      if (isStopped(effectiveStatus(parent, today))) throw new Error(t('mcp.error.invalidInput', { field: 'from_perk (parent stopped)' }));
      if (perk.until && perk.until < today) throw new Error(t('mcp.error.invalidInput', { field: 'from_perk (expired)' }));
      if (a.icon === undefined && !sub.icon && perk.icon) sub = { ...sub, icon: perk.icon };
      const child = prepareSubWrite(undefined, sub, today, st);
      if (child.error !== undefined) throw new Error(child.error);
      const afterSt = { ...st, subscriptions: [...st.subscriptions, child.sub] };
      const updated = prepareSubWrite(
        parent,
        { ...parent, perks: parent.perks!.map((p) => (p.id === perk.id ? { ...p, used: true, linkedSubId: sub.id } : p)) },
        today,
        afterSt,
      );
      if (updated.error !== undefined) throw new Error(updated.error);
      return writeLedger(
        ctx,
        st,
        { subscriptions: [child.sub, updated.sub], ...(category.creation ? { settings: { ...st.settings, categories: category.creation.categories } } : {}) },
        {
          before: null,
          after: child.sub,
          subscription: row(afterSt, child.sub, today),
          changed: ['created', 'perks'],
          parent: updated.sub,
          ...(service ? { service_match: service.match } : {}),
        },
        a.dry_run,
      );
    }
    const result = await commit(ctx, st, today, sub, a.dry_run, ['created'], category.creation);
    return service ? { ...result, service_match: service.match } : result;
  },
};

export const save_subscription: Tool = {
  name: 'save_subscription',
  description:
    'Create or fully replace one subscription from a complete Subscription record (same shape as get_subscription.record): phases, payments with per-charge methodId / settled / kind (refund, adjust, failed) / funding (split across sources), status (active, trial, paused, cancelled, terminated), stop and end. Use it to enter a whole history at once (several phases, region or plan switches, every past charge) or to record an already-stopped subscription; for single edits prefer the narrower tools. The record is the entire new state, stored as given like the web editor’s save (keep top-level price/currency/cycle/methodId equal to the last phase): omitted fields are removed and null values are dropped; methodId absent or null means no payment method (no default is applied). cancelled / terminated without end or stop means stopped on an unknown date. Runs the same normalization and validation as saving in the web editor (renewal-rule history, clearing a member exit clears its refund, full-record and status-transition checks); referenced payment methods must exist. Without id, or with an id that does not exist, it creates a subscription, and when icon is absent a name or alias exactly matching a common service (see search_services) fills icon, url if absent and category if absent (service_match reports it; existing subscriptions are never auto-filled); a same-name same-start duplicate then requires force=true. Preview returns changes (field-level before/after against the stored record) and computed before/after: status, next charge, last charge, total spent to date and charge count.',
  write: true,
  destructive: true,
  inputSchema: obj(
    {
      subscription: SUBSCRIPTION_SCHEMA,
      force: { type: 'boolean', default: false },
      ...CATEGORY_CREATE,
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const raw = dropNulls(a.subscription) as Partial<Subscription>;
    const previous = raw.id ? st.subscriptions.find((s) => s.id === raw.id) : undefined;
    // dropNulls 会把显式传的 null 去掉，导致 reconcileRenewalRules 分不清「省略」还是「明确清除」；保留对旧记录的显式清除意图
    const source = a.subscription as Record<string, unknown>;
    // A partial model reconstruction is not a full replacement. Keep the MCP
    // replacement contract and require chat edits to keep omitted business fields.
    if (previous && ctx.access?.client === 'assistant') {
      const protectedFields = Object.keys(previous).filter(
        (k) => !['updatedAt', 'createdAt', 'id', 'category'].includes(k) && previous[k as keyof Subscription] != null && !Object.hasOwn(source, k),
      );
      if (protectedFields.length) throw new Error(t('mcp.error.incompleteRecord'));
    }
    if (raw.share && raw.proxy && !(previous?.share && previous.proxy)) throw new Error(t('mcp.error.mixedRoles'));
    if (previous) {
      if (source.renewalHistory === null) raw.renewalHistory = [];
      if (source.renewalOffsetDays === null) raw.renewalOffsetDays = 0;
      if (Array.isArray(source.phases) && Array.isArray(raw.phases)) {
        raw.phases = raw.phases.map((p, i) => {
          const sp = source.phases && Array.isArray(source.phases) ? (source.phases[i] as Record<string, unknown> | undefined) : undefined;
          if (!sp) return p;
          return {
            ...p,
            ...(sp.renewalHistory === null ? { renewalHistory: [] } : {}),
            ...(sp.renewalOffsetDays === null ? { renewalOffsetDays: 0 } : {}),
          };
        });
      }
    }
    const name = decodeEntities(String(raw.name ?? '').trim());
    const start = String(raw.start ?? '');
    if (!['active', 'trial', 'paused', 'cancelled', 'terminated'].includes(String(raw.status)))
      throw new Error(t('mcp.error.invalidInput', { field: 'subscription.status' }));
    if (!previous && !a.force) assertNotDuplicate(st, name, start, str(raw.account)?.trim());
    // 整条替换时省略即删除，所以只在新建时补常用服务；显式传 null 也算已给出，不自动补全
    const service =
      !previous && source.icon === undefined ? serviceFill(st, name, { url: source.url !== undefined, category: source.category !== undefined }) : undefined;
    // 校验新写入或改动过的图标格式（保留原记录已有的值不误拦）
    const validatedIcon = raw.icon !== undefined && raw.icon !== previous?.icon ? iconInput(raw.icon) : raw.icon;
    // 原分类不变时照旧（包括历史名称）；改了或新建时按分类规则解析
    const category: { name: string; creation?: CategoryCreation } =
      raw.category == null
        ? previous
          ? { name: previous.category }
          : { name: service?.category ?? defaultCategory(st) }
        : previous && raw.category === previous.category
          ? { name: previous.category }
          : subscriptionCategory(st, raw.category, a);
    const { updatedAt: _u, icon: _icon, ...rest } = raw;
    const next = {
      ...rest,
      ...(validatedIcon !== undefined ? { icon: validatedIcon } : {}),
      ...(service?.icon ? { icon: service.icon } : {}),
      ...(service?.url ? { url: service.url } : {}),
      id: previous?.id ?? str(raw.id) ?? uid(),
      name,
      category: category.name,
      tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
      createdAt: previous?.createdAt ?? str(raw.createdAt) ?? today,
    } as Subscription;
    const prepared = prepareSubWrite(previous, next, today, st);
    if (prepared.error !== undefined) throw new Error(prepared.error);
    const after = prepared.sub;
    const afterSt: AppState = { ...st, subscriptions: [...st.subscriptions.filter((x) => x.id !== after.id), after] };
    const { updatedAt: _b, ...stored } = previous ?? ({} as Subscription);
    const result = await persist(ctx, st, today, after, a.dry_run, [previous ? 'replaced' : 'created'], category.creation, {
      computed: { before: previous ? computedOf(st, previous, today) : null, after: computedOf(afterSt, after, today) },
      ...(service ? { service_match: service.match } : {}),
    });
    const changes = fieldChanges(previous ? stored : {}, result.after);
    return { ...result, changes: changes.slice(0, 300), ...(changes.length > 300 ? { changes_truncated: changes.length - 300 } : {}) };
  },
};

/** 改开始日后新落到服务期之外的已有扣款：照写不拦，和网页一样先告诉调用方（dry_run 同样返回） */
function outsidePayments(previous: Subscription, moved: Subscription) {
  const outside = paymentsOutsideMovedPhase(previous, moved);
  return outside.length ? { payments_outside_service_period: outside } : {};
}

const tagsMode = {
  type: 'string',
  enum: ['add', 'remove', 'replace'],
  description: 'With set.tags, add or remove only those exact tags, or replace the entire list (default). [] with replace clears all tags.',
};
function editTags(current: string[], tags: unknown, mode: unknown) {
  const values = (tags as string[]).map((x) => x.trim()).filter(Boolean);
  if (mode === 'remove') return current.filter((tag) => !values.includes(tag));
  if (mode === 'add') return [...new Set([...current, ...values])];
  return [...new Set(values)];
}

const perkPatch = obj(
  {
    id: { type: 'string', description: 'Existing perk id. Patch one perk without replacing its siblings.' },
    name: { type: 'string' },
    icon: nullable({ type: 'string' }),
    from: nullable(DATE),
    until: nullable(DATE),
    cycle: nullable(CYCLE),
    used: { type: 'boolean' },
    note: nullable({ type: 'string' }),
    remove: { type: 'boolean' },
  },
  ['id'],
);

export const update_subscription: Tool = {
  name: 'update_subscription',
  description:
    'Change descriptive fields and settings of a subscription (name, category, tags, url, notes, icon, payment method, region, billing (prepaid / postpaid), renewal (manual / auto, null also restores automatic renewal), bills-and-payments settlement, reminder days, start, end date (no renewal after it), next due date, trial end). Only provided keys change. A start correction keeps the original billing anchor and future charge dates (preview next_charges) unless shift_billing=true. Changing set.method reassigns the current phase’s unrecorded historical charges; to switch payment methods from a date while keeping earlier charges on the old method, use change_plan action=switch. For price changes use change_price; for plan/region switches or manual renewals use change_plan. Call list_categories before assigning a category. Unknown names fail; use save_category action=create or create_category=true with optional category_icon/category_color to explicitly create one.',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      tags_mode: tagsMode,
      set: obj({
        perk_patch: perkPatch,
        perks: nullable(PERKS_INPUT),
        icon: { type: ['string', 'null'], description: `${ICON_DESCRIPTION} null clears it.` },
        show_on_public: {
          type: 'boolean',
          description:
            'Only controls whether a domain name is unmasked on the public page. To hide or show the entire subscription, use update_settings.visibility.',
        },
        start: { ...DATE, description: 'Service start (single-phase only). Keeps the billing anchor unless shift_billing=true.' },
        intro: requireOneOf(
          {
            type: ['object', 'null'],
            properties: { price: { type: 'number', minimum: 0 }, points_price: { type: 'number', minimum: 0 }, until: DATE },
            required: ['until'],
            additionalProperties: false,
          },
          ['price', 'points_price'],
        ),
        bonus: {
          type: ['object', 'null'],
          properties: { from: DATE, until: DATE },
          required: ['from', 'until'],
          additionalProperties: false,
          description: `${BONUS_DESCRIPTION} null clears it.`,
        },
        name: { type: 'string' },
        category: CATEGORY,
        tags: { type: 'array', items: { type: 'string' } },
        url: { type: ['string', 'null'] },
        manage_url: { type: ['string', 'null'] },
        notes: { type: ['string', 'null'], description: 'Set to null to clear only the subscription note.' },
        account: { type: ['string', 'null'], description: 'Login account (email / phone / username).' },
        method: { type: ['string', 'null'], description: 'Payment method id or name.' },
        region: { type: ['string', 'null'] },
        billing: { ...nullable(billingSchema), description: `${billingSchema.description} Applies to the current phase.` },
        renewal: { ...RENEWAL_INPUT, description: `${RENEWAL_INPUT.description} Applies to the current phase. Omit to keep the existing setting.` },
        remind_days: {
          type: ['integer', 'null'],
          minimum: -1,
          description:
            'Reminder notification lead time in days (提前提醒). -1 disables, null restores the global setting. Independent of billing and cancellation dates.',
        },
        end: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to clear (will renew again).' },
        next_due: { type: ['string', 'null'] },
        trial_end: { type: ['string', 'null'] },
        expires: {
          type: ['string', 'null'],
          description: 'Deprecated legacy field; do not set for service expiry or end dates (use end, bonus, or chargeLeadDays instead). Omit or pass null.',
        },
        chargeLeadDays: { type: 'integer', minimum: 0, maximum: 3660, description: LEAD_CHARGE },
        cancelLeadDays: { type: 'integer', minimum: 0, maximum: 3660, description: LEAD_CANCEL },
        contract: { ...nullable(CONTRACT), description: `${CONTRACT.description} Applies to the current phase; null removes it.` },
        bundle: { ...nullable(BUNDLE), description: `${BUNDLE.description} Applies to the current phase; null unlinks it.` },
        settlement: {
          ...nullable({ type: 'string', enum: ['separate'] }),
          description: `${SETTLEMENT.description} Switching on keeps existing payments and treats bills before settledBefore as paid; then record_payment with periods. null switches back and clears every payment's periods.`,
        },
        settledBefore: { ...DATE, description: `${SETTLED_BEFORE.description} Requires settlement separate.` },
      }),
      ...CATEGORY_CREATE,
      shift_billing: SHIFT_BILLING,
      dry_run: drySchema,
    },
    ['subscription', 'set'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription);
    const set = (a.set ?? {}) as Record<string, unknown>;
    // 改开始日与网页同一套：默认保留原扣款锚点（之后的扣款日不变），shift_billing=true 才整体平移
    let base = s;
    if ('start' in set) {
      if (s.phases?.length) throw new Error(t('mcp.error.invalidInput', { field: 'start: use change_plan edit for phased subscriptions' }));
      base = movePhaseStart(s, s.start, date(set.start, 'start'), { shiftBilling: a.shift_billing === true });
    } else if (a.shift_billing != null) throw new Error(t('mcp.error.invalidInput', { field: 'shift_billing requires set.start' }));
    // 多段订阅：顶层字段先换成今天所在的那段，改完再同步回去
    const next: Subscription = toEditForm({ ...base }, today);
    const changed: string[] = [];
    const put = <K extends keyof Subscription>(k: K, v: Subscription[K], label = String(k)) => {
      next[k] = v;
      changed.push(label);
    };
    if ('chargeLeadDays' in set) put('chargeLeadDays', Number(set.chargeLeadDays));
    if ('cancelLeadDays' in set) put('cancelLeadDays', Number(set.cancelLeadDays));
    if ('contract' in set) put('contract', contractInput(set.contract));
    if ('bundle' in set) put('bundle', bundleInput(st, set.bundle));
    if ('settlement' in set || 'settledBefore' in set) {
      const separate = 'settlement' in set ? set.settlement === 'separate' : next.settlement === 'separate';
      if (separate && next.cycle.unit === 'lifetime') throw new Error(t('mcp.error.invalidInput', { field: 'settlement: not for lifetime purchases' }));
      if (!separate && 'settledBefore' in set) throw new Error(t('mcp.error.invalidInput', { field: 'settledBefore requires settlement separate' }));
      Object.assign(next, setSettlement(next, separate, today, 'settledBefore' in set ? date(set.settledBefore, 'settledBefore') : undefined));
      changed.push('settlement');
    }
    if ('icon' in set) put('icon', iconInput(set.icon));
    if ('show_on_public' in set) put('showOnPublic', set.show_on_public as boolean);
    if ('start' in set) changed.push('start');
    // Validate intro against targetMethodId and explicit/current currency before applying.
    if ('intro' in set) {
      const targetMethodId = 'method' in set ? methodRef(st, set.method) : next.methodId;
      put('intro', set.intro == null ? undefined : resolvePointsIntro(set.intro as Record<string, unknown>, st, targetMethodId, next.currency, 'set.intro'));
    }
    if ('bonus' in set) put('bonus', set.bonus == null ? undefined : (set.bonus as Subscription['bonus']));
    if ('name' in set) put('name', String(set.name).trim());
    const category = 'category' in set ? subscriptionCategory(st, set.category, a) : undefined;
    if (category) put('category', category.name);
    if ('perks' in set) put('perks', perksInput(st, set.perks));
    if ('perk_patch' in set) {
      const { id, remove, ...fields } = set.perk_patch as Record<string, unknown>;
      const existing = s.perks?.find((x) => x.id === id);
      if (!existing || 'perks' in set || (remove && Object.keys(fields).length)) throw new Error(t('mcp.error.invalidTarget'));
      const nextPerks = remove
        ? s.perks!.filter((x) => x.id !== id)
        : s.perks!.map((x) => (x.id !== id ? x : perksInput(st, [{ ...x, icon: x.icon ?? '', ...fields }])![0]));
      put('perks', nextPerks.length ? nextPerks : undefined);
    }
    if (a.tags_mode && !('tags' in set)) throw new Error(t('mcp.error.invalidInput', { field: 'tags' }));
    if ('tags' in set) put('tags', editTags(s.tags, set.tags, a.tags_mode));
    if ('url' in set) put('url', str(set.url));
    if ('manage_url' in set) put('manageUrl', str(set.manage_url), 'manage_url');
    if ('notes' in set) put('notes', str(set.notes));
    if ('account' in set) put('account', str(set.account));
    if ('method' in set) put('methodId', methodRef(st, set.method), 'method');
    if ('region' in set) put('region', str(set.region)?.toUpperCase());
    if ('billing' in set) put('billing', set.billing === 'postpaid' ? 'postpaid' : undefined);
    if ('renewal' in set) put('renewal', set.renewal === 'manual' ? 'manual' : undefined);
    if ('remind_days' in set) put('remindDays', set.remind_days == null ? undefined : Number(set.remind_days), 'remind_days');
    for (const [k, f] of [
      ['end', 'end'],
      ['next_due', 'nextDue'],
      ['trial_end', 'trialEnd'],
      ['expires', 'expires'],
    ] as const) {
      if (k in set) put(f, set[k] == null ? undefined : date(set[k], k), k);
    }
    if (!changed.length) throw new Error(t('mcp.error.noFields'));
    const curPlan = currentPhase(base, today);
    const bv = bundleView(base, st.subscriptions);
    const curView = phaseSubs(bv).find((x) => x.start === curPlan.start) ?? currentPhase(bv, today);
    const affectsHistory = 'method' in set && curPlan.methodId !== next.methodId && hasMethodHistory(curView, today);
    return {
      ...(await commit(ctx, st, today, syncPhase(preserveRenewalHistory(base, next, today), today), a.dry_run, changed, category?.creation)),
      ...(affectsHistory ? { affects_history: true } : {}),
      ...outsidePayments(s, base),
    };
  },
};

// Validate every exact selection against one snapshot. Do not call N independent
// write tools: a late validation error or a stale revision must roll back the group.
export const batch_update_subscriptions: Tool = {
  name: 'batch_update_subscriptions',
  write: true,
  description:
    'Apply the same change to multiple subscriptions in ONE atomic draft. Changing a phase method also reassigns its unallocated historical charges, which may change wallet balances. Show the user any affected phases from the preview before confirming. Use either targets (exact ids) or match (all exact filters from list_subscriptions with explicit status and expected_count = total). For a large exact group prefer match over copying ids. A tag matches membership even alongside other tags. No fuzzy text searches. Default applies to current plans. Set a target phase start for a specific plan when assigning a payment method. Use tags_mode=add/remove to keep other tags. One invalid target rejects the whole batch.',
  inputSchema: obj(
    {
      confirm_history: {
        type: 'array',
        maxItems: 200,
        description: 'Only after the user confirms the effect on historical charges, echo the exact history array from dry_run. Omit for preview.',
        items: obj({ id: { type: 'string' }, phase: DATE, previous: nullable({ type: 'string' }) }, ['id', 'phase', 'previous']),
      },
      match: obj({ ...EXACT_SUBSCRIPTION_FILTERS, expected_count: { type: 'integer', minimum: 1, maximum: 200 } }, ['status', 'expected_count']),
      targets: { type: 'array', minItems: 1, maxItems: 200, items: obj({ id: { type: 'string' }, phase: DATE }, ['id']) },
      set: obj({
        method: nullable({ type: 'string' }),
        category: CATEGORY,
        tags: { type: 'array', items: { type: 'string' } },
        notes: { type: ['string', 'null'] },
        remind_days: nullable({ type: 'integer', minimum: -1, maximum: 60 }),
      }),
      tags_mode: tagsMode,
      dry_run: drySchema,
    },
    ['set'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const set = a.set as Record<string, unknown>;
    const fields = Object.keys(set);
    if (!fields.length || (a.tags_mode && !set.tags)) throw new Error(t('mcp.error.noFields'));
    const category = set.category !== undefined ? subscriptionCategory(st, set.category, {}).name : undefined;
    const method = 'method' in set ? methodRef(st, set.method) : undefined;
    const edits = new Map<string, Subscription>();
    const seen = new Set<string>();
    const rows = [];
    const history: { id: string; phase: string; previous: string | null }[] = [];
    if (!!a.targets === !!a.match) throw new Error(t('mcp.error.invalidTarget'));
    let targets = a.targets as { id: string; phase?: string }[];
    if (a.match) {
      const { expected_count, ...filters } = a.match as Record<string, unknown>;
      if (Object.values(filters).some((v) => typeof v === 'string' && !v.trim())) throw new Error(t('mcp.error.invalidTarget'));
      const matches = subscriptionRows(st, today, filters);
      if (matches.length !== expected_count) throw new Error(t('mcp.error.staleRecord'));
      targets = matches.flatMap((r) =>
        filters.needs_payment_method === true && 'method' in set
          ? (r.missing_payment_method_phases ?? []).map((p) => ({ id: r.id, phase: p.start }))
          : [{ id: r.id }],
      );
      if (!targets.length || targets.length > 200) throw new Error(t('mcp.error.invalidTarget'));
    }
    for (const { id, phase } of targets) {
      const original = st.subscriptions.find((s) => s.id === id);
      if (!original || (phase && !('method' in set))) throw new Error(t('mcp.error.invalidTarget'));
      const sub = edits.get(id) ?? original;
      const plan = phase ? phaseSubs(sub).find((p) => p.start === phase) : currentPhase(sub, today);
      const key = JSON.stringify([id, 'method' in set ? plan?.start : null]);
      if (!plan || seen.has(key)) throw new Error(t('mcp.error.invalidTarget'));
      seen.add(key);
      let affectsHistory = false;
      if ('method' in set && plan.methodId !== method) {
        const view = phaseSubs(bundleView(original, st.subscriptions)).find((x) => x.start === plan.start);
        if (!view) throw new Error(t('mcp.error.invalidTarget'));
        affectsHistory = hasMethodHistory(view, today);
        if (affectsHistory) history.push({ id, phase: plan.start, previous: plan.methodId ?? null });
      }
      const next = 'method' in set ? setPhaseMethod(sub, plan.start, method, { preserveOverrides: true, subs: st.subscriptions }) : { ...sub };
      if (category !== undefined) next.category = category;
      if ('notes' in set) next.notes = str(set.notes);
      if ('remind_days' in set) next.remindDays = set.remind_days == null ? undefined : Number(set.remind_days);
      if ('tags' in set) next.tags = editTags(sub.tags, set.tags, a.tags_mode);
      const prepared = prepareSubWrite(original, next, today, st);
      if (prepared.error !== undefined) throw new Error(prepared.error);
      edits.set(id, prepared.sub);
      const pick = (s: Subscription, methodId?: string) => ({
        ...('method' in set ? { method: methodId ?? null } : {}),
        ...('tags' in set ? { tags: s.tags } : {}),
        ...('notes' in set ? { notes: s.notes ?? null } : {}),
        ...('category' in set ? { category: s.category } : {}),
        ...('remind_days' in set ? { remind_days: s.remindDays ?? null } : {}),
      });
      rows.push({
        id,
        name: sub.name,
        account: sub.account,
        phase: 'method' in set ? plan.start : undefined,
        ...(affectsHistory ? { affects_history: true } : {}),
        before: pick(original, plan.methodId),
        after: pick(prepared.sub, method),
      });
    }
    history.sort((first, second) => first.id.localeCompare(second.id) || first.phase.localeCompare(second.phase));
    const confirmed = a.confirm_history as typeof history | undefined;
    if (
      (confirmed || (!a.dry_run && history.length)) &&
      (!confirmed ||
        confirmed.length !== history.length ||
        history.some(({ id, phase, previous }, i) => confirmed[i].id !== id || confirmed[i].phase !== phase || confirmed[i].previous !== previous))
    )
      throw new Error(t('mcp.error.staleRecord'));
    return writeLedger(
      ctx,
      st,
      { subscriptions: [...edits.values()] },
      { count: edits.size, items: rows, changed: fields, ...('method' in set ? { history } : {}) },
      a.dry_run,
    );
  },
};

export const change_price: Tool = {
  name: 'change_price',
  description:
    'Add (default), edit or remove a dated price point in an existing plan. Provide amount (fiat) OR points_amount (points units when the target phase uses a points wallet). edit/remove require phase and original_from. The initial price can be edited but not removed. Dates must be within the phase and unique. Past estimated charges are recalculated; recorded payments stay unchanged. Preview reports affected_estimated_charges.',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      action: {
        type: 'string',
        enum: ['add', 'edit', 'remove'],
        description: 'Default add (upsert by date). edit/remove target an existing point using phase and original_from. The initial point cannot be removed.',
      },
      phase: { ...DATE, description: 'Exact phase start; required for edit/remove, including single-phase subscriptions.' },
      original_from: { ...DATE, description: 'Original effective date; required for edit/remove.' },
      amount: { type: 'number', minimum: 0 },
      points_amount: {
        type: 'number',
        minimum: 0,
        description: 'New price in points units (mutually exclusive with amount; requires a points wallet on the target phase).',
      },
      from: { ...DATE, description: 'Effective date; defaults to today for add, original_from for edit.' },
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription);
    const action = a.action ?? 'add';
    const phase = action === 'add' ? undefined : date(a.phase, 'phase');
    const original = action === 'add' ? undefined : date(a.original_from, 'original_from');
    let nextAmount = 0;
    if (action !== 'remove') {
      const hasAmt = a.amount != null;
      const hasPts = a.points_amount != null;
      if (hasAmt === hasPts) throw new Error(t('mcp.error.invalidInput', { field: 'pass exactly one of amount or points_amount' }));
      if (hasPts) {
        const effDay = date(a.from, 'from', action === 'edit' ? original : today);
        const targetPhase = action === 'edit' ? phaseSubs(s).find((p) => p.start === phase) : currentPhase(s, effDay);
        if (!targetPhase) throw new Error(t('mcp.error.invalidTarget'));
        const pm = resolvePointsWallet(st, targetPhase.methodId, targetPhase.currency, 'points_amount');
        nextAmount = fromPoints(num(a.points_amount, 'points_amount'), pm.points);
      } else {
        nextAmount = num(a.amount, 'amount');
      }
    }
    const after =
      action === 'remove'
        ? removePricePoint(s, phase!, original!)
        : action === 'edit'
          ? editPricePoint(s, phase!, original!, { from: date(a.from, 'from', original), amount: nextAmount })
          : changePrice(s, date(a.from, 'from', today), nextAmount);
    return { ...(await commit(ctx, st, today, after, a.dry_run, ['price'])), affected_estimated_charges: affectedPriceCharges(s, after, today) };
  },
};

export const change_plan: Tool = {
  name: 'change_plan',
  destructive: true,
  description:
    'Correct an existing phase using action=edit, at=its exact start date, set=only changed fields (camelCase; null clears); preserves unrelated phases and payments. set.start moves the phase start like the web editor: recorded payments, stops and the billing anchor stay, so future charge dates are unchanged (preview next_charges); shift_billing=true moves the anchor too. action=remove deletes that phase and its payments, requires at least two phases; remove and drop accept only the subscription id or exact full name. Preview before rewriting history. Record a renewal for a manual-renewal subscription using action=renew, at=payment date, and optional renew={anchor ("due" default continues from previous expiry; "payDate" starts from at leaving a gap when overdue), periods (default 1), paid_amount, price (required when renew.cycle changes), currency, cycle, method, region, renewal ("manual" default or "auto" to switch back to auto-renewal), settled, note}. Start a new phase of the same subscription: switch plan, region, currency or payment method from a date (action=switch), resubscribe after a gap or provider termination (action=resume, preserves the stopped phase), add missing history BEFORE the subscription’s start (action=earlier: at = when that earlier phase began, e.g. a one-time purchase before it became a subscription; it runs until the current first phase starts, or until earlier_until if there was a gap), or confirm / drop a planned future phase (action=confirm|drop, at = that phase’s start). Set plan.planned=true for an uncertain future switch. For action=switch, omit plan.currency to keep the current phase currency unless a bundled plan inherits its parent currency. Supply it explicitly to change currency. keep_previous_until keeps the previous phase running (and billing) in parallel until that date — e.g. a new Turkey account while the prepaid US one runs out; omit it for a seamless switch. A seamless switch effective on or before today between prepaid plans in the same currency returns upgrade_quote when the old plan has paid, unused days: credit (paid × unused days / period days), reset_first_payment and keep (prorated adjustment and the unchanged next charge date; null when the cycle changes or the old date cannot be kept). Providers differ, so ask the user which happened instead of guessing: upgrade.renewal=reset credits the unused value against the new plan’s first payment and restarts the cycle on `at`; upgrade.renewal=keep keeps the old billing date and records the prorated difference on `at` as an adjust payment (none when zero). upgrade.amount replaces the computed amount with what was actually paid. Without upgrade the new plan charges its full price from `at`.',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      action: { type: 'string', enum: ['switch', 'resume', 'earlier', 'confirm', 'drop', 'edit', 'remove', 'renew'] },
      at: DATE,
      set: obj({
        start: { ...DATE, description: 'New phase start; keeps the billing anchor unless shift_billing=true.' },
        end: { type: ['string', 'null'], format: 'date' },
        price: { type: 'number', minimum: 0 },
        points_price: { type: 'number', minimum: 0, description: 'Per-cycle price in points units (mutually exclusive with price; requires a points wallet).' },
        currency: { type: 'string' },
        cycle: CYCLE,
        billing: nullable(billingSchema),
        renewal: nullable(renewalSchema),
        method: { type: ['string', 'null'] },
        region: { type: ['string', 'null'] },
        note: { type: ['string', 'null'] },
        nextDue: { type: ['string', 'null'], format: 'date' },
        planned: { type: 'boolean' },
        priceHistory: {
          type: ['array', 'null'],
          description:
            'Full replacement, retaining the initial effective date; use change_price action=edit to move that initial date. Latest amount becomes phase price.',
          items: obj({ from: DATE, amount: { type: 'number', minimum: 0 } }, ['from', 'amount']),
        },
        intro: requireOneOf(
          {
            type: ['object', 'null'],
            properties: { price: { type: 'number', minimum: 0 }, points_price: { type: 'number', minimum: 0 }, until: DATE },
            required: ['until'],
            additionalProperties: false,
          },
          ['price', 'points_price'],
        ),
        bonus: {
          type: ['object', 'null'],
          properties: { from: DATE, until: DATE },
          required: ['from', 'until'],
          additionalProperties: false,
          description: `${BONUS_DESCRIPTION} null clears it.`,
        },
        contract: nullable(CONTRACT),
        bundle: nullable(BUNDLE),
      }),
      plan: requireOneOf(
        obj({
          price: { type: 'number', minimum: 0 },
          points_price: {
            type: 'number',
            minimum: 0,
            description: 'Per-cycle price in points units (mutually exclusive with price; requires a points wallet).',
          },
          currency: {
            type: 'string',
            description:
              'ISO code. Omitted values inherit the parent currency for bundles, the wallet currency for points_price, or the current phase currency for other switches. Required for standalone resume and earlier.',
          },
          cycle: { ...CYCLE, description: `${CYCLE.description} Optional when plan.bundle is given (defaults to parent cycle).` },
          bundle: {
            ...nullable(BUNDLE),
            description: `${BUNDLE.description} On action=switch, omitted keeps the current phase’s link and null unlinks it; on resume/earlier, omitted creates a standalone phase.`,
          },
          billing: billingSchema,
          renewal: renewalSchema,
          method: { type: ['string', 'null'] },
          region: { type: 'string' },
          note: { type: 'string' },
          planned: { type: 'boolean' },
        }),
        ['price', 'points_price'],
      ),
      renew: obj({
        anchor: {
          type: 'string',
          enum: ['due', 'payDate'],
          description: 'When overdue (at > due): due (default) continues from previous expiry; payDate starts from at leaving a gap.',
        },
        periods: { type: 'integer', minimum: 1, maximum: 120, description: 'Number of periods to renew (default 1).' },
        paid_amount: { type: 'number', minimum: 0, description: 'Actual total paid in currency (defaults to price × periods).' },
        points_paid_amount: { type: 'number', minimum: 0, description: 'Actual total paid in points units (mutually exclusive with paid_amount).' },
        price: { type: 'number', minimum: 0, description: 'New per-period price (optional unless cycle changes).' },
        points_price: { type: 'number', minimum: 0, description: 'New per-period price in points units (mutually exclusive with price).' },
        currency: { type: 'string', description: 'ISO code (defaults to current phase currency).' },
        cycle: { ...CYCLE, description: 'New billing cycle (requires renew.price when changed).' },
        method: { type: ['string', 'null'], description: 'Payment method id or name; null clears.' },
        region: { type: ['string', 'null'], description: 'ISO region code; null clears.' },
        renewal: { type: 'string', enum: ['manual', 'auto'], description: 'Keep manual (default) or switch back to auto-renewal.' },
        settled: obj({ amount: { type: 'number', minimum: 0 }, currency: { type: 'string' } }, ['amount', 'currency']),
        note: { type: 'string' },
      }),
      keep_previous_until: {
        ...DATE,
        description: 'action=switch only: the previous phase keeps running until this date (after `at`), overlapping the new one.',
      },
      earlier_until: { ...DATE, description: 'action=earlier only: the earlier phase ended on this date (a gap before the next one).' },
      upgrade: obj(
        {
          renewal: { type: 'string', enum: ['reset', 'keep'] },
          amount: { type: 'number', minimum: 0, description: 'What was actually paid on `at`, in the plan currency; defaults to upgrade_quote.' },
        },
        ['renewal'],
      ),
      shift_billing: SHIFT_BILLING,
      dry_run: drySchema,
    },
    ['subscription', 'action', 'at'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const act = String(a.action);
    const s = findSub(st, a.subscription, { exact: act === 'remove' || act === 'drop' });
    const at = date(a.at, 'at');
    const up = a.upgrade as { renewal?: unknown; amount?: unknown } | undefined;
    if (up && (act !== 'switch' || a.keep_previous_until != null || (up.renewal !== 'reset' && up.renewal !== 'keep')))
      throw new Error(t('mcp.error.invalidInput', { field: 'upgrade (action=switch without keep_previous_until; renewal reset|keep)' }));
    if (act === 'edit' || act === 'remove') {
      const phases = s.phases?.length ? s.phases : [{ ...s, phases: undefined }];
      const index = phases.findIndex((p) => p.start === at);
      if (index < 0 || (act === 'remove' && phases.length < 2)) throw new Error(t('mcp.error.invalidTarget'));
      const patch = { ...((a.set ?? {}) as Record<string, unknown>) };
      if ('method' in patch) {
        patch.methodId = methodRef(st, patch.method) ?? null;
        delete patch.method;
      }
      if ('points_price' in patch) {
        if ('price' in patch) throw new Error(t('mcp.error.invalidInput', { field: 'set.price / set.points_price (mutually exclusive)' }));
        const targetMethodId = 'methodId' in patch ? (patch.methodId == null ? undefined : String(patch.methodId)) : phases[index].methodId;
        const targetCurrency = patch.currency ? String(patch.currency).toUpperCase() : phases[index].currency;
        const pm = resolvePointsWallet(st, targetMethodId, targetCurrency, 'set.points_price');
        patch.price = fromPoints(num(patch.points_price, 'set.points_price'), pm.points);
        delete patch.points_price;
      }
      if ('intro' in patch && patch.intro != null) {
        const targetMethodId = 'methodId' in patch ? (patch.methodId == null ? undefined : String(patch.methodId)) : phases[index].methodId;
        const targetCurrency = patch.currency ? String(patch.currency).toUpperCase() : phases[index].currency;
        patch.intro = resolvePointsIntro(patch.intro as Record<string, unknown>, st, targetMethodId, targetCurrency, 'set.intro');
      }
      if (patch.currency) validateCurrency(st, String(patch.currency));
      if (patch.contract != null) patch.contract = contractInput(patch.contract);
      if ('bundle' in patch) patch.bundle = patch.bundle == null ? null : bundleInput(st, patch.bundle);
      if (a.shift_billing != null && (act !== 'edit' || patch.start == null))
        throw new Error(t('mcp.error.invalidInput', { field: 'shift_billing requires set.start' }));
      // 改开始日走网页同一个 movePhaseStart（保留扣款锚点）；其余字段再按新开始日修改
      const { start: moveTo, ...rest } = patch;
      const moved =
        act === 'edit' && moveTo != null && moveTo !== at ? movePhaseStart(s, at, date(moveTo, 'set.start'), { shiftBilling: a.shift_billing === true }) : s;
      const target = act === 'edit' && moveTo != null ? String(moveTo) : at;
      const after = act === 'remove' ? removePhase(s, index) : Object.keys(rest).length ? editPhase(moved, target, rest) : moved;
      return {
        ...(await commit(ctx, st, today, after, a.dry_run, [act])),
        ...outsidePayments(s, moved),
        affected_estimated_charges: affectedPriceCharges(s, after, today),
        before: phases[index],
        after: act === 'remove' ? null : (after.phases?.find((p) => p.start === target) ?? phaseSubs(after).find((p) => p.start === target)),
        references: { subscription: s.id, phase: at, removed_payments: act === 'remove' ? (phases[index].payments ?? []) : [] },
      };
    }
    if (act === 'confirm') return commit(ctx, st, today, confirmPlan(s, at), a.dry_run, ['confirm_plan']);
    if (act === 'drop') return commit(ctx, st, today, dropPlan(s, at, st.subscriptions), a.dry_run, ['drop_plan']);
    if (act === 'renew') {
      const cur = currentPhase(s, today);
      const p = (a.plan as Record<string, unknown> | undefined) ?? {};
      const r = (a.renew as Record<string, unknown> | undefined) ?? {};
      const rawPrice = r.price ?? p.price;
      const rawPointsPrice = r.points_price ?? p.points_price;
      if (rawPrice != null && rawPointsPrice != null)
        throw new Error(t('mcp.error.invalidInput', { field: 'renew.price / renew.points_price (mutually exclusive)' }));
      if (r.paid_amount != null && r.points_paid_amount != null)
        throw new Error(t('mcp.error.invalidInput', { field: 'renew.paid_amount / renew.points_paid_amount (mutually exclusive)' }));
      const methodId = 'method' in r ? methodRef(st, r.method) : 'method' in p ? methodRef(st, p.method) : cur.methodId;
      const explicitCurrency = (str(r.currency) ?? str(p.currency))?.toUpperCase();
      const needsPts = rawPointsPrice != null || r.points_paid_amount != null;
      const ptsWallet = needsPts
        ? resolvePointsWallet(st, methodId, explicitCurrency, rawPointsPrice != null ? 'renew.points_price' : 'renew.points_paid_amount')
        : undefined;
      const currency = (explicitCurrency ?? ptsWallet?.currency ?? cur.currency).toUpperCase();
      if (!st.fx.rates[currency]) throw new Error(t('mcp.error.unsupportedCurrency', { code: currency }));
      const cyc = (r.cycle ?? p.cycle ?? cur.cycle) as { unit?: Subscription['cycle']['unit']; every?: number };
      if (!cyc?.unit) throw new Error(t('mcp.error.invalidInput', { field: 'renew.cycle' }));
      const nextCycle: Subscription['cycle'] = { unit: cyc.unit, every: Math.max(1, Number(cyc.every ?? 1)) };
      const cycleChanged = nextCycle.unit !== cur.cycle.unit || nextCycle.every !== cur.cycle.every;
      const currencyChanged = currency !== cur.currency;
      if ((cycleChanged || currencyChanged) && rawPrice == null && rawPointsPrice == null)
        throw new Error(t('mcp.error.invalidInput', { field: 'renew.price' }));
      const price =
        rawPointsPrice != null
          ? fromPoints(num(rawPointsPrice, 'renew.points_price'), ptsWallet!.points)
          : rawPrice != null
            ? num(rawPrice, 'renew.price')
            : cur.price;
      const paidAmount =
        r.points_paid_amount != null
          ? fromPoints(num(r.points_paid_amount, 'renew.points_paid_amount'), ptsWallet!.points)
          : r.paid_amount != null
            ? num(r.paid_amount, 'renew.paid_amount')
            : undefined;
      const settledRaw = r.settled as { amount: unknown; currency: unknown } | undefined;
      const settledCcy = settledRaw ? String(settledRaw.currency).toUpperCase() : undefined;
      if (settledCcy && !st.fx.rates[settledCcy]) throw new Error(t('mcp.error.unsupportedCurrency', { code: settledCcy }));
      const region = 'region' in r ? str(r.region)?.toUpperCase() : 'region' in p ? str(p.region)?.toUpperCase() : cur.region;
      const after = renewManual(
        s,
        {
          payDate: at,
          anchor: (r.anchor as 'payDate' | 'due' | undefined) ?? undefined,
          price,
          paidAmount,
          currency,
          cycle: nextCycle,
          periods: r.periods != null ? Number(r.periods) : undefined,
          methodId,
          region,
          renewal: (r.renewal as 'manual' | 'auto' | undefined) ?? 'manual',
          settled: settledRaw ? { amount: num(settledRaw.amount, 'renew.settled.amount'), currency: settledCcy! } : undefined,
          note: str(r.note) ?? str(p.note),
        },
        today,
        st.subscriptions,
      );
      return commit(ctx, st, today, after, a.dry_run, ['renew']);
    }
    const p = a.plan as Record<string, unknown> | undefined;
    if (!p) throw new Error(t('mcp.error.needPlan'));
    const cur = currentPhase(s, today);
    const bundle = 'bundle' in p ? bundleInput(st, p.bundle) : act === 'switch' ? cur.bundle : undefined;
    const parent = bundle ? st.subscriptions.find((x) => x.id === bundle.parentId) : undefined;
    const parentCur = parent ? currentPhase(parent, today) : undefined;
    const hasPlanPrice = p.price != null;
    const hasPlanPoints = p.points_price != null;
    if (hasPlanPrice === hasPlanPoints) throw new Error(t('mcp.error.invalidInput', { field: 'plan: pass exactly one of price or points_price' }));
    const explicitCurrency = str(p.currency)?.toUpperCase();
    const methodIdForPts = 'method' in p ? methodRef(st, p.method) : cur.methodId;
    const planPts = hasPlanPoints ? resolvePointsWallet(st, methodIdForPts, explicitCurrency, 'plan.points_price') : undefined;
    const price = planPts ? fromPoints(num(p.points_price, 'plan.points_price'), planPts.points) : num(p.price, 'plan.price');
    // Keep existing bundle inheritance. Only a missing field can default to the current phase.
    const fallback = act === 'switch' && p.currency === undefined ? cur.currency : '';
    const currency = (explicitCurrency ?? planPts?.currency ?? parentCur?.currency ?? fallback).toUpperCase();
    if (!currency) throw new Error(t('mcp.error.invalidInput', { field: 'plan.currency' }));
    const cyc = (p.cycle ?? parentCur?.cycle) as { unit?: Subscription['cycle']['unit']; every?: number } | undefined;
    if (!cyc?.unit) throw new Error(t('mcp.error.invalidInput', { field: 'plan.cycle' }));
    const freeBundle = isFreeBundlePhase({ bundle, price });
    const plan = {
      price,
      currency,
      cycle: { unit: cyc.unit, every: Math.max(1, Number(cyc.every ?? 1)) },
      ...(bundle ? { bundle } : {}),
      ...(p.billing === 'postpaid' ? { billing: 'postpaid' as const } : {}),
      ...(p.renewal === 'manual' ? { renewal: 'manual' as const } : {}),
      methodId: 'method' in p ? methodRef(st, p.method) : freeBundle ? undefined : cur.methodId,
      region: str(p.region)?.toUpperCase(),
      note: str(p.note),
      planned: p.planned ? true : undefined,
    };
    if (!st.fx.rates[plan.currency]) throw new Error(t('mcp.error.unsupportedCurrency', { code: plan.currency }));
    if (act === 'earlier')
      return commit(ctx, st, today, prependPlan(s, at, plan, a.earlier_until != null ? date(a.earlier_until, 'earlier_until') : undefined), a.dry_run, [act]);
    const keep = act === 'switch' && a.keep_previous_until != null ? date(a.keep_previous_until, 'keep_previous_until') : undefined;
    const quote = act === 'switch' && !keep && !plan.planned ? upgradeQuote(s, at, plan, today, st.subscriptions) : undefined;
    const after =
      act === 'resume'
        ? resume(s, at, plan)
        : up
          ? upgradePlan(s, at, plan, today, up.renewal as 'reset' | 'keep', up.amount != null ? num(up.amount, 'upgrade.amount') : undefined, st.subscriptions)
          : switchPlan(s, at, plan, keep);
    return {
      ...(await commit(ctx, st, today, after, a.dry_run, keep ? [act, 'keep_previous_until'] : up ? [act, 'upgrade'] : [act])),
      ...(quote
        ? {
            upgrade_quote: {
              paid: quote.paid,
              period_days: quote.days,
              unused_days: quote.unusedDays,
              credit: quote.credit,
              reset_first_payment: quote.reset,
              keep: quote.keep ? { adjustment: quote.keep.amount, next_charge: quote.keep.nextCharge } : null,
            },
          }
        : {}),
    };
  },
};

export const set_status: Tool = {
  name: 'set_status',
  description:
    'Mark as trial (action=trial, trial_end is the first paid charge date; null clears; stopped subscriptions must resume a new phase first); pause (recoverable); cancel with immediate=false (default): do not renew after at, the last service day; cancel with immediate=true: voluntarily stop using it on at; terminate: provider disabled access on at, with optional reason. Immediate cancel and terminate compute the original paidThrough and accept an optional refund (positive amount, stored negative in the subscription currency; settled is the actual card refund). Omit refund when no refund information was supplied; never invent one. The tool derives paidThrough from the existing billing history, so the user need not confirm automatically inferred charges before you stop it. Inferred charges in a stopped gap disappear when the status and resumed phase dates change; do not delete or ask to confirm those estimates as if they were recorded payments. When the user supplies both the termination date and the later restart date/price/cycle, terminate at the supplied date, then change_plan action=resume; no optional refund clarification is required to make those known changes. Preview includes paidThrough, suggestedRefund, unusedDays, unusedValue and wastedDays. Reactivate clears pause, stop and end, including a provider termination, as if the stop never happened: use it only when the stop was recorded by mistake. Recorded refunds stay; delete a refund that was also recorded by mistake separately. When service really stopped and later restarted, use change_plan action=resume to add a new phase instead. To correct an existing stop (date, non-renewal vs immediate cancel, reason, refund) pass edit=true with action=cancel|terminate; omitted fields keep the recorded values and a provider termination stays terminate. An undated stop needs its real date in at. cancel / terminate never assume today for a subscription that started or was charged before today: pass the actual date in at, or at=null when the user only knows it has stopped (stored as cancelled / terminated with no end or stop date; no refund or reason then).',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      action: { type: 'string', enum: ['pause', 'cancel', 'terminate', 'reactivate', 'trial'] },
      at: {
        ...DATE,
        type: ['string', 'null'],
        description:
          'Non-immediate cancel: last service day. Immediate cancel / terminate: actual stop day. Required for cancel / terminate when the subscription started or has charges before today; null = stopped on an unknown date. pause / trial default to today.',
      },
      trial_end: { ...DATE, type: ['string', 'null'], description: 'trial only: first paid charge date; null clears, omitted preserves the existing value.' },
      immediate: { type: 'boolean', default: false, description: 'cancel only: stop using the service immediately instead of non-renewal.' },
      reason: { type: 'string', description: 'Optional provider termination reason; terminate only.' },
      refund: {
        ...obj(
          {
            amount: { type: 'number', minimum: 0 },
            date: DATE,
            currency: { type: 'string', description: 'Must equal the subscription currency; usually omit.' },
            settled: obj({ amount: { type: 'number', minimum: 0 }, currency: { type: 'string' } }, ['amount', 'currency']),
          },
          ['amount'],
        ),
        type: ['object', 'null'],
        description: 'Immediate cancel / terminate only. With edit=true it replaces the latest stop refund; null removes it; omitted keeps it.',
      },
      edit: {
        type: 'boolean',
        default: false,
        description:
          'Correct an already stopped subscription with action=cancel|terminate: change the stop date (at; omitted keeps it), non-renewal vs immediate cancel, reason or refund. Provider termination cannot become cancel.',
      },
      notes: {
        type: ['string', 'null'],
        description: 'Optional subscription notes to update alongside the status change; null clears.',
      },
      dry_run: drySchema,
    },
    ['subscription', 'action'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription);
    const act = String(a.action);
    const stopping = act === 'cancel' || act === 'terminate';
    const withNotes = (sub: Subscription): Subscription => ('notes' in a ? { ...sub, notes: a.notes == null ? undefined : str(a.notes) } : sub);
    const noteTag = 'notes' in a ? ['notes'] : [];
    // 买断没有续费：不存在暂停或到期不续；要记录停用须走带日期的 terminate / 立即 cancel
    if (s.cycle.unit === 'lifetime' && (act === 'pause' || (stopping && a.at === null) || (act === 'cancel' && a.immediate !== true)))
      throw new Error(t('mcp.error.lifetimeNoRenewal'));
    // 修改已有停用：与网页停用表单同一套（先重开再停用），省略的字段保留原值
    if (a.edit === true) {
      if (!stopping) throw new Error(t('mcp.error.invalidStop'));
      if (a.at === null) throw new Error(t('mcp.error.editStopDate'));
      const next = editStop(
        s,
        {
          mode: act === 'terminate' ? 'terminate' : a.immediate === true ? 'cancel' : 'nonrenew',
          date: a.at === undefined ? undefined : date(a.at, 'at'),
          reason: 'reason' in a ? (str(a.reason) ?? null) : undefined,
          refund: a.refund === null ? null : a.refund ? refundInput(a.refund) : undefined,
        },
        today,
        st.subscriptions,
      );
      return commit(ctx, st, today, withNotes(next), a.dry_run, [act, 'edit_stop', ...noteTag]);
    }
    // 停用不默认今天：已经开始或付过钱的订阅，今天未必是真实的停用日，需显式给出（或 null 表示日期未知）
    if (stopping && a.at === undefined) {
      const paid = allPayments(s).some((p) => p.date < today);
      if (paid || s.start < today) throw new Error(t('mcp.error.stopDateRequired'));
    }
    if (stopping && a.at === null) {
      if (a.refund || a.reason) throw new Error(t('mcp.error.unknownStopDetails'));
      return commit(ctx, st, today, withNotes(stopUndated(s, act === 'terminate' ? 'terminate' : 'cancel', today, st.subscriptions)), a.dry_run, [
        act,
        'date_unknown',
        ...noteTag,
      ]);
    }
    const at = date(a.at ?? undefined, 'at', today);
    let next: Subscription;
    if (act === 'reactivate') next = reactivate(s);
    else if (act === 'terminate' || (act === 'cancel' && a.immediate === true)) {
      next = stopSubscription(
        s,
        today,
        act === 'terminate' ? 'terminate' : 'cancel',
        at,
        str(a.reason),
        a.refund ? refundInput(a.refund, at) : undefined,
        st.subscriptions,
      );
    } else {
      if (['ended', 'terminated'].includes(effectiveStatus(s, today)) || s.stop) throw new Error(t('mcp.error.subscriptionEnded'));
      if (act === 'trial')
        next = {
          ...s,
          status: 'trial',
          pausedAt: undefined,
          trialEnd: 'trial_end' in a ? (a.trial_end == null ? undefined : date(a.trial_end, 'trial_end')) : s.trialEnd,
        };
      else if (act === 'pause') next = { ...s, status: 'paused', pausedAt: a.at == null ? pauseDay(s, today) : at };
      else if (act === 'cancel') {
        if (a.refund) throw new Error(t('mcp.error.invalidStop'));
        next = cancelAtEnd(s, at, today, st.subscriptions);
      } else throw new Error(t('mcp.error.invalidStop'));
    }
    return commit(ctx, st, today, withNotes(next), a.dry_run, [act, ...noteTag]);
  },
};

export const record_payment: Tool = {
  name: 'record_payment',
  description:
    "Record or replace an actual charge (replace={date,index}, same-day zero-based index; phase selects overlapping history), refund (positive amount — stored negative; total refunds cannot exceed the current period paid amount), adjustment or failed charge for a subscription, in the subscription’s currency. For active manual-renewal subscriptions, use change_plan with action=renew to record a renewal and extend its expiry date (use kind refund/adjust/failed here for non-renewal entries). Optional currency must equal the selected phase currency for every kind (charge, refund, adjust, failed); a different card currency belongs in settled. settled = what the card was actually charged in another currency (e.g. TRY subscription billed in USD). method = payment method (id or name) used for this one charge when it differs from the phase’s method; null clears it; omitted keeps a replaced charge’s own method. funding = one order paid from several sources (amounts in the subscription currency summing to amount, e.g. 178.80 = card 168.05 + balance 10.75); wallet balances are reduced by each part. funding and method are exclusive; null clears a split; omitted keeps a replaced charge’s split. periods = bill dates this charge settles, only for subscriptions with settlement 'separate' (one payment may settle several bills, a bill may take several payments); omitted pays the oldest unpaid bills first; null clears; omitted keeps a replaced charge’s periods. When the user pays several bills late in one payment, or pays future bills ahead, on a subscription without settlement 'separate', first switch it with update_subscription set.settlement='separate' (settledBefore = the first unpaid bill), then record the payment with periods; do not delete or rewrite inferred charges to fake the timing. Rejects same-day same-amount duplicates unless allow_duplicate. For a new payment amount is required. For replace send only fields to change. Omitted date, amount, kind, note and settled stay unchanged. Set note or settled to null to clear. estimated_settled and suggested_funding are previews only. A split estimate refers to the fallback card portion.",
  write: true,
  inputSchema: obj(
    {
      replace: obj({ date: DATE, index: { type: 'integer', minimum: 0 } }, ['date', 'index']),
      subscription: SUBREF,
      date: { ...DATE, description: 'Defaults to today.' },
      amount: { type: 'number', minimum: 0 },
      currency: {
        type: 'string',
        description: 'Must equal the subscription / selected phase currency for every kind; usually omit. Use settled for a different card currency.',
      },
      kind: {
        type: 'string',
        enum: ['charge', 'refund', 'adjust', 'failed'],
        description: 'Defaults to charge for new payments. Omit to keep the original kind on edits.',
      },
      settled: nullable(obj({ amount: { type: 'number' }, currency: { type: 'string' } }, ['amount', 'currency'])),
      method: { type: ['string', 'null'], description: 'Payment method id or name for this single charge; null clears it.' },
      funding: FUNDING,
      periods: {
        type: ['array', 'null'],
        items: DATE,
        description: 'Bill dates settled by this charge (settlement separate only).',
      },
      note: { type: ['string', 'null'] },
      allow_duplicate: { type: 'boolean', default: false },
      phase: {
        ...DATE,
        description: 'Start date of the phase this payment belongs to; only needed when two phases overlap on that date (defaults to the latest-started one).',
      },
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription);
    const replace = a.replace as { date: string; index: number } | undefined;
    const phase = a.phase != null ? date(a.phase, 'phase') : undefined;
    // Sync replays complete editor records. Assistant and MCP edits are patches.
    const previous = replace && !ctx.store ? paymentsOn(s, today, replace.date, phase, st.subscriptions)[replace.index] : undefined;
    if (replace && !ctx.store && !previous) throw new Error(t('mcp.error.invalidTarget'));
    if (!previous && a.amount == null) throw new Error(t('mcp.error.invalidInput', { field: 'amount' }));
    const d = date(a.date, 'date', previous?.date ?? today);
    const kind = str(a.kind) ?? previous?.kind ?? (previous && previous.amount < 0 ? 'refund' : 'charge');
    const targetPhase = a.phase ? phaseSubs(s).find((p) => p.start === a.phase) : currentPhase(s, d);
    if (
      !a.replace &&
      kind === 'charge' &&
      targetPhase &&
      isManual(targetPhase) &&
      !targetPhase.end &&
      !targetPhase.stop &&
      effectiveStatus(s, today) === 'active'
    ) {
      throw new Error(t('mcp.error.manualUseRenew'));
    }
    const sign = kind === 'refund' ? -1 : 1;
    const amount = sign * Math.abs(num(a.amount ?? previous?.amount, 'amount'));
    // 按实际付款日找：账单与缴费分开记时，权责口径的 charge 落在账单日；提前记下的未来付款也算推算，由下面的 isRecorded 把关
    const existing = cashChargesBetween(s, d, d, today).filter((c) => (!c.projected || d > today) && Math.abs(c.amount - amount) < 0.005);
    if (a.periods != null && (!Array.isArray(a.periods) || !isSeparate(currentPhase(s, d)))) throw new Error(t('mcp.error.invalidInput', { field: 'periods' }));
    const isRecorded = allPayments(s).some((p) => p.date === d && Math.abs(p.amount - amount) < 0.005);
    // Failed attempts do not appear in cash totals. Retrying the same assistant
    // instruction must not silently append another failed entry.
    const repeatedFailure =
      ctx.access?.client === 'assistant' &&
      kind === 'failed' &&
      allPayments(s).some((p) => p.kind === 'failed' && p.date === d && Math.abs(p.amount - amount) < 0.005);
    if (((isRecorded && existing.length) || repeatedFailure) && !a.allow_duplicate && !a.replace)
      throw new Error(t('mcp.error.duplicatePayment', { date: d, amount }));
    const st2 = (a.settled === undefined ? previous?.settled : a.settled) as { amount: unknown; currency: unknown } | undefined;
    if (a.funding != null && a.method != null) throw new Error(t('core.subError.funding'));
    const pay: Payment = {
      date: d,
      currency: str(a.currency)?.toUpperCase() ?? (d === previous?.date ? previous?.currency : undefined),
      amount,
      kind: kind === 'charge' ? undefined : (kind as Payment['kind']),
      settled: st2 ? { amount: sign * Math.abs(num(st2.amount, 'settled.amount')), currency: String(st2.currency).toUpperCase() } : undefined,
      note: a.note === undefined ? previous?.note : str(a.note),
      // 只有显式给了 method（含 null）才带这个键；不给时改写沿用原来那一笔的支付方式
      ...(a.method !== undefined ? { methodId: a.method === null ? undefined : methodRef(st, a.method) } : {}),
      // 拆分同理：给了（含 null）才带键；给了拆分就清掉单独的支付方式
      ...(a.funding !== undefined ? { funding: fundingOf(st, a.funding, sign) } : {}),
      ...(a.funding != null ? { methodId: undefined } : {}),
      ...(a.periods !== undefined ? { periods: a.periods === null ? undefined : (a.periods as unknown[]).map((x, i) => date(x, `periods[${i}]`)) } : {}),
    };
    const methodId = ('methodId' in pay ? pay.methodId : previous?.methodId) ?? targetPhase?.methodId;
    const method = st.methods.find((x) => x.id === methodId);
    const split = 'funding' in pay ? pay.funding : previous?.funding;
    const preview =
      method &&
      (a.dry_run || method.fee || method.fallbackMethodId) &&
      !pay.settled &&
      !split?.length &&
      kind !== 'failed' &&
      !s.proxy?.charged?.some((x) => x.charge === d && x.amount != null)
        ? paymentEstimate(st, method, amount, pay.currency ?? targetPhase?.currency ?? s.currency, d, today, s.id)
        : {};
    return {
      ...preview,
      ...(await commit(ctx, st, today, savePayment(s, today, pay, replace, phase, st.subscriptions), a.dry_run, ['payment'])),
      payment: { ...pay, currency: pay.currency ?? targetPhase?.currency },
    };
  },
};

export const delete_payment: Tool = {
  name: 'delete_payment',
  description: 'Delete one recorded payment of a subscription by date (index picks among several on the same day, 0-based).',
  write: true,
  destructive: true,
  inputSchema: obj(
    {
      subscription: SUBREF_EXACT,
      date: DATE,
      index: { type: 'integer', default: 0 },
      phase: { ...DATE, description: 'Start date of the phase holding the payment, when two phases overlap.' },
      dry_run: drySchema,
    },
    ['subscription', 'date'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription, { exact: true });
    return commit(
      ctx,
      st,
      today,
      deletePayment(s, today, date(a.date, 'date'), Number(a.index ?? 0), a.phase != null ? date(a.phase, 'phase') : undefined, st.subscriptions),
      a.dry_run,
      ['delete_payment'],
    );
  },
};

function findPerk(owner: Subscription, ref: string) {
  const perks = owner.perks ?? [];
  const id = perks.find((p) => p.id === ref);
  if (id) return id;
  const hits = perks.filter((p) => p.name.trim().toLowerCase() === ref.trim().toLowerCase());
  if (hits.length !== 1) throw new Error(t('mcp.error.invalidInput', { field: 'perk: ' + ref }));
  return hits[0];
}

export const record_resale: Tool = {
  name: 'record_resale',
  write: true,
  description:
    'Record resale proceeds from a perk or bundled subscription. Upsert by stable id, or delete by delete_id. date is the receipt date; for_date identifies the entitlement phase. Confirm ambiguous ownership with owner. Preview returns the posting subscription and before/after net cost.',
  inputSchema: obj(
    {
      subscription: SUBREF,
      date: DATE,
      for_date: nullable(DATE),
      owner: SUBREF,
      amount: { type: 'number', minimum: 0 },
      currency: { type: 'string' },
      item: { type: 'string' },
      perk: { type: ['string', 'null'] },
      id: { type: 'string' },
      delete_id: { type: 'string' },
      note: { type: 'string' },
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const target = findSub(st, a.subscription, { exact: !!a.delete_id });
    const child = hasAnyBundleLink(target);
    const validOwnerIds = new Set<string>([target.id]);
    for (const p of phaseSubs(target)) {
      if (p.bundle?.parentId) {
        const parent = validBundleParent(target.id, p.bundle.parentId, st.subscriptions);
        if (parent) validOwnerIds.add(parent.id);
      }
    }
    const explicitOwner = a.owner !== undefined ? findSub(st, a.owner, { exact: true }) : undefined;
    if (explicitOwner && !validOwnerIds.has(explicitOwner.id)) throw new Error(t('mcp.error.invalidInput', { field: 'owner' }));
    const ref = str(a.delete_id ?? a.id);
    const existingHits = ref ? st.subscriptions.flatMap((s) => (s.resales ?? []).filter((r) => r.id === ref).map((r) => ({ owner: s, resale: r }))) : [];
    const matchingHit = existingHits.find(
      (h) => (h.owner.id === target.id || h.resale.subId === target.id) && (!explicitOwner || h.owner.id === explicitOwner.id),
    );
    if (existingHits.length && !matchingHit) throw new Error(t('mcp.error.invalidInput', { field: a.delete_id !== undefined ? 'delete_id' : 'id' }));

    let owner = matchingHit?.owner ?? explicitOwner ?? target;
    if (!matchingHit && !explicitOwner && child) {
      const day = date(a.date, 'date', today);
      const forDate = a.for_date == null ? undefined : date(a.for_date, 'for_date');
      const resolved = resolveResaleOwner(target, st.subscriptions, day, forDate);
      if (resolved.kind === 'ambiguous' || (resolved.crossPhase && !forDate)) {
        const candidates = resolved.kind === 'ambiguous' ? resolved.candidates : [target, resolved.owner];
        throw new Error(t('mcp.error.resaleOwner', { list: candidates.map((s) => s.name + ' (' + s.id + ')').join(', ') }));
      }
      owner = resolved.owner;
    }
    if (target.proxy || owner.proxy) throw new Error(t('core.subError.resaleProxy'));
    const list = owner.resales ?? [];
    const fromChild = target.id !== owner.id;
    if (a.perk !== undefined && (child || fromChild)) throw new Error(t('mcp.error.invalidInput', { field: 'perk' }));
    const perk = a.perk == null ? undefined : findPerk(owner, String(a.perk));
    let id: string, next: typeof list;
    if (a.delete_id !== undefined) {
      id = String(a.delete_id);
      if (!matchingHit) throw new Error(t('mcp.error.invalidInput', { field: 'delete_id' }));
      next = list.filter((r) => r.id !== id);
    } else {
      const previous = matchingHit?.resale;
      const day = a.date !== undefined ? date(a.date, 'date') : (previous?.date ?? today);
      const forDate = a.for_date === null ? undefined : a.for_date !== undefined ? date(a.for_date, 'for_date') : previous?.forDate;
      const amount = a.amount !== undefined ? num(a.amount, 'amount') : (previous?.amount ?? num(a.amount, 'amount'));
      const currency = (a.currency !== undefined ? (str(a.currency) ?? '') : (previous?.currency ?? currentPhase(owner, day).currency)).toUpperCase();
      if (a.currency !== undefined || !previous) validateCurrency(st, currency);
      const item = a.item !== undefined ? (str(a.item)?.trim() ?? '') : (perk?.name ?? previous?.item ?? (child || fromChild ? target.name : ''));
      if (!item || amount <= 0) throw new Error(t('core.subError.resale'));
      const note = a.note !== undefined ? str(a.note)?.trim() || undefined : previous?.note;
      id = str(a.id) ?? 'rs_' + uid();
      const subId = previous?.subId ?? (fromChild ? target.id : undefined);
      const perkId = a.perk === null ? undefined : (perk?.id ?? previous?.perkId);
      const record = {
        id,
        date: day,
        forDate,
        amount,
        currency,
        item,
        ...(subId ? { subId } : {}),
        ...(perkId ? { perkId } : {}),
        ...(note ? { note } : {}),
      };
      next = previous ? list.map((r) => (r.id === id ? record : r)) : [...list, record];
    }
    const prepared = prepareSubWrite(owner, { ...owner, resales: next }, today, st);
    if (prepared.error !== undefined) throw new Error(prepared.error);
    const after = prepared.sub;
    return persist(ctx, st, today, after, a.dry_run, ['resales'], undefined, {
      resale_id: id,
      source_subscription: target.id,
      owner_subscription: { id: owner.id, name: owner.name },
      resale: (a.delete_id ? list : after.resales)?.find((r) => r.id === id),
      net_cost: { before: netCostOut(st, owner, today), after: netCostOut(st, after, today) },
    });
  },
};

export const record_transfer: Tool = {
  name: 'record_transfer',
  description:
    'Record, replace or delete a transfer of a subscription between owners (e.g. a second-hand VPS): kind=buy is the cash paid to the previous owner when taking it over, kind=sell is the cash received when handing it on. amount is the actual cash (positive), in any currency (converted at the transfer date); do not estimate residual value. Transfers count in lifetime net cost (service charges + buy − sell, averaged over the holding period) and yearly/monthly cash flow, not in MRR, forecasts, wallet runway, refunds or charge counts; a sale inside a stopped phase’s paid period removes its paid-but-unused loss. replace={date,index} edits one (index = zero-based among that date’s transfers, as listed by get_subscription.transfers); delete={date,index} removes one. With replace, omit unchanged values. Set note to null to clear it.',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      kind: { type: 'string', enum: ['buy', 'sell'] },
      date: { ...DATE, description: 'Defaults to today.' },
      amount: { type: 'number', minimum: 0 },
      currency: { type: 'string', description: 'ISO code; defaults to the subscription’s current currency.' },
      note: { type: ['string', 'null'] },
      replace: obj({ date: DATE, index: { type: 'integer', minimum: 0 } }, ['date', 'index']),
      delete: obj({ date: DATE, index: { type: 'integer', minimum: 0 } }, ['date', 'index']),
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription);
    if (s.proxy) throw new Error(t('mcp.error.transferProxy'));
    const list = s.transfers ?? [];
    const locate = (ref: unknown, field: string) => {
      const r = ref as { date: unknown; index: unknown };
      const d = date(r.date, `${field}.date`);
      const at = list.map((x, i) => [x, i] as const).filter(([x]) => x.date === d)[Number(r.index ?? 0)]?.[1];
      if (at == null) throw new Error(t('mcp.error.transferNotFound', { date: d }));
      return at;
    };
    let next: typeof list;
    let transfer: (typeof list)[number] | undefined;
    if (a.delete) {
      const at = locate(a.delete, 'delete');
      next = list.filter((_, i) => i !== at);
    } else {
      const at = a.replace ? locate(a.replace, 'replace') : undefined;
      const previous = at === undefined || ctx.store ? undefined : list[at];
      const kind = str(a.kind) ?? previous?.kind;
      if (kind !== 'buy' && kind !== 'sell') throw new Error(t('mcp.error.invalidInput', { field: 'kind' }));
      const amount = num(a.amount ?? previous?.amount, 'amount');
      if (!(amount > 0)) throw new Error(t('core.subError.transfer'));
      const currency = (str(a.currency) ?? previous?.currency ?? currentPhase(s, today).currency).toUpperCase();
      validateCurrency(st, currency);
      const note = a.note === undefined ? previous?.note : str(a.note)?.trim();
      const item = { kind, date: date(a.date, 'date', previous?.date ?? today), amount, currency, ...(note ? { note } : {}) } as const;
      transfer = item;
      if (at !== undefined) {
        next = list.map((x, i) => (i === at ? item : x));
      } else next = [...list, item];
    }
    return { ...(await commit(ctx, st, today, { ...s, transfers: cleanTransfers(next) }, a.dry_run, [a.delete ? 'delete_transfer' : 'transfer'])), transfer };
  },
};

const METER_INPUT = obj(
  {
    id: { type: 'string', description: 'Existing meter id to update; omit to match by name or create a new meter.' },
    name: { type: 'string', description: 'Free text, e.g. Electricity, Mileage, Egress traffic.' },
    unit: { type: 'string', description: 'Free text, e.g. kWh, km, GB, times, L; may be empty.' },
    kind: {
      type: 'string',
      enum: ['usage', 'reading'],
      description: 'usage (default) = the amount used in that period; reading = a cumulative counter (odometer, meter reading), usage = this − previous.',
    },
    link: {
      ...obj(
        {
          subscription: { type: 'string', description: 'Subscription id or exact name that owns the meter.' },
          meter: { type: 'string', description: 'Meter id or exact name on that subscription.' },
        },
        ['subscription', 'meter'],
      ),
      description:
        'Link a meter owned by another subscription instead of storing values here (same mileage for car insurance and a charger). Name, unit and kind follow the source; only for new meters.',
    },
  },
  [],
);

/** 指标引用：id，或名称（不区分大小写，须唯一） */
function findMeter(meters: Meter[], ref: string): Meter {
  const byId = meters.find((m) => m.id === ref);
  if (byId) return byId;
  const hits = meters.filter((m) => m.name.trim().toLowerCase() === ref.trim().toLowerCase());
  if (hits.length === 1) return hits[0];
  throw new Error(t('mcp.error.meterNotFound', { q: ref, list: meters.map((m) => t('mcp.item', { name: m.name, id: m.id })).join(t('mcp.sep')) || '—' }));
}

export const set_meters: Tool = {
  name: 'set_meters',
  description:
    'Define custom business meters on a subscription (anything the user tracks per period: electricity of a utility bill, car mileage, server egress traffic, calls…). Names and units are free text; nothing is built in. Each item in meters updates the meter with that id (or the same name, case-insensitive) or creates a new one; omitted fields keep their values. remove = meter ids to delete — their values are cleared from every reading and readings left empty are deleted (subscription must then be an id or exact name). An item with link shares a meter owned by another subscription; its values stay on the owner, and a meter other subscriptions link to cannot be removed. Record values with add_readings; get_subscription.meters returns per-period usage, totals and unit price (period charges ÷ usage).',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      meters: { type: 'array', maxItems: 50, items: METER_INPUT },
      remove: { type: 'array', maxItems: 50, items: { type: 'string' }, description: 'Meter ids to delete together with their recorded values.' },
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const inputs = (a.meters as Array<Record<string, unknown>> | undefined) ?? [];
    const remove = (a.remove as string[] | undefined) ?? [];
    if (!inputs.length && !remove.length) throw new Error(t('mcp.error.invalidInput', { field: 'meters' }));
    const s = findSub(st, a.subscription, { exact: remove.length > 0 });
    let next: Subscription = s;
    for (const id of remove) {
      if (!(next.meters ?? []).some((m) => m.id === id))
        throw new Error(
          t('mcp.error.meterNotFound', { q: id, list: (s.meters ?? []).map((m) => t('mcp.item', { name: m.name, id: m.id })).join(t('mcp.sep')) || '—' }),
        );
      next = removeMeter(next, id);
    }
    const meters = [...(next.meters ?? [])];
    // 关联指标存的名称只是快照，按名字找时用来源的现名
    const shown = new Map((meterView(next, st.subscriptions).meters ?? []).map((m) => [m.id, m.name]));
    for (const input of inputs) {
      const id = str(input.id);
      const link = input.link as { subscription?: unknown; meter?: unknown } | undefined;
      if (link) {
        const owner = findSub(st, link.subscription, { exact: true });
        const source = findMeter(owner.meters ?? [], String(link.meter ?? ''));
        const taken = new Set(meters.map((m) => m.id));
        const { link: _l, ...shape } = source;
        meters.push({ ...shape, id: id ?? stableId('m', `${s.id}|${owner.id}|${source.id}`, taken), link: { subId: owner.id, meterId: source.id } });
        continue;
      }
      const name = str(input.name)?.trim();
      const at = meters.findIndex((m) =>
        id ? m.id === id : !!name && (m.link ? (shown.get(m.id) ?? m.name) : m.name).trim().toLowerCase() === name.toLowerCase(),
      );
      const kind = input.kind === 'reading' ? 'reading' : input.kind === 'usage' ? undefined : at >= 0 ? meters[at].kind : undefined;
      if (at >= 0) {
        const old = meters[at];
        if (old.link)
          throw new Error(
            t('mcp.error.meterLinked', {
              name: shown.get(old.id) ?? old.name,
              owner: st.subscriptions.find((x) => x.id === old.link!.subId)?.name ?? old.link.subId,
            }),
          );
        const { kind: _k, ...rest } = old;
        meters[at] = { ...rest, ...(name ? { name } : {}), ...(input.unit != null ? { unit: String(input.unit).trim() } : {}), ...(kind ? { kind } : {}) };
        continue;
      }
      if (!name) throw new Error(t('core.subError.meter'));
      const taken = new Set(meters.map((m) => m.id));
      meters.push({ id: id ?? stableId('m', `${s.id}|${name.toLowerCase()}`, taken), name, unit: String(input.unit ?? '').trim(), ...(kind ? { kind } : {}) });
    }
    next = { ...next, meters: meters.length ? meters : undefined };
    return commit(ctx, st, today, next, a.dry_run, [remove.length ? 'remove_meters' : 'meters']);
  },
};

export const add_readings: Tool = {
  name: 'add_readings',
  description:
    'Record custom meter values on a subscription in bulk (e.g. import dozens of electricity bills at once). Each reading has a date (billing period / record day), values = {meter id or exact meter name: number} (only some meters may be filled) and an optional note. A reading with an existing id, or else on a date that already has a reading, is merged: given values overwrite, null removes that value, note replaces (null clears); otherwise a new reading is added. Readings left without values are deleted. delete = reading ids to remove. Define meters first with set_meters. A linked meter takes its values on the subscription that owns it. Values are stored apart from payments; get_subscription.meters derives usage (cumulative readings: this − previous, none on rollback), totals and unit price (actual charges in the period after the previous reading up to this one ÷ usage).',
  write: true,
  inputSchema: obj(
    {
      subscription: SUBREF,
      readings: {
        type: 'array',
        maxItems: 500,
        items: obj(
          {
            id: { type: 'string', description: 'Existing reading id to edit (from get_subscription), or a stable new id.' },
            date: DATE,
            values: { type: 'object', additionalProperties: true, description: 'Meter id or exact name → number (null removes it).' },
            note: { type: ['string', 'null'] },
          },
          ['date'],
        ),
      },
      delete: { type: 'array', maxItems: 500, items: { type: 'string' }, description: 'Reading ids to delete.' },
      dry_run: drySchema,
    },
    ['subscription'],
  ),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const inputs = (a.readings as Array<Record<string, unknown>> | undefined) ?? [];
    const remove = (a.delete as string[] | undefined) ?? [];
    if (!inputs.length && !remove.length) throw new Error(t('mcp.error.invalidInput', { field: 'readings' }));
    const s = findSub(st, a.subscription, { exact: remove.length > 0 });
    const meters = s.meters ?? [];
    if (inputs.length && !meters.length) throw new Error(t('mcp.error.noMeters'));
    // 关联指标存的名称只是快照，按名字找时用来源的现名
    const shownMeters = meterView(s, st.subscriptions).meters ?? meters;
    let list: Reading[] = [...(s.readings ?? [])];
    for (const id of remove) {
      if (!list.some((r) => r.id === id)) throw new Error(t('mcp.error.readingNotFound', { q: id }));
      list = list.filter((r) => r.id !== id);
    }
    inputs.forEach((input, i) => {
      const day = date(input.date, `readings[${i}].date`);
      const id = str(input.id);
      const raw = input.values ?? {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(t('mcp.error.invalidInput', { field: `readings[${i}].values` }));
      const at = list.findIndex((r) => (id ? r.id === id : r.date === day));
      const values: Record<string, number> = at >= 0 ? { ...list[at].values } : {};
      for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
        const m = findMeter(shownMeters, key);
        if (m.link)
          throw new Error(t('mcp.error.meterLinked', { name: m.name, owner: st.subscriptions.find((x) => x.id === m.link!.subId)?.name ?? m.link.subId }));
        if (v === null) delete values[m.id];
        else if (typeof v === 'number' && Number.isFinite(v)) values[m.id] = v;
        else throw new Error(t('mcp.error.notNumber', { what: `readings[${i}].values.${key}` }));
      }
      const note = input.note === undefined ? (at >= 0 ? list[at].note : undefined) : str(input.note)?.trim();
      const item: Reading = {
        id: at >= 0 ? list[at].id : (id ?? stableId('r', `${s.id}|${day}`, new Set(list.map((r) => r.id)))),
        date: day,
        values,
        ...(note ? { note } : {}),
      };
      retainExtensions('Reading', input, item);
      if (at >= 0) list[at] = retainExtensions('Reading', list[at], item);
      else list.push(item);
    });
    list = list.filter((r) => Object.keys(r.values).length > 0);
    return commit(ctx, st, today, { ...s, readings: list.length ? list : undefined }, a.dry_run, [
      remove.length && !inputs.length ? 'delete_readings' : 'readings',
    ]);
  },
};

export const delete_subscription: Tool = {
  name: 'delete_subscription',
  description:
    'Delete a subscription and its whole history. Refused while another subscription links one of its meters or links to it as a bundled parent. Irreversible: always preview with dry_run first; the user confirms.',
  write: true,
  destructive: true,
  inputSchema: obj({ subscription: SUBREF_EXACT, dry_run: drySchema }, ['subscription']),
  async run(a, ctx) {
    const { st, today } = await state(ctx);
    const s = findSub(st, a.subscription, { exact: true });
    const remaining = st.subscriptions.filter((x) => x.id !== s.id);
    const linkError = meterLinkError(st.subscriptions, remaining) ?? bundleLinkError(st.subscriptions, remaining);
    if (linkError) throw new Error(linkError);
    const preview = {
      before: s,
      after: null,
      subscription: row(st, s, today),
      changed: ['deleted'],
      references: {
        phases: s.phases?.length ?? 1,
        payments: (s.payments?.length ?? 0) + (s.phases ?? []).reduce((n, p) => n + (p.payments?.length ?? 0), 0),
        share: s.share ?? null,
        proxy: s.proxy ?? null,
        default_public_hidden: st.settings.publicHidden?.includes(s.id) ?? false,
        linked_children: allChildrenOf(s.id, st.subscriptions).map((c) => ({ id: c.id, name: c.name })),
      },
    };
    return writeLedger(ctx, st, { settings: deleteSubscriptionSettings(st.settings, s.id), deletedSubscriptions: [s.id] }, preview, a.dry_run);
  },
};
