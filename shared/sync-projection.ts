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

// The wire vocabulary of 1.106.0 (Build 291). Extend SCHEMA_FIELDS, never this snapshot.
const frozen = (fields: string) => Object.freeze(fields.split(' '));
export const V1_BASELINE_FIELDS = Object.freeze({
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
});
type Entity = keyof typeof V1_BASELINE_FIELDS;
const collections: Record<Entity, Record<string, Entity>> = {
  PaymentMethod: { topUps: 'TopUp' },
  TopUp: {},
  Subscription: { phases: 'Phase', payments: 'Payment' },
  Phase: { payments: 'Payment' },
  Payment: { funding: 'FundingPart' },
  FundingPart: {},
};

export interface FieldDescriptor {
  readonly kind: 'method' | 'sub';
  readonly capability: string;
  readonly field: string;
  /** Optional array of objects in the document containing the field. */
  readonly collection?: string;
  readonly dependsOn?: readonly string[];
  readonly financial?: boolean;
  readonly compute?: readonly string[];
}
export const SCHEMA_FIELDS: readonly FieldDescriptor[] = [];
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
  const items = doc[collection];
  return Array.isArray(items) ? items.filter(record) : [];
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
  const known = (entity: Entity, path: string | undefined, field: string) =>
    V1_BASELINE_FIELDS[entity].includes(field) || policy.some((d) => d.collection === path && d.field === field);
  const childPath = (path: string | undefined, field: string) => (path ? path + '.' + field : field);

  function unknown(doc: Doc, entity: Entity = root, path?: string): boolean {
    return (
      Object.keys(doc).some((k) => !known(entity, path, k)) ||
      Object.entries(collections[entity]).some(([k, child]) => children(doc, k).some((row) => unknown(row, child, childPath(path, k))))
    );
  }

  function visibleKeys(doc: Doc, entity: Entity, path: string): Doc {
    const result = Object.fromEntries(Object.entries(doc).filter(([k]) => known(entity, path, k)));
    for (const [k, child] of Object.entries(collections[entity])) {
      if (Array.isArray(doc[k])) result[k] = children(doc, k).map((row) => visibleKeys(row, child, childPath(path, k)));
    }
    return result;
  }

  // Work only on a private copy. Match unchanged projected rows first, then a unique
  // edit on the same date, phase start or funding source. Ambiguous matches fail closed.
  function preserve(old: Doc, next: Doc, entity: Entity = root, path?: string): boolean {
    for (const k of Object.keys(old)) {
      if (!known(entity, path, k)) Object.defineProperty(next, k, { value: old[k], enumerable: true, writable: true, configurable: true });
    }
    for (const [k, child] of Object.entries(collections[entity])) {
      const nested = childPath(path, k);
      const rows = children(old, k);
      if (!rows.some((row) => unknown(row, child, nested))) continue;
      const remaining = new Set(children(next, k));
      const unmatched = new Set(rows);
      const identity = child === 'Phase' ? 'start' : child === 'FundingPart' ? 'methodId' : 'date';
      const fingerprints = [canonicalJson, (r: Doc) => canonicalJson(visibleKeys(r, child, nested)), (r: Doc) => r[identity]];
      for (const fingerprint of fingerprints) {
        if (!unmatched.size) break;
        const group = (items: Set<Doc>) => {
          const groups = new Map<unknown, Doc[]>();
          for (const row of items) {
            const key = fingerprint(row);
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
            if (fingerprint !== canonicalJson && !preserve(row, match, child, nested)) return false;
          }
        }
      }
      if ([...unmatched].some((row) => unknown(row, child, nested))) return false;
    }
    return true;
  }
  return { unknown, preserve };
}

export function hasUnsupportedFields(key: string, canonical: unknown, ctx: ProjectionContext): boolean {
  return record(canonical) && (hidden(key, ctx).some((d) => present(canonical, d)) || !!baseline(key, ctx)?.unknown(canonical));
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
  const visible = projectDoc(key, canonical, ctx) as Doc;
  let candidate = incoming;
  if (shape && shape.unknown(canonical)) {
    if (!record(incoming)) return loss;
    const copy = structuredClone(incoming);
    if (!shape.preserve(visible, copy)) return loss;
    candidate = copy;
  }
  if (!fields.length) return { ok: true, doc: candidate };
  if (canonicalJson(visible) === canonicalJson(candidate)) return { ok: true, doc: canonical };
  const next = structuredClone(candidate);
  for (const d of fields) {
    if (!present(canonical, d)) continue;
    if (!record(next)) {
      if (d.financial || d.dependsOn?.length) return loss;
      continue;
    }
    if (d.dependsOn?.some((k) => canonicalJson(canonical[k]) !== canonicalJson(next[k]))) return loss;
    if (!d.collection) {
      next[d.field] = canonical[d.field];
      continue;
    }
    // Match the projected contents, consuming each occurrence only once. Never copy by index after a reorder.
    const old = children(canonical, d.collection);
    const before = children(visible, d.collection);
    const unused = new Set(before.keys());
    const destRows = children(next, d.collection);
    const edits: Doc[] = [];
    for (const [i, row] of children(candidate as Doc, d.collection).entries()) {
      const dest = destRows[i];
      const index = before.findIndex((item, j) => unused.has(j) && canonicalJson(item) === canonicalJson(row));
      if (index < 0) {
        edits.push(dest);
        continue;
      }
      unused.delete(index);
      if (Object.hasOwn(old[index], d.field)) dest[d.field] = old[index][d.field];
    }
    if (unused.size && edits.length) {
      if (unused.size !== 1 || edits.length !== 1 || d.financial) return loss;
      const prior = old[[...unused][0]];
      if (Object.hasOwn(prior, d.field)) edits[0][d.field] = prior[d.field];
    } else if (d.financial && [...unused].some((i) => Object.hasOwn(old[i], d.field))) return loss;
  }
  return { ok: true, doc: next };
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
