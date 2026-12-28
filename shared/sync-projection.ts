import {
  canonicalJson,
  contentHash,
  projectSettings,
  isSyncedSetting,
  type LedgerCapabilities,
  type LedgerRequirements,
  type SyncViewId,
} from './sync-check.ts';
import type { AppState } from './types.ts';

// Field dictionary for the minimum supported protocol (currently 1.106.0, Build 291).
// Register new fields in SCHEMA_FIELDS. Fold mature fields into this baseline only when raising MIN_CLIENT_PROTOCOL.
export const BASELINE_PROTOCOL = 1;
const frozen = (fields: string) => Object.freeze(fields.split(' '));
export const BASELINE_FIELDS = Object.freeze({
  PaymentMethod: frozen(
    'id name kind currency balance balanceAsOf balanceExpires last4 color region notes lowRunwayDays cashback brand logo logoWide order bank network phone url topUps',
  ),
  TopUp: frozen('date amount cost costCurrency note'),
  Subscription: frozen(
    'id name icon url manageUrl category tags price currency cycle billing settlement settledBefore start estimateFrom billingStart end stop status trialEnd pausedAt pauses methodId region share proxy remindDays expires planned priceHistory phases showOnPublic payments transfers perks resales nextDue intro bonus bundle included bundleAvail meters readings account notes createdAt updatedAt contract renewal chargeLeadDays cancelLeadDays renewalHistory renewalOffsetDays',
  ),
  Phase: frozen(
    'start billingStart end stop price currency cycle billing methodId region priceHistory intro bonus payments nextDue note planned bundle included bundleAvail contract renewal chargeLeadDays cancelLeadDays renewalHistory renewalOffsetDays',
  ),
  Payment: frozen('currency date amount note kind settled methodId funding serviceDate periods'),
  FundingPart: frozen('methodId amount'),
  Cycle: frozen('unit every'),
  Stop: frozen('kind date paidThrough pausedAt reason'),
  Settled: frozen('amount currency'),
  Transfer: frozen('kind date amount currency note'),
  Perk: frozen('id name icon from until cycle used linkedSubId note'),
  Resale: frozen('id date forDate amount currency item perkId subId note'),
  PricePoint: frozen('from amount'),
  Intro: frozen('price until'),
  Bonus: frozen('from until'),
  PauseSpan: frozen('from to'),
  Contract: frozen('start term renew noticeDays'),
  RenewalRule: frozen('from chargeLeadDays cancelLeadDays'),
  BundleLink: frozen('parentId follow'),
  ParentAvailability: frozen('spans pauses undatedStop trial ended cycles'),
  ParentEnd: frozen('kind date stopKind'),
  CycleSpan: frozen('from to cycle'),
  Share: frozen('role seats members ownerName since collectFrom rule'),
  CarRule: frozen('billEvery fee currency'),
  ShareMember: frozen(
    'id personId name share contactVia contact tg source account exempt custom fee feeCurrency feeHistory billEvery firstPeriod firstAmount periodDues restarts anchor receipts waivers note joined left leaveRefund',
  ),
  MemberFeePoint: frozen('share from fee currency billEvery'),
  PeriodDue: frozen('from amount'),
  LeaveRefund: frozen('date amount currency note'),
  Receipt: frozen('id date amount currency periods note opening'),
  Waiver: frozen('id date periods note'),
  Proxy: frozen('personId forName contactVia contact note receipts waivers charged'),
  ProxyCharge: frozen('charge amount currency note'),
  Meter: frozen('id name unit kind link'),
  MeterLink: frozen('subId meterId'),
  Reading: frozen('id date values note base'),
});
export const SCHEMA_OBJECTS = Object.freeze({
  MethodFee: frozen('percent fixed currency foreignOnly'),
  MethodPoints: frozen('unit rate'),
});
const fieldsByEntity = { ...BASELINE_FIELDS, ...SCHEMA_OBJECTS };
type Entity = keyof typeof fieldsByEntity;

export function retainExtensions<T extends object>(entity: Entity, input: object, cleaned: T): T {
  for (const [key, value] of Object.entries(input)) {
    if (!fieldsByEntity[entity].includes(key)) Object.defineProperty(cleaned, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return cleaned;
}

type Nested = Partial<Record<Entity, Record<string, Entity>>>;
const phaseRows = { payments: 'Payment', priceHistory: 'PricePoint', renewalHistory: 'RenewalRule' } as const;
const phaseObjects = {
  cycle: 'Cycle',
  stop: 'Stop',
  contract: 'Contract',
  intro: 'Intro',
  bonus: 'Bonus',
  bundle: 'BundleLink',
  bundleAvail: 'ParentAvailability',
} as const;
const collections: Nested = {
  PaymentMethod: { topUps: 'TopUp' },
  Subscription: {
    ...phaseRows,
    phases: 'Phase',
    pauses: 'PauseSpan',
    transfers: 'Transfer',
    perks: 'Perk',
    resales: 'Resale',
    meters: 'Meter',
    readings: 'Reading',
  },
  Phase: phaseRows,
  Payment: { funding: 'FundingPart' },
  ParentAvailability: { spans: 'PauseSpan', pauses: 'PauseSpan', cycles: 'CycleSpan' },
  Share: { members: 'ShareMember' },
  ShareMember: { feeHistory: 'MemberFeePoint', periodDues: 'PeriodDue', receipts: 'Receipt', waivers: 'Waiver' },
  Proxy: { receipts: 'Receipt', waivers: 'Waiver', charged: 'ProxyCharge' },
};
// Reading.values is a dynamic map of meter ids to numbers.
const subObjects: Nested = {
  PaymentMethod: { fee: 'MethodFee', points: 'MethodPoints' },
  Subscription: { ...phaseObjects, share: 'Share', proxy: 'Proxy' },
  Phase: phaseObjects,
  Payment: { settled: 'Settled' },
  Perk: { cycle: 'Cycle' },
  Contract: { term: 'Cycle' },
  ParentAvailability: { trial: 'Bonus', ended: 'ParentEnd' },
  CycleSpan: { cycle: 'Cycle' },
  Share: { rule: 'CarRule' },
  ShareMember: { leaveRefund: 'LeaveRefund' },
  Meter: { link: 'MeterLink' },
};

export interface FieldDescriptor {
  readonly kind: 'method' | 'sub';
  readonly capability: string;
  readonly field: string;
  /** Optional dotted path through arrays and objects containing the field. */
  readonly collection?: string;
  readonly dependsOn?: readonly string[];
  readonly financial?: boolean;
  readonly compute?: readonly string[];
}
export const SCHEMA_FIELDS: readonly FieldDescriptor[] = [
  { kind: 'method', capability: 'method.fallback.v1', field: 'fallbackMethodId', financial: true },
  { kind: 'method', capability: 'method.fee.v1', field: 'fee', financial: true },
  { kind: 'method', capability: 'method.points.v1', field: 'points', financial: true, dependsOn: ['currency'] },
];
export interface ProjectionContext {
  readonly view: SyncViewId;
  readonly capabilities: LedgerCapabilities;
  readonly policy?: readonly FieldDescriptor[];
}
const loss = { ok: false, code: 'invalid', reason: 'lossy_write', detail: 'Edit would discard protected data' } as const;
export type LiftResult = { ok: true; doc: unknown } | typeof loss;
type Doc = Record<string, unknown>;
const record = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);
const hidden = (key: string, ctx: ProjectionContext) =>
  (ctx.policy ?? SCHEMA_FIELDS).filter((d) => key.startsWith(d.kind + '/') && !ctx.capabilities.schema.includes(d.capability));
function children(doc: Doc, collection: string): Doc[] {
  return collection.split('.').reduce<Doc[]>(
    (rows, key) =>
      rows.flatMap((row) => {
        const value = row[key];
        return Array.isArray(value) ? value.filter(record) : record(value) ? [value] : [];
      }),
    [doc],
  );
}
function present(doc: Doc, d: FieldDescriptor) {
  return (d.collection ? children(doc, d.collection) : [doc]).some((row) => Object.hasOwn(row, d.field));
}
// Registered fields follow their descriptor, including non-financial identity fields.
// Unregistered data remains visible for v1 hashes, but no protocol flag grants write access.
function baseline(key: string, ctx: ProjectionContext) {
  const kind = key.startsWith('method/') ? 'method' : key.startsWith('sub/') ? 'sub' : undefined;
  if (!kind) return;
  const root: Entity = kind === 'method' ? 'PaymentMethod' : 'Subscription';
  const policy = (ctx.policy ?? SCHEMA_FIELDS).filter((d) => d.kind === kind);
  const gated = hidden(key, ctx);
  const visible = (path: string | undefined, field: string) => !gated.some((d) => d.collection === path && d.field === field);
  const known = (entity: Entity, path: string | undefined, field: string) =>
    fieldsByEntity[entity].includes(field) || policy.some((d) => d.collection === path && d.field === field);
  const childPath = (path: string | undefined, field: string) => (path ? path + '.' + field : field);

  function unsupportedValues(doc: Doc) {
    return doc.values !== undefined && (!record(doc.values) || Object.values(doc.values).some((v) => typeof v !== 'number' || !Number.isFinite(v)));
  }
  function unknown(doc: Doc, entity: Entity = root, path?: string, includeHidden = false): boolean {
    return (
      (entity === 'Reading' && unsupportedValues(doc)) ||
      Object.keys(doc).some((k) => !known(entity, path, k) || (includeHidden && !visible(path, k))) ||
      Object.entries({ ...collections[entity], ...subObjects[entity] }).some(([k, child]) =>
        children(doc, k).some((row) => unknown(row, child, childPath(path, k), includeHidden)),
      )
    );
  }

  function visibleKeys(doc: Doc, entity: Entity, path: string): Doc {
    const result = Object.fromEntries(Object.entries(doc).filter(([k]) => known(entity, path, k) && visible(path, k)));
    for (const [k, child] of Object.entries(collections[entity] ?? {})) {
      if (Array.isArray(result[k])) result[k] = children(doc, k).map((row) => visibleKeys(row, child, childPath(path, k)));
    }
    for (const [k, child] of Object.entries(subObjects[entity] ?? {})) {
      const value = result[k];
      if (record(value)) result[k] = visibleKeys(value, child, childPath(path, k));
    }
    return result;
  }

  // Match within the same parent. Never move a protected value between phases or members.
  function preserve(old: Doc, next: Doc, entity: Entity = root, path?: string): boolean {
    if (entity === 'Reading' && unsupportedValues(old) && canonicalJson(old.values) !== canonicalJson(next.values)) return false;
    for (const k of Object.keys(old)) {
      if (!known(entity, path, k) || !visible(path, k)) Object.defineProperty(next, k, { value: old[k], enumerable: true, writable: true, configurable: true });
    }
    for (const [k, child] of Object.entries(subObjects[entity] ?? {})) {
      const nested = childPath(path, k);
      if (!visible(path, k)) continue;
      const from = old[k],
        to = next[k];
      if (record(from) && unknown(from, child, nested, true) && (!record(to) || !preserve(from, to, child, nested))) return false;
    }
    for (const [k, child] of Object.entries(collections[entity] ?? {})) {
      const nested = childPath(path, k);
      const rows = children(old, k);
      if (!rows.some((row) => unknown(row, child, nested, true))) continue;
      if (!Array.isArray(next[k])) return false;
      const remaining = new Set(children(next, k));
      const unmatched = new Set(rows);
      // Payment.methodId is optional attribution. Only a FundingPart is identified by its card.
      const identity = ['id', 'charge', 'from', 'start', 'methodId', 'date'].find(
        (field) => (field !== 'methodId' || child === 'FundingPart') && fieldsByEntity[child].includes(field) && visible(nested, field),
      );
      const fingerprints = [canonicalJson, (r: Doc) => canonicalJson(visibleKeys(r, child, nested)), (r: Doc) => (identity ? r[identity] : undefined)];
      for (const fingerprint of fingerprints) {
        if (!unmatched.size) break;
        const group = (items: Set<Doc>) => {
          const groups = new Map<unknown, Doc[]>();
          for (const row of items) {
            const key = fingerprint(row);
            if (key == null) continue;
            const batch = groups.get(key) ?? [];
            batch.push(row);
            groups.set(key, batch);
          }
          return groups;
        };
        const candidates = group(remaining);
        for (const [key, from] of group(unmatched)) {
          const to = candidates.get(key);
          if (!to || (fingerprint !== canonicalJson && (from.length !== 1 || to.length !== 1))) continue;
          for (const row of from) {
            const match = to.pop();
            if (!match) break;
            unmatched.delete(row);
            remaining.delete(match);
            if (fingerprint === fingerprints[2] && gated.some((d) => d.collection === nested && d.financial && Object.hasOwn(row, d.field))) return false;
            if (fingerprint !== canonicalJson && !preserve(row, match, child, nested)) return false;
          }
        }
      }
      if ([...unmatched].some((row) => unknown(row, child, nested, true))) return false;
    }
    return true;
  }
  return { unknown, preserve };
}

export function hasUnsupportedFields(key: string, canonical: unknown, ctx: ProjectionContext): boolean {
  return record(canonical) && (hidden(key, ctx).some((d) => present(canonical, d)) || !!baseline(key, ctx)?.unknown(canonical));
}

export function ledgerHasUnsupportedFields(state: Pick<AppState, 'methods' | 'subscriptions'>, ctx: ProjectionContext): boolean {
  return (
    state.methods.some((m) => hasUnsupportedFields('method/' + m.id, m, ctx)) || state.subscriptions.some((s) => hasUnsupportedFields('sub/' + s.id, s, ctx))
  );
}

export function projectDoc(key: string, canonical: unknown, ctx: ProjectionContext): unknown {
  if (!record(canonical)) return canonical;
  if (key === 'kv/settings') return projectSettings(canonical);
  const fields = hidden(key, ctx);
  if (!fields.length) return canonical;
  const result = structuredClone(canonical);
  for (const d of fields) for (const row of d.collection ? children(result, d.collection) : [result]) delete row[d.field];
  return result;
}
export function projectedHash(key: string, canonical: unknown, ctx: ProjectionContext) {
  return contentHash(projectDoc(key, canonical, ctx));
}
export function liftWrite(key: string, canonical: unknown, incoming: unknown, ctx: ProjectionContext): LiftResult {
  if (key === 'kv/settings' && record(incoming)) {
    const priv = Object.entries(record(canonical) ? canonical : {}).filter(([k]) => !isSyncedSetting(k));
    return { ok: true, doc: { ...Object.fromEntries(priv), ...projectSettings(incoming) } };
  }
  const fields = hidden(key, ctx);
  if (record(incoming) && fields.some((d) => present(incoming, d))) return loss;
  if (!record(canonical)) return { ok: true, doc: incoming };
  const shape = baseline(key, ctx);
  if (!shape) return { ok: true, doc: incoming };
  const active = fields.filter((d) => present(canonical, d));
  if (!record(incoming)) {
    if (shape.unknown(canonical) || active.some((d) => d.financial || d.dependsOn?.length)) return loss;
    return { ok: true, doc: incoming };
  }
  if (!active.length && !shape.unknown(canonical)) return { ok: true, doc: incoming };
  if (active.some((d) => d.dependsOn?.some((k) => canonicalJson(canonical[k]) !== canonicalJson(incoming[k])))) return loss;
  if (canonicalJson(projectDoc(key, canonical, ctx)) === canonicalJson(incoming)) return { ok: true, doc: canonical };
  const copy = structuredClone(incoming);
  if (!shape.preserve(canonical, copy)) return loss;
  return { ok: true, doc: copy };
}

/** A merge may echo unregistered fields. Lifting back onto the original must leave those values and their owners unchanged. */
export function liftMergeWrite(key: string, canonical: unknown, incoming: unknown, ctx: ProjectionContext): LiftResult {
  if (hasUnsupportedFields(key, incoming, ctx)) {
    const echo = liftWrite(key, incoming, canonical, ctx);
    if (!echo.ok || canonicalJson(echo.doc) !== canonicalJson(canonical)) return loss;
  }
  return liftWrite(key, canonical, incoming, ctx);
}

export function inspectLedgerRequirements(state: Pick<AppState, 'methods' | 'subscriptions'>, policy = SCHEMA_FIELDS): LedgerRequirements {
  const active = policy.filter((d) => (d.kind === 'method' ? state.methods : state.subscriptions).some((doc) => present(doc as unknown as Doc, d)));
  const activeSchema = [...new Set(active.map((d) => d.capability))].sort();
  return {
    activeSchema,
    requiresRead: activeSchema,
    requiresCompute: [...new Set(active.flatMap((d) => d.compute ?? []))].sort(),
    requiresWrite: activeSchema,
  };
}
export function checkWholeLedgerCapability(
  currentReq: LedgerRequirements,
  incomingReq: LedgerRequirements,
  clientCaps: LedgerCapabilities,
  serverCaps: LedgerCapabilities,
): boolean {
  return [currentReq, incomingReq].every((req) =>
    [clientCaps, serverCaps].every(
      (caps) =>
        req.activeSchema.every((c) => caps.schema.includes(c)) &&
        req.requiresCompute.every((c) => caps.compute.includes(c)) &&
        [...req.requiresRead, ...req.requiresWrite].every((c) => caps.schema.includes(c) || caps.protocol.includes(c) || caps.compute.includes(c)),
    ),
  );
}
