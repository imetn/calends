import { runwayFor, validDay } from './billing.ts';
import { deleteMethodData, methodReferences, validateCurrency } from './ledger-edit.ts';
import {
  balanceAnchorHash,
  balanceBasisHash,
  canonicalJson,
  contentHash,
  encodeRejectReason,
  methodReferencesHash,
  SERVER_CAPABILITIES,
  splitKey,
  unboundMethodsBetween,
  type RejectCode,
} from './sync-check.ts';
import { hasUnsupportedFields, liftWrite, projectDoc, projectedHash, type ProjectionContext } from './sync-projection.ts';
import type { AppState, PaymentMethod, Subscription, TopUp } from './types.ts';

export const LEDGER_KERNEL_ABI = 1;
export const REQUIRED_STORAGE_FEATURES: readonly string[] = Object.freeze([]);
export function describeLedgerKernel() {
  return { abi: LEDGER_KERNEL_ABI, capabilities: SERVER_CAPABILITIES, requiredStorageFeatures: REQUIRED_STORAGE_FEATURES };
}

export interface KernelReceiptRecord {
  command_id: string;
  op_name: string;
  payload_hash: string;
  generation: string;
  checkpoint_json: string | null;
  applied_at: string;
}
type Receipts = ReadonlyMap<string, KernelReceiptRecord>;
interface Command {
  name: string;
  target?: string;
  args?: Record<string, unknown>;
  expect?: Record<string, unknown> | null;
}
type Failure = { ok: false; code: RejectCode; detail: string };
interface ReceiptChanges {
  updatedReceipts: KernelReceiptRecord[];
  clearedReceiptIds: string[];
}
export type KernelCommandResult =
  | Failure
  | (ReceiptChanges & {
      ok: true;
      patch: Partial<AppState>;
      deletedMethods: string[];
      /** Absent on an idempotent replay. */
      receipt?: KernelReceiptRecord;
    });
type Reconciliation =
  | Failure
  | (ReceiptChanges & {
      ok: true;
      /** Available only for a single affected wallet. Hosts apply the full list, including split payments. */
      updatedMethod?: PaymentMethod;
      updatedMethods: PaymentMethod[];
    });

export type BalanceAnchor = Pick<PaymentMethod, 'currency' | 'balance' | 'balanceAsOf' | 'balanceExpires'>;
function anchor({ currency, balance, balanceAsOf, balanceExpires }: PaymentMethod): BalanceAnchor {
  return { currency, balance, balanceAsOf, balanceExpires };
}
export interface BalanceCheckpoint {
  methodId: string;
  previousAnchor: BalanceAnchor;
  effectiveDate: string;
  basisHash: string;
  amount: number;
  nextAnchor: BalanceAnchor;
  parent?: string;
}
const invalid = (reason: string): Failure => ({ ok: false, code: 'invalid', detail: encodeRejectReason(reason) });
const conflict = (reason = 'balance_basis_changed'): Failure => ({ ok: false, code: 'expect_failed', detail: encodeRejectReason(reason) });
const day = (x: unknown): x is string => typeof x === 'string' && validDay(x);
const creditAmount = (m: PaymentMethod, x: number) => (m.points ? x : Math.round(x * 100) / 100);

export function creditedBalance(cur: PaymentMethod, st: AppState, date: string, amount: number) {
  const current = runwayFor(cur, st, date)?.current;
  return current == null ? NaN : creditAmount(cur, current + amount);
}

export function verifyCredit(old: PaymentMethod, next: PaymentMethod, st: AppState, date: string): number | undefined {
  if (!day(date) || old.balance == null || (old.balance === next.balance && old.balanceAsOf === next.balanceAsOf)) return;
  // Compare occurrences in the same projection. A changed history item cannot also explain net growth.
  const remaining = new Map<string, number>();
  for (const row of old.topUps ?? []) {
    const key = canonicalJson(row);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added = (next.topUps ?? []).filter((row) => {
    const key = canonicalJson(row);
    const count = remaining.get(key);
    if (!count) return true;
    if (count === 1) remaining.delete(key);
    else remaining.set(key, count - 1);
    return false;
  });
  if (remaining.size) return (next.topUps?.length ?? 0) > (old.topUps?.length ?? 0) ? NaN : undefined;
  if (!added.length) return;
  if (
    next.currency !== old.currency ||
    next.balanceAsOf !== date ||
    (old.balanceAsOf && old.balanceAsOf > date) ||
    !Number.isFinite(next.balance) ||
    added.some((x) => !x || !Number.isFinite(x.amount) || x.amount <= 0 || !day(x.date) || x.date > date)
  )
    return NaN;
  const amount = added.reduce((sum, x) => sum + x.amount, 0);
  return Math.abs(creditedBalance(old, st, date, amount) - next.balance!) <= 0.005 ? amount : NaN;
}

function validTop(t: TopUp) {
  return (
    t &&
    typeof t === 'object' &&
    Object.keys(t).every((k) => ['date', 'amount', 'cost', 'costCurrency', 'note'].includes(k)) &&
    day(t.date) &&
    Number.isFinite(t.amount) &&
    t.amount > 0 &&
    (t.cost == null || (Number.isFinite(t.cost) && t.cost >= 0)) &&
    (t.costCurrency == null || typeof t.costCurrency === 'string') &&
    (t.note == null || typeof t.note === 'string')
  );
}

type Link = { receipt: KernelReceiptRecord; point: BalanceCheckpoint };
function checkpoints(receipts: Receipts, gen: string) {
  const groups = new Map<string, Link[]>();
  for (const receipt of receipts.values()) {
    if (receipt.generation !== gen || !receipt.checkpoint_json) continue;
    let point: BalanceCheckpoint;
    try {
      point = JSON.parse(receipt.checkpoint_json);
    } catch {
      return;
    }
    if (!point?.methodId || !point.previousAnchor || !point.nextAnchor || !day(point.effectiveDate) || !Number.isFinite(point.amount)) return;
    const group = groups.get(point.methodId) ?? [];
    group.push({ receipt, point });
    groups.set(point.methodId, group);
  }
  return groups;
}
function tips(links: Link[]) {
  const parents = new Set(links.map((l) => l.point.parent));
  return links.filter((l) => !parents.has(l.receipt.command_id));
}
function sameCalibration(a: BalanceAnchor, b: BalanceAnchor) {
  return a.currency === b.currency && a.balance === b.balance && a.balanceAsOf === b.balanceAsOf;
}
// Expiry edits affect only the open interval. The preceding interval retains its original expiry.
function currentTip(links: Link[], current: PaymentMethod) {
  const heads = tips(links);
  if (heads.length !== 1 || !sameCalibration(heads[0].point.nextAnchor, current)) return;
  return heads[0];
}
function refreshExpiry(head: Link | undefined, current: PaymentMethod): KernelReceiptRecord[] {
  if (!head || head.point.nextAnchor.balanceExpires === current.balanceExpires) return [];
  return [{ ...head.receipt, checkpoint_json: JSON.stringify({ ...head.point, nextAnchor: anchor(current) }) }];
}
function withAnchor(st: AppState, method: PaymentMethod, a: BalanceAnchor) {
  const m = { ...method, balance: undefined, balanceAsOf: undefined, balanceExpires: undefined, ...a };
  return { ...st, methods: st.methods.map((x) => (x.id === m.id ? m : x)) };
}

/** Reprice only a verifiable chain. The slip can be edited or removed independently. */
export async function evaluateCreditReconciliation(before: AppState, after: AppState, receipts: Receipts, generation: string): Promise<Reconciliation> {
  const groups = checkpoints(receipts, generation);
  if (!groups) return conflict();
  const updatedMethods: PaymentMethod[] = [];
  const updatedReceipts: KernelReceiptRecord[] = [];
  const clearedReceiptIds: string[] = [];
  for (const [id, links] of groups) {
    const old = before.methods.find((x) => x.id === id);
    const current = after.methods.find((x) => x.id === id);
    if (!old || !current || !sameCalibration(old, current)) {
      clearedReceiptIds.push(...links.map((l) => l.receipt.command_id));
      continue;
    }
    const head = currentTip(links, current);
    // A missing predecessor can hide the entire interval of a late payment.
    // Validate the chain before accepting even an apparently unchanged basis.
    if (!head) {
      if (links.some((l) => sameCalibration(l.point.nextAnchor, current))) return conflict();
      clearedReceiptIds.push(...links.map((l) => l.receipt.command_id));
      continue;
    }
    const chain: Link[] = [];
    const byId = new Map(links.map((x) => [x.receipt.command_id, x]));
    let link: Link | undefined = head;
    while (link) {
      if (chain.length >= links.length) return conflict();
      chain.push(link);
      if (!link.point.parent) break;
      const parent = byId.get(link.point.parent);
      if (!parent || canonicalJson(parent.point.nextAnchor) !== canonicalJson(link.point.previousAnchor)) return conflict();
      link = parent;
    }
    if (chain.length !== links.length) return conflict();
    const changed = await Promise.all(
      links.map(async ({ point: p }) => {
        const prior = await balanceBasisHash(withAnchor(before, old, p.previousAnchor), id, p.effectiveDate);
        const next = await balanceBasisHash(withAnchor(after, current, p.previousAnchor), id, p.effectiveDate);
        return { prior, next };
      }),
    );
    if (changed.every((x) => x.prior === x.next)) {
      updatedReceipts.push(...refreshExpiry(head, current));
      continue;
    }
    if (changed.some((x, i) => x.prior !== links[i].point.basisHash)) return conflict();
    let previousAnchor = chain.at(-1)!.point.previousAnchor;
    for (const { receipt, point } of chain.reverse()) {
      const snapshot = withAnchor(after, current, previousAnchor);
      const prior = snapshot.methods.find((x) => x.id === id)!;
      const balance = prior.balance == null ? creditAmount(prior, point.amount) : creditedBalance(prior, snapshot, point.effectiveDate, point.amount);
      if (!Number.isFinite(balance)) return conflict();
      const nextAnchor = { ...(receipt === head.receipt ? anchor(current) : point.nextAnchor), balance };
      const basisHash = await balanceBasisHash(snapshot, id, point.effectiveDate);
      updatedReceipts.push({ ...receipt, checkpoint_json: JSON.stringify({ ...point, previousAnchor, nextAnchor, basisHash }) });
      previousAnchor = nextAnchor;
    }
    updatedMethods.push({ ...current, balance: previousAnchor.balance });
  }
  return { ok: true, ...(updatedMethods.length === 1 ? { updatedMethod: updatedMethods[0] } : {}), updatedMethods, updatedReceipts, clearedReceiptIds };
}

/** Atomic groups use the same replay gate before the host evaluates their children. */
export async function prepareCommandReceipt(
  receipts: Receipts,
  generation: string,
  op: Command,
  date: string,
  nowIso: string,
): Promise<Failure | { ok: true; receipt?: KernelReceiptRecord }> {
  const a = op.args ?? {};
  const id = a.commandId;
  if (typeof id !== 'string' || !id.trim() || id.length > 200) return invalid('invalid_command');
  const payload_hash = await contentHash({ name: op.name, target: op.target, date, args: a, expect: op.expect });
  const receipt = receipts.get(id);
  if (receipt) {
    if (receipt.generation !== generation) return conflict('generation_changed');
    if (receipt.payload_hash !== payload_hash) return { ok: false, code: 'id_conflict', detail: encodeRejectReason('command_payload_mismatch') };
    return { ok: true };
  }
  return { ok: true, receipt: { command_id: id, op_name: op.name, generation, payload_hash, checkpoint_json: null, applied_at: nowIso } };
}

export function hiddenFallbackReference(st: AppState, id: string, ctx: ProjectionContext) {
  return !ctx.capabilities.schema.includes('method.fallback.v1') && st.methods.some((m) => m.fallbackMethodId === id);
}

// Clearing a split can also remove another card's share. Lift every changed subscription before committing any of them.
export function liftMethodCascade(st: AppState, targetId: string, changed: Subscription[], ctx: ProjectionContext): Subscription[] | undefined {
  const methods = new Map(st.methods.map((m) => [m.id, m]));
  if (hiddenFallbackReference(st, targetId, ctx) || !liftWrite('method/' + targetId, methods.get(targetId), null, ctx).ok) return;
  const subs = new Map(st.subscriptions.map((s) => [s.id, s]));
  const result: Subscription[] = [];
  for (const next of changed) {
    const before = subs.get(next.id);
    const key = 'sub/' + next.id;
    const lifted = liftWrite(key, before, projectDoc(key, next, ctx), ctx);
    if (!lifted.ok) return;
    const sub = lifted.doc as Subscription;
    for (const id of unboundMethodsBetween(before, sub)) {
      if (id !== targetId && hasUnsupportedFields('method/' + id, methods.get(id), ctx)) return;
    }
    result.push(sub);
  }
  return result;
}

export async function evaluateMethodCommand(
  st: AppState,
  receipts: Receipts,
  generation: string,
  ctx: ProjectionContext,
  op: Command,
  date: string,
  nowIso: string,
): Promise<KernelCommandResult> {
  if (!['top_up@1', 'calibrate_balance@1', 'delete_method@1'].includes(op.name)) return invalid('invalid_command');
  const prepared = await prepareCommandReceipt(receipts, generation, op, date, nowIso);
  if (!prepared.ok) return prepared;
  const { receipt } = prepared;
  if (!receipt) return { ok: true, patch: {}, deletedMethods: [], clearedReceiptIds: [], updatedReceipts: [] };
  const a = op.args ?? {};
  const clearedReceiptIds: string[] = [];
  const save = (method: PaymentMethod): KernelCommandResult => ({
    ok: true,
    patch: { methods: [method] },
    deletedMethods: [],
    clearedReceiptIds,
    updatedReceipts: [],
    receipt,
  });
  const target = typeof op.target === 'string' ? splitKey(op.target) : undefined;
  if (target?.kind !== 'method' || !day(date)) return invalid('invalid_target');
  const cur = st.methods.find((x) => x.id === target.id);
  if (!cur) return { ok: false, code: 'target_deleted', detail: op.target! };
  const expect = (op.expect ?? {}) as Record<string, unknown>;
  if (op.name === 'delete_method@1') {
    const action = a.action as { type?: string; into?: string };
    if (!action || !['delete', 'clear', 'migrate'].includes(action.type ?? '')) return invalid('invalid_action');
    if (hiddenFallbackReference(st, cur.id, ctx)) return invalid('lossy_write');
    if (expect.methodHash !== (await projectedHash(op.target!, cur, ctx))) return conflict('method_changed');
    if (expect.referencesHash !== (await methodReferencesHash(st, cur.id))) return conflict('references_changed');
    if (!liftWrite(op.target!, cur, null, ctx).ok) return invalid('lossy_write');
    if (action.type === 'migrate') {
      const dest = st.methods.find((x) => x.id === action.into);
      if (!dest || dest.id === cur.id) return invalid('invalid_destination');
      if (expect.destinationHash !== (await projectedHash('method/' + dest.id, dest, ctx))) return conflict('destination_changed');
    }
    if (action.type === 'delete' && methodReferences(st, cur.id).length) return invalid('method_in_use');
    let result: ReturnType<typeof deleteMethodData>;
    try {
      result = deleteMethodData(st, cur.id, action.type === 'clear' ? null : action.type === 'migrate' ? action.into : undefined);
    } catch {
      return invalid('invalid_destination');
    }
    const subscriptions = liftMethodCascade(st, cur.id, result.subscriptions, ctx);
    if (!subscriptions) return invalid('lossy_write');
    const changed = new Map(subscriptions.map((s) => [s.id, s]));
    const after = {
      ...st,
      settings: result.settings,
      methods: st.methods.filter((m) => m.id !== cur.id).map((m) => result.methods.find((x) => x.id === m.id) ?? m),
      subscriptions: st.subscriptions.map((s) => changed.get(s.id) ?? s),
    };
    const reconciled = await evaluateCreditReconciliation(st, after, receipts, generation);
    if (!reconciled.ok) return reconciled;
    return {
      ok: true,
      receipt,
      deletedMethods: [cur.id],
      patch: {
        settings: result.settings,
        subscriptions,
        methods: [...new Map([...result.methods, ...reconciled.updatedMethods].map((m) => [m.id, m])).values()],
      },
      clearedReceiptIds: reconciled.clearedReceiptIds,
      updatedReceipts: reconciled.updatedReceipts,
    };
  }
  const groups = checkpoints(receipts, generation);
  if (!groups) return conflict();
  const links = groups.get(cur.id) ?? [];
  if (a.currency !== cur.currency) return conflict('currency_changed');
  if (expect.anchorHash !== (await balanceAnchorHash(cur))) return conflict('balance_anchor_changed');
  const basisHash = await balanceBasisHash(st, cur.id, date);
  if (expect.basisHash !== basisHash) return conflict();
  if (a.balanceExpires != null && !day(a.balanceExpires)) return invalid('invalid_expiry');
  const next = { ...cur };
  if (op.name === 'calibrate_balance@1') {
    if (!(a.balance === null && a.balanceAsOf === null) && !(typeof a.balance === 'number' && Number.isFinite(a.balance) && day(a.balanceAsOf)))
      return invalid('invalid_balance');
    next.balance = (a.balance as number | null) ?? undefined;
    next.balanceAsOf = (a.balanceAsOf as string | null) ?? undefined;
    clearedReceiptIds.push(...links.map((l) => l.receipt.command_id));
  } else {
    const top = a.topUp as TopUp;
    if (!validTop(top)) return invalid('invalid_top_up');
    if (top.date > date) return invalid('future_top_up');
    if (top.costCurrency) {
      try {
        validateCurrency(st, top.costCurrency);
      } catch {
        return invalid('invalid_currency');
      }
    }
    next.topUps = [...(cur.topUps ?? []), top];
    if (a.mode === 'history') {
      if (!liftWrite(op.target!, cur, projectDoc(op.target!, next, ctx), ctx).ok) return invalid('lossy_write');
      return save(next);
    }
    if (a.mode !== 'credit' && a.mode !== 'initialize') return invalid('invalid_mode');
    if ((cur.balance == null) !== (a.mode === 'initialize') || (cur.balanceAsOf && cur.balanceAsOf > date)) return conflict();
    next.balance = a.mode === 'initialize' ? creditAmount(cur, top.amount) : creditedBalance(cur, st, date, top.amount);
    if (!Number.isFinite(next.balance)) return invalid('balance_unknown');
    next.balanceAsOf = date;
  }
  if (next.balance == null) delete next.balanceExpires;
  else if ('balanceExpires' in a) next.balanceExpires = (a.balanceExpires as string | null) ?? undefined;
  if (!liftWrite(op.target!, cur, projectDoc(op.target!, next, ctx), ctx).ok) {
    return invalid('lossy_write');
  }
  if (op.name === 'calibrate_balance@1') return save(next);
  return creditResult(links, cur, next, receipt, basisHash, date, (a.topUp as TopUp).amount);
}

function creditResult(
  links: Link[],
  cur: PaymentMethod,
  next: PaymentMethod,
  receipt: KernelReceiptRecord,
  basisHash: string,
  date: string,
  amount: number,
): KernelCommandResult {
  const head = currentTip(links, cur);
  if (!head && links.some((l) => sameCalibration(l.point.nextAnchor, cur))) return conflict();
  const point: BalanceCheckpoint = {
    methodId: cur.id,
    previousAnchor: anchor(cur),
    effectiveDate: date,
    basisHash,
    amount,
    nextAnchor: anchor(next),
    parent: head?.receipt.command_id,
  };
  return {
    ok: true,
    patch: { methods: [next] },
    deletedMethods: [],
    receipt: { ...receipt, checkpoint_json: JSON.stringify(point) },
    updatedReceipts: refreshExpiry(head, cur),
    clearedReceiptIds: head ? [] : links.map((l) => l.receipt.command_id),
  };
}

// A verified v1 credit has no client command id. Derive its identity from the replayable snapshot.
export async function legacyCredit(
  st: AppState,
  receipts: Receipts,
  generation: string,
  cur: PaymentMethod,
  next: PaymentMethod,
  date: string,
  amount: number,
  now: string,
): Promise<KernelCommandResult> {
  const groups = checkpoints(receipts, generation);
  if (!groups) return conflict();
  const basisHash = await balanceBasisHash(st, cur.id, date);
  const payload_hash = await contentHash({
    generation,
    targetKey: 'method/' + cur.id,
    prevAnchor: anchor(cur),
    nextAnchor: anchor(next),
    amount,
    date,
    basisHash,
    size: receipts.size,
  });
  const receipt = { command_id: 'legacy:' + payload_hash, op_name: 'top_up@1', generation, payload_hash, checkpoint_json: null, applied_at: now };
  if (receipts.has(receipt.command_id)) return conflict();
  return creditResult(groups.get(cur.id) ?? [], cur, next, receipt, basisHash, date, amount);
}
