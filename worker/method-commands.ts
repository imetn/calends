import { evaluateCreditReconciliation, evaluateMethodCommand, prepareCommandReceipt, type KernelReceiptRecord } from '../shared/ledger-kernel.ts';
import type { ProjectionContext } from '../shared/sync-projection.ts';
import type { AppState } from '../shared/types.ts';
import type { OpResult, SyncOp } from './sync-ops.ts';
import type { BatchStore } from './sync-store.ts';

export { creditedBalance } from '../shared/ledger-kernel.ts';

export function applyReceipts(store: BatchStore, changes: { clearedReceiptIds: string[]; updatedReceipts: KernelReceiptRecord[] }) {
  for (const id of changes.clearedReceiptIds) store.putReceipt({ ...store.receipts.get(id)!, checkpoint_json: null });
  for (const receipt of changes.updatedReceipts) store.putReceipt(receipt);
}

export async function reconcileCredits(store: BatchStore, generation: string, before: AppState): Promise<OpResult> {
  const result = await evaluateCreditReconciliation(before, await store.loadState(), store.receipts, generation);
  if (!result.ok) return result;
  if (result.updatedMethods.length) await store.saveLedgerEdit({ methods: result.updatedMethods });
  applyReceipts(store, result);
  return { ok: true };
}

export async function executeCommand(
  store: BatchStore,
  generation: string,
  ctx: ProjectionContext,
  op: SyncOp,
  date: string,
  atomic?: () => Promise<OpResult>,
): Promise<OpResult> {
  const now = new Date().toISOString();
  if (atomic) {
    const prepared = await prepareCommandReceipt(store.receipts, generation, op, date, now);
    if (!prepared.ok || !prepared.receipt) return prepared;
    const result = await atomic();
    if (result.ok) store.putReceipt(prepared.receipt);
    return result;
  }
  const result = await evaluateMethodCommand(await store.loadState(), store.receipts, generation, ctx, op, date, now);
  if (!result.ok) return result;
  if (result.receipt) {
    await store.saveLedgerEdit(result.patch, result.deletedMethods);
    applyReceipts(store, result);
    store.putReceipt(result.receipt);
  }
  return { ok: true };
}
