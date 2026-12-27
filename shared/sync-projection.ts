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
  if (!fields.length) return { ok: true, doc: incoming };
  if (record(incoming) && fields.some((d) => present(incoming, d))) return loss;
  if (!record(canonical)) return { ok: true, doc: incoming };
  const visible = projectDoc(key, canonical, ctx) as Doc;
  if (canonicalJson(visible) === canonicalJson(incoming)) return { ok: true, doc: canonical };
  const next = structuredClone(incoming);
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
    for (const [i, row] of children(incoming as Doc, d.collection).entries()) {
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
