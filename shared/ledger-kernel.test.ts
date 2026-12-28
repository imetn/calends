import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FALLBACK_FX } from './billing.ts';
import {
  LEDGER_KERNEL_ABI,
  REQUIRED_STORAGE_FEATURES,
  describeLedgerKernel,
  creditedBalance,
  evaluateMethodCommand,
  evaluateCreditReconciliation,
  type KernelReceiptRecord,
} from './ledger-kernel.ts';
import { SERVER_CAPABILITIES, balanceBasis, balanceAnchorHash, balanceBasisHash, contentHash, methodReferencesHash } from './sync-check.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';

const now = '2026-03-10T12:34:56.789Z';
const date = '2026-03-10';
const generation = 'fictional';
const projection = { view: 'ledger.v1', capabilities: SERVER_CAPABILITIES } as const;
const wallet: PaymentMethod = { id: 'w', name: 'Wallet', currency: 'USD', kind: 'prepaid', balance: 100, balanceAsOf: '2026-03-01' };
const sub: Subscription = {
  id: 's',
  name: 'Service',
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  status: 'active',
  category: 'Home',
  tags: [],
  start: '2026-03-05',
  methodId: 'w',
};
const state: AppState = { methods: [wallet], subscriptions: [sub], settings: DEFAULT_SETTINGS, fx: FALLBACK_FX };
const receiptMap = (...rows: KernelReceiptRecord[]) => new Map(rows.map((r) => [r.command_id, r]));
async function top(st: AppState, mode = 'credit', commandId = 'first', method = st.methods[0]) {
  return {
    name: 'top_up@1',
    target: 'method/' + method.id,
    args: { commandId, mode, currency: 'USD', topUp: { date, amount: 20 } },
    expect: { anchorHash: await balanceAnchorHash(method), basisHash: await balanceBasisHash(st, method.id, date) },
  };
}
async function run(st: AppState, op: Parameters<typeof evaluateMethodCommand>[4], receipts = receiptMap()) {
  const inputs = structuredClone({ st, receipts, op });
  const result = await evaluateMethodCommand(st, receipts, generation, projection, op, date, now);
  assert.deepEqual({ st, receipts, op }, inputs);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

test('kernel ABI needs no extra storage features', () => {
  assert.equal(LEDGER_KERNEL_ABI, 1);
  assert.deepEqual(REQUIRED_STORAGE_FEATURES, []);
  assert.deepEqual(describeLedgerKernel(), { abi: 1, capabilities: SERVER_CAPABILITIES, requiredStorageFeatures: [] });
});

test('credit is deterministic with explicit time and replay produces no writes', async () => {
  const op = await top(state);
  const credit = await run(state, op);
  assert.deepEqual(await run(state, op), credit);
  assert.equal(creditedBalance(wallet, state, date, 20), 110);
  assert.equal(credit.patch.methods![0].balance, 110);
  assert.equal(credit.receipt!.applied_at, now);
  assert.equal(JSON.parse(credit.receipt!.checkpoint_json!).previousAnchor.balance, 100);
  const replay = await run({ ...state, ...credit.patch }, op, receiptMap(credit.receipt!));
  assert.deepEqual(replay, { ok: true, patch: {}, deletedMethods: [], updatedReceipts: [], clearedReceiptIds: [] });
});

test('history preserves the anchor, initialization creates one and calibration retires the chain', async () => {
  const empty = { ...state, methods: [{ ...wallet, balance: undefined, balanceAsOf: undefined }] };
  const history = await run(empty, await top(empty, 'history'));
  assert.equal(history.patch.methods![0].balance, undefined);
  assert.equal(history.patch.methods![0].topUps!.length, 1);
  assert.equal(history.receipt!.checkpoint_json, null);
  const init = await run(empty, await top(empty, 'initialize'));
  assert.equal(init.patch.methods![0].balance, 20);
  const st = { ...empty, ...init.patch };
  const manual = await run(
    st,
    {
      name: 'calibrate_balance@1',
      target: 'method/w',
      expect: (await top(st)).expect,
      args: { commandId: 'manual', currency: 'USD', balance: 17, balanceAsOf: date },
    },
    receiptMap(init.receipt!),
  );
  assert.equal(manual.patch.methods![0].balance, 17);
  assert.deepEqual(manual.clearedReceiptIds, ['first']);
  assert.equal(manual.receipt!.checkpoint_json, null);
});

test('late payment reprices from the original anchor and rejects a broken chain without mutating either snapshot', async () => {
  const first = await run(state, await top(state));
  const st = { ...state, ...first.patch };
  const second = await run(st, await top(st, 'credit', 'second'), receiptMap(first.receipt!));
  const before = { ...state, ...second.patch };
  const after = { ...before, subscriptions: [{ ...sub, payments: [{ date: sub.start, amount: 35 }] }] };
  const receipts = receiptMap(first.receipt!, second.receipt!);
  const original = structuredClone({ before, after, receipts });
  const r = await evaluateCreditReconciliation(before, after, receipts, generation);
  assert.equal(r.ok, true);
  assert.equal(r.updatedMethod?.balance, 105);
  assert.deepEqual(r.updatedMethods, [r.updatedMethod]);
  assert.deepEqual(
    r.updatedReceipts.map((row) => JSON.parse(row.checkpoint_json!).nextAnchor.balance),
    [85, 105],
  );
  assert.deepEqual(await evaluateCreditReconciliation(before, after, receipts, generation), r);
  assert.deepEqual({ before, after, receipts }, original);
  const error = await evaluateCreditReconciliation(before, after, receiptMap(second.receipt!), generation);
  assert.equal(error.ok, false);
  assert.equal(error.code, 'expect_failed');
  assert.match(error.detail, /balance_basis_changed/);
});

test('a late split payment reprices both wallets without selecting just one', async () => {
  const dest = { ...wallet, id: 'd' };
  const st = { ...state, methods: [wallet, dest] };
  const first = await run(st, await top(st));
  const second = await run(st, await top(st, 'credit', 'second', dest), receiptMap(first.receipt!));
  const before = { ...st, methods: [first.patch.methods![0], second.patch.methods![0]] };
  const payment = {
    date: sub.start,
    amount: 10,
    funding: [
      { methodId: 'w', amount: 6 },
      { methodId: 'd', amount: 4 },
    ],
  };
  const after = { ...before, subscriptions: [{ ...sub, payments: [payment] }] };
  const result = await evaluateCreditReconciliation(before, after, receiptMap(first.receipt!, second.receipt!), generation);
  assert.equal(result.ok, true);
  assert.equal(result.updatedMethod, undefined);
  assert.deepEqual(
    result.updatedMethods.map((m) => [m.id, m.balance]),
    [
      ['w', 114],
      ['d', 116],
    ],
  );
  assert.equal(result.updatedReceipts.length, 2);
});

test('delete verifies all fingerprints, clears the old chain and reprices the migration destination in one result', async () => {
  const source = await run(state, await top(state));
  const dest = { ...wallet, id: 'd' };
  const st = { ...state, methods: [source.patch.methods![0], dest], settings: { ...state.settings, defaultMethodId: 'w' } };
  const credit = await run(st, await top(st, 'credit', 'dest', dest), receiptMap(source.receipt!));
  const before = { ...st, methods: [st.methods[0], credit.patch.methods![0]] };
  const receipts = receiptMap(source.receipt!, credit.receipt!);
  const expect = {
    methodHash: await contentHash(before.methods[0]),
    referencesHash: await methodReferencesHash(before, 'w'),
    destinationHash: await contentHash(before.methods[1]),
  };
  const op = { name: 'delete_method@1', target: 'method/w', args: { commandId: 'move', action: { type: 'migrate', into: 'd' } }, expect };
  for (const field of Object.keys(expect)) {
    const result = await evaluateMethodCommand(before, receipts, generation, projection, { ...op, expect: { ...expect, [field]: 'stale' } }, date, now);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'expect_failed');
  }
  const result = await run(before, op, receipts);
  assert.deepEqual(result.deletedMethods, ['w']);
  assert.equal(result.patch.subscriptions![0].methodId, 'd');
  assert.equal(result.patch.settings!.defaultMethodId, 'd');
  assert.equal(result.patch.methods![0].balance, 110);
  assert.deepEqual(result.clearedReceiptIds, ['first']);
  assert.deepEqual(
    result.updatedReceipts.map((r) => r.command_id),
    ['dest'],
  );
  const protectedWallet = { ...before.methods[0], extra: 7 };
  const denied = await evaluateMethodCommand(
    { ...before, methods: [protectedWallet, before.methods[1]] },
    receipts,
    generation,
    projection,
    { ...op, expect: { ...expect, methodHash: await contentHash(protectedWallet) } },
    date,
    now,
  );
  assert.equal(denied.ok, false);
  assert.match(denied.detail, /lossy_write/);
});

test('external calibration retires unmatched links but matching forked anchors still conflict', async () => {
  const first = await run(state, await top(state));
  const receipts = receiptMap(first.receipt!);
  const calibrated = { ...state, methods: [{ ...first.patch.methods![0], balance: 77 }] };
  const cleared = await evaluateCreditReconciliation(calibrated, calibrated, receipts, generation);
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.clearedReceiptIds, ['first']);
  const st = { ...state, ...first.patch };
  const fork = { ...first.receipt!, command_id: 'fork' };
  const broken = await evaluateCreditReconciliation(st, st, receiptMap(first.receipt!, fork), generation);
  assert.equal(broken.ok, false);
  assert.equal(broken.code, 'expect_failed');
});

test('history-only credits respect protected fields that depend on top-up history', async () => {
  const st = { ...state, methods: [{ ...wallet, fees: 5 }] };
  const ctx = { ...projection, policy: [{ kind: 'method', field: 'fees', capability: 'fees.v2', dependsOn: ['topUps'] }] as const };
  const result = await evaluateMethodCommand(st, receiptMap(), generation, ctx, await top(st, 'history'), date, now);
  assert.equal(result.ok, false);
  assert.match(result.detail, /lossy_write/);
});

test('same-day proxy charge overrides only normal cash, preserving the refund and basis', async () => {
  const s: Subscription = {
    ...sub,
    proxy: { forName: 'Fixture', charged: [{ charge: sub.start, amount: 12, currency: 'USD' }] },
    payments: [
      { date: sub.start, amount: 10 },
      { date: sub.start, amount: -2, kind: 'refund' },
    ],
  };
  const st = { ...state, subscriptions: [s] };
  assert.equal(creditedBalance(wallet, st, date, 0), 90);
  const credit = await run(st, await top(st));
  assert.equal(credit.patch.methods![0].balance, 110);
  const basis = balanceBasis(st, 'w', date);
  assert.equal(basis.charges.find((r) => r.kind === 'refund').proxy, undefined);
  assert.equal(basis.charges.find((r) => !r.kind).proxy.amount, 12);
});

test('verified legacy credits count duplicate slips once and require the original cash basis', async () => {
  const { verifyCredit } = await import('./ledger-kernel.ts');
  const slip = { date, amount: 20 };
  const old = { ...wallet, topUps: [slip] };
  const next = { ...old, balance: 110, balanceAsOf: date, topUps: [slip, { ...slip }] };
  assert.equal(verifyCredit(old, next, state, date), 20);
  assert.ok(Number.isNaN(verifyCredit(old, next, { ...state, subscriptions: [] }, date)));
  assert.equal(verifyCredit(old, { ...next, topUps: [] }, state, date), undefined);
  assert.ok(Number.isNaN(verifyCredit(old, { ...next, currency: 'EUR' }, state, date)));
});
