import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parsers } from 'prettier/plugins/typescript';
import { openD1 } from '../docker/d1.mjs';
import { liveRates } from '../scripts/fx-fixtures.ts';
import type { Env } from '../worker/env.ts';
import { sha256 } from '../worker/auth.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { createSyncToken, revokeSyncToken } from '../worker/sync-auth.ts';
import { BatchStore, batchReadStmts } from '../worker/sync-store.ts';
import { loadState, putKv, remove as removeRow, replaceAll, upsert } from '../worker/store.ts';
import { exportSubscriptionsCsv } from './csv.ts';
import { runwayFor } from './billing.ts';
import {
  balanceAnchorHash,
  balanceBasisHash,
  computeViewId,
  contentHash,
  EMPTY_CAPABILITIES,
  MIN_CLIENT_PROTOCOL,
  SERVER_CAPABILITIES,
  methodReferencesHash,
  parseCapabilities,
  supportsFeature,
} from './sync-check.ts';
import {
  BASELINE_FIELDS,
  BASELINE_PROTOCOL,
  SCHEMA_FIELDS,
  SCHEMA_OBJECTS,
  hasUnsupportedFields,
  checkWholeLedgerCapability,
  inspectLedgerRequirements,
  liftWrite,
  projectDoc,
  projectedHash,
} from './sync-projection.ts';
import type { SyncOp } from '../worker/sync-ops.ts';
import type { PaymentMethod, Subscription } from './types.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: 'export default ' + readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const { exportAll, restoreAll } = await import('../worker/backup.ts');
const { disasterRecovery, hello, parseSyncRequest, runSync } = await import('../worker/sync.ts');
const { SyncExec } = await import('../worker/sync-ops.ts');
hook.deregister();

const date = '2026-03-10';
const at = { date };
const wallet: PaymentMethod = { id: 'w', kind: 'prepaid', name: 'Wallet', currency: 'USD', balance: 100, balanceAsOf: '2026-03-01' };
const sub: Subscription = {
  id: 's',
  name: 'Fee',
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  status: 'active',
  category: 'Home',
  tags: [],
  start: '2026-03-05',
  methodId: 'w',
};
const target = 'method/w';
const base = { protocol: 1, installId: 'fictional' };
async function fixture(m = wallet, subs: Subscription[] = []) {
  const env = { DB: openD1(':memory:') } as Env;
  await ensureMigrated(env);
  await loadState(env);
  await replaceAll(env, subs, [m], 'replace');
  await createSyncToken(env, 'Fixture');
  const reg = await runSync(env, parseSyncRequest({ ...base, register: true }));
  assert.equal(reg.status, 200);
  const { ledgerId, drEpoch } = reg.body;
  let mid = 0;
  const push = async (op: SyncOp, opts = {}) => {
    const req = parseSyncRequest({ ...base, ledgerId, drEpoch, ackedMid: mid, mutations: [{ mid: ++mid, op: { at, ...op } }] });
    const r = await runSync(env, req, opts);
    assert.equal(r.status, 200);
    return r.body.rejections;
  };
  const state = () => loadState(env, false);
  const method = async () => (await state()).methods.find((x) => x.id === 'w')!;
  const top = async (commandId = 'credit', mode = 'credit', day = date) => {
    const st = await state();
    return {
      name: 'top_up@1',
      target,
      at: { date: day },
      args: { commandId, mode, currency: 'USD', topUp: { date: day, amount: 20 } },
      expect: {
        anchorHash: await balanceAnchorHash(st.methods.find((x) => x.id === 'w')),
        basisHash: await balanceBasisHash(st, 'w', day),
      },
    };
  };
  return { env, state, method, push, top, ledgerId, drEpoch };
}

// Frozen v1.106.0 known fields, independent of the live TypeScript types.
const known291 = {
  TopUp: 'date amount cost costCurrency note',
  Payment: 'currency date amount note kind settled methodId funding serviceDate periods',
  FundingPart: 'methodId amount',
  Phase:
    'start billingStart end stop price currency cycle billing methodId region priceHistory intro bonus payments nextDue note planned bundle included bundleAvail contract renewal chargeLeadDays cancelLeadDays renewalHistory renewalOffsetDays',
  PaymentMethod:
    'id name kind currency balance balanceAsOf balanceExpires last4 color region notes lowRunwayDays cashback brand logo logoWide order bank network phone url topUps',
  Subscription:
    'id name icon url manageUrl category tags price currency cycle billing settlement settledBefore start estimateFrom billingStart end stop status trialEnd pausedAt pauses methodId region share proxy remindDays expires planned priceHistory phases showOnPublic payments transfers perks resales nextDue intro bonus bundle included bundleAvail meters readings account notes createdAt updatedAt contract renewal chargeLeadDays cancelLeadDays renewalHistory renewalOffsetDays',
};
function read291(kind: keyof typeof known291, doc: object) {
  return Object.fromEntries(
    Object.entries(doc)
      .filter(([k]) => known291[kind].split(' ').includes(k))
      .map(([k, v]) => [k, k === 'topUps' ? v.map((t) => read291('TopUp', t)) : v]),
  );
}
const ctx = {
  capabilities: EMPTY_CAPABILITIES,
  view: 'ledger.v1',
  policy: [
    { kind: 'method', capability: 'fee.v2', field: 'fees', financial: true, dependsOn: ['currency'] },
    { kind: 'method', capability: 'id.v2', collection: 'topUps', field: 'id' },
  ],
} as const;

test('Build 291 hello, anonymous privacy, view mismatch between pages and fresh baseline', async () => {
  const f = await fixture(wallet, [sub]);
  const anon = await hello(f.env, false);
  assert.deepEqual(anon.capabilities, SERVER_CAPABILITIES);
  for (const k of ['ledger', 'ledgerId', 'view', 'counts']) assert.ok(!(k in anon));
  const h = await hello(f.env, true);
  assert.deepEqual(h.ledger, inspectLedgerRequirements(await f.state()));
  assert.equal(h.view, 'ledger.v1');
  const legacy = Object.fromEntries(
    Object.entries(JSON.parse(JSON.stringify(h))).filter(([k]) =>
      ['protocol', 'minClientProtocol', 'ops', 'engine', 'counts', 'ledgerId', 'syncEnabled'].includes(k),
    ),
  );
  assert.equal(legacy.protocol, 1);
  assert.deepEqual(legacy.ops.replace, [1, 1]);
  const req = parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch });
  const page = await runSync(f.env, req, { pageBytes: 1 });
  assert.equal(page.body.more, true);
  const mismatch = await runSync(f.env, { ...req, cookie: page.body.cookie, view: 'ledger.v0' });
  assert.deepEqual(mismatch, { status: 409, body: { error: 'projection_changed', code: 'projection_changed', view: 'ledger.v1' } });
  const reset = await runSync(f.env, { ...req, view: mismatch.body.view, cookie: null });
  assert.equal(reset.body.full, true);
  assert.deepEqual(reset.body.ledger, h.ledger);
  assert.equal(reset.body.view, h.view);
  assert.deepEqual(read291('Subscription', sub), sub);
});
test('capability axes, operation ranges, malformed clients and representation-only view', () => {
  for (const client of [1, 'x', [], { protocol: 'x' }, { schema: ['x', 'x'] }, { compute: [1] }, { extra: [] }]) {
    assert.throws(() => parseSyncRequest({ ...base, client }), { status: 400, code: 'invalid_capabilities' });
  }
  assert.equal(parseCapabilities(null), EMPTY_CAPABILITIES);
  assert.equal(computeViewId(SERVER_CAPABILITIES, []), 'ledger.v1');
  assert.equal(supportsFeature({ ops: ['top_up@1'], engine: ['balance.book.v1'] }, { ops: { top_up: [1, 1] }, engine: SERVER_CAPABILITIES }), true);
  assert.equal(supportsFeature({ ops: ['top_up@2'] }, { ops: { top_up: [1, 1] } }), false);
});
test('projection is lossless, respects dependencies and preserves nested identity on reorder', async () => {
  const canonical = {
    ...wallet,
    fees: { fixed: 2 },
    topUps: [
      { id: 'a', date, amount: 1 },
      { id: 'b', date, amount: 2 },
    ],
  };
  const visible = read291('PaymentMethod', canonical);
  assert.deepEqual(projectDoc(target, canonical, ctx), visible);
  assert.equal(await projectedHash(target, canonical, ctx), await contentHash(visible));
  assert.deepEqual(liftWrite(target, canonical, visible, ctx), { ok: true, doc: canonical });
  const edited = { ...visible, name: 'New', topUps: visible.topUps.toReversed() };
  const lifted = liftWrite(target, canonical, edited, ctx);
  assert.equal(lifted.ok, true);
  assert.deepEqual(projectDoc(target, lifted.doc, ctx), edited);
  assert.equal(lifted.doc.topUps[0].id, 'b');
  for (const bad of [null, { ...visible, currency: 'EUR' }, canonical]) {
    const result = liftWrite(target, canonical, bad, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'lossy_write');
    assert.doesNotMatch(result.detail, /fees|fixed|topUps/);
  }
  const f = await fixture({ ...wallet, topUps: canonical.topUps });
  const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
  const exec = new SyncExec(f.env, store, ctx);
  const legacy = read291('PaymentMethod', await f.method());
  assert.deepEqual(await exec.run({ name: 'replace@1', at, target, expect: { hash: await contentHash(legacy) }, doc: null }), { ok: true });
  assert.equal(exec.current(target), undefined);
});
test('whole-ledger import checks both directions before replacing anything', async () => {
  const hidden = { ...wallet, fees: { fixed: 2 } };
  const active = inspectLedgerRequirements({ methods: [hidden], subscriptions: [] }, ctx.policy);
  const empty = inspectLedgerRequirements({ methods: [], subscriptions: [] }, ctx.policy);
  const upgraded = { ...SERVER_CAPABILITIES, schema: ['fee.v2'] };
  assert.equal(checkWholeLedgerCapability(active, empty, EMPTY_CAPABILITIES, upgraded), false);
  assert.equal(checkWholeLedgerCapability(empty, active, upgraded, SERVER_CAPABILITIES), false);
  assert.equal(checkWholeLedgerCapability(active, active, upgraded, upgraded), true);
  for (const [before, after] of [
    [wallet, hidden],
    [hidden, wallet],
  ]) {
    const f = await fixture(before);
    const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
    const r = await new SyncExec(f.env, store, ctx).run({ name: 'import_ledger@1', at, objects: [[target, after]] });
    assert.equal(r.code, 'invalid');
    assert.match(r.detail, /ledger_requires_newer_client/);
    assert.equal(store.changed(), false);
  }
});
test('command replay survives new mids, deleted slip, payload mismatch and restored generation', async () => {
  const f = await fixture();
  const top = await f.top();
  assert.deepEqual(await f.push(top), []);
  assert.deepEqual(await f.push(top), []);
  const credited = await f.method();
  assert.equal(credited.balance, 120);
  assert.deepEqual(credited.topUps, [{ date, amount: 20 }]);
  assert.deepEqual(await f.push({ name: 'replace@1', target, expect: { hash: await contentHash(credited) }, doc: { ...credited, topUps: [] } }), []);
  assert.deepEqual(await f.push(top), []);
  assert.deepEqual((await f.method()).topUps, []);
  const [bad] = await f.push({ ...top, args: { ...top.args, mode: 'history' } });
  assert.equal(bad.code, 'id_conflict');
  assert.equal(bad.reason, 'command_payload_mismatch');
  await replaceAll(f.env, [], [wallet], 'replace');
  assert.equal((await f.push(top))[0].reason, 'generation_changed');
});
test('late payment reprices two credits from the original anchor', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  assert.equal((await f.method()).balance, 110);
  assert.deepEqual(await f.push(await f.top('next', 'credit', '2026-03-12')), []);
  assert.deepEqual(await f.push({ name: 'record_payment@1', target: 'sub/s', args: { subscription: 's', date: sub.start, amount: 35 } }), []);
  assert.equal((await f.method()).balance, 105);
});
test('legacy stale balance conflicts but a cosmetic replace still succeeds', async () => {
  const f = await fixture(wallet, [sub]);
  const op = { name: 'replace@1', target, expect: { hash: await contentHash(wallet) } };
  const [err] = await f.push({ ...op, doc: { ...wallet, balance: 120, balanceAsOf: date, topUps: [{ date, amount: 20 }] } });
  assert.equal(err.code, 'expect_failed');
  assert.equal(err.reason, 'balance_basis_changed');
  assert.deepEqual(await f.push({ ...op, doc: { ...wallet, color: 'red' } }), []);
  assert.equal((await f.method()).balance, 100);
});
test('history, initialization, invalid future slips and clearing a calibration', async () => {
  const f = await fixture({ ...wallet, balance: undefined, balanceAsOf: undefined });
  const history = await f.top('hist', 'history');
  assert.deepEqual(await f.push(history), []);
  assert.equal((await f.method()).balance, undefined);
  const init = await f.top('init', 'initialize');
  assert.equal((await f.push({ ...init, args: { ...init.args, topUp: { date: '2026-03-11', amount: 1 } } }))[0].reason, 'future_top_up');
  assert.deepEqual(await f.push(init), []);
  assert.equal((await f.method()).balance, 20);
  const { expect } = await f.top();
  assert.deepEqual(
    await f.push({ name: 'calibrate_balance@1', target, expect, args: { commandId: 'clear', balance: null, balanceAsOf: null, currency: 'USD' } }),
    [],
  );
  assert.equal((await f.method()).balance, undefined);
  assert.equal(await f.env.DB.prepare('SELECT COUNT(*) AS n FROM ledger_command_receipts WHERE checkpoint_json IS NOT NULL').first('n'), 0);
});
test('live expiry is inclusive and never resurrects credit, retaining debt and refunds', async () => {
  for (const [start, price, expected] of [
    ['2026-03-04', 10, 20],
    ['2026-03-07', 10, 10],
    ['2026-03-07', 30, -10],
    ['2026-03-05', 130, -10],
    ['2026-03-10', 10, 10],
  ] as const) {
    const f = await fixture({ ...wallet, balanceExpires: '2026-03-05' }, [{ ...sub, start, price }]);
    const op = await f.top();
    assert.deepEqual(await f.push({ ...op, args: { ...op.args, balanceExpires: '2027-01-01' } }), []);
    assert.equal((await f.method()).balance, expected, start);
  }
  const f = await fixture({ ...wallet, balanceExpires: '2026-03-05' }, [{ ...sub, payments: [{ kind: 'refund', amount: -5, date: '2026-03-08' }] }]);
  const top = await f.top();
  assert.deepEqual(await f.push({ ...top, args: { ...top.args, balanceExpires: null } }), []);
  assert.equal((await f.method()).balance, 25);
  const onDay = await fixture({ ...wallet, balanceExpires: date }, [{ ...sub, start: date }]);
  assert.deepEqual(await onDay.push(await onDay.top()), []);
  assert.equal((await onDay.method()).balance, 110);
});
test('shortfall fingerprint is independent of spentSince and cosmetics', async () => {
  const m = { ...wallet, balance: 1 };
  const f = await fixture(m, [{ ...sub, start: date }]);
  const st = await f.state();
  assert.equal(runwayFor(m, st, date)!.spentSince, 0);
  const hash = await balanceBasisHash(st, 'w', date);
  assert.equal(hash, await balanceBasisHash({ ...st, methods: [{ ...m, color: 'blue', name: 'Else' }] }, 'w', date));
  assert.notEqual(hash, await balanceBasisHash({ ...st, subscriptions: [] }, 'w', date));
});
test('kv.fx changes after prepare force revision retry and sustained races exhaust three attempts', async () => {
  const f = await fixture();
  let calls = 0;
  const fx = (await f.state()).fx;
  assert.deepEqual(
    await f.push(await f.top(), {
      beforeCommit: async () => {
        if (++calls === 1) await putKv(f.env, 'fx', { ...fx, fetchedAt: date });
      },
    }),
    [],
  );
  assert.equal(calls, 2);
  const op = await f.top('next');
  const req = parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch, mutations: [{ mid: 2, op }] });
  const res = await runSync(f.env, req, {
    beforeCommit: async () => {
      await putKv(f.env, 'fx', { ...fx, fetchedAt: String(++calls) });
    },
  });
  assert.equal(res.status, 503);
  assert.equal(calls, 5);
  assert.equal((await f.method()).balance, 120);
});
test('concurrent fourth binding prevents deletion and migrate verifies destination', async () => {
  const f = await fixture(
    wallet,
    [1, 2, 3].map((i) => ({ ...sub, id: 's' + i })),
  );
  const dest = { ...wallet, id: 'd' };
  await upsert(f.env, 'methods', 'd', dest);
  const op = {
    name: 'delete_method@1',
    target,
    args: { commandId: 'delete', action: { type: 'migrate', into: 'd' } },
    expect: {
      methodHash: await contentHash(wallet),
      referencesHash: await methodReferencesHash(await f.state(), 'w'),
      destinationHash: await contentHash(dest),
    },
  };
  let calls = 0;
  const [failure] = await f.push(op, {
    beforeCommit: async () => {
      if (!calls++) await upsert(f.env, 'subscriptions', 's4', { ...sub, id: 's4' });
    },
  });
  assert.equal(failure.reason, 'references_changed');
  op.expect.referencesHash = await methodReferencesHash(await f.state(), 'w');
  assert.equal((await f.push({ ...op, expect: { ...op.expect, destinationHash: 'wrong' } }))[0].reason, 'destination_changed');
  assert.deepEqual(await f.push(op), []);
  assert.deepEqual(await f.push(op), []);
  assert.equal(await f.method(), undefined);
  assert.ok((await f.state()).subscriptions.every((s) => s.methodId === 'd'));
  assert.equal((await f.push({ ...op, args: { ...op.args, commandId: 'never' } }))[0].code, 'target_deleted');
});
const atomic = (ops: SyncOp[], commandId = 'tx') => ({ name: 'atomic@1', at, args: { commandId, ops } });
test('atomic rejects malformed children and counts expanded operations', () => {
  const noop = { name: 'noop@1' };
  const imp = { name: 'import_ledger@1', at, objects: [] };
  const parse = (...ops: SyncOp[]) => parseSyncRequest({ ...base, mutations: ops.map((op, i) => ({ mid: i + 1, op })) });
  for (const child of [imp, atomic([noop]), { name: 'unknown@1' }]) assert.throws(() => parse(atomic([child])), { status: 400, code: 'invalid_atomic' });
  assert.throws(() => parse(atomic([])), { status: 400, code: 'invalid_atomic' });
  assert.throws(() => parse(imp, noop), { status: 400, code: 'invalid_request' });
  assert.throws(() => parse(atomic(Array.from({ length: 300 }, () => ({ ...noop }))), noop), { status: 413, code: 'too_many_mutations' });
});
test('atomic rolls back first credit and all receipts, retaining failedIndex on replay', async () => {
  const f = await fixture();
  const top = { ...(await f.top()), at: undefined };
  const [failure] = await f.push(atomic([top, { name: 'patch@1', target: 'method/gone', fields: { name: { from: 'old', to: 'new' } } }]));
  assert.equal(failure.reason, 'atomic_child_failed');
  assert.equal(failure.failedIndex, 1);
  assert.equal(failure.code, 'target_deleted');
  assert.equal((await f.method()).balance, 100);
  assert.equal(await f.env.DB.prepare('SELECT count(*) AS n FROM ledger_command_receipts').first('n'), 0);
  const pull = await runSync(f.env, parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch }));
  assert.deepEqual(pull.body.rejections, [failure]);
  assert.deepEqual(await f.push(atomic([top])), []);
  assert.deepEqual(await f.push(atomic([top])), []);
  assert.equal((await f.method()).balance, 120);
});
async function webWallet(env: Env) {
  await env.DB.prepare('INSERT INTO sessions(token_hash, expires_at) VALUES (?,?)')
    .bind(await sha256('fictional'), Date.now() + 60000)
    .run();
  return (path: string, body: SyncOp, auth = true) =>
    worker.fetch(
      new Request('https://example.test/api/methods/w/' + path, {
        method: 'POST',
        headers: { origin: 'https://example.test', 'content-type': 'application/json', cookie: auth ? 'sid=fictional' : '' },
        body: JSON.stringify(body),
      }),
      env,
    );
}

test('session-only web wallet commands share receipts with sync and reject stale writes', async () => {
  const f = await fixture();
  const post = await webWallet(f.env);
  const op = await f.top();
  for (const path of ['top-up', 'calibrate']) assert.equal((await post(path, op, false)).status, 401);
  const res = await post('top-up', op);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).balance, 120);
  assert.ok(await f.env.DB.prepare('SELECT checkpoint_json FROM ledger_command_receipts WHERE command_id=?').bind(op.args.commandId).first('checkpoint_json'));
  assert.deepEqual(await f.push(op), []);
  assert.equal((await post('top-up', { ...op, args: { ...op.args, commandId: 'stale' } })).status, 409);
  const calibration = { at, expect: (await f.top()).expect, args: { commandId: 'manual', currency: 'USD', balance: 8, balanceAsOf: date } };
  assert.equal((await post('calibrate', calibration)).status, 200);
  assert.equal((await f.method()).balance, 8);
});

test('editing only expiry keeps the credit chain and a broken chain conflicts', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  assert.deepEqual(await f.push({ name: 'patch@1', target, fields: { balanceExpires: { from: null, to: '2026-05-01' } } }), []);
  const payment = { name: 'record_payment@1', target: 'sub/s', args: { subscription: 's', date: sub.start, amount: 35 } };
  assert.deepEqual(await f.push(payment), []);
  assert.equal((await f.method()).balance, 85);
  assert.equal((await f.method()).balanceExpires, '2026-05-01');
  assert.deepEqual(await f.push(await f.top('later', 'credit', '2026-03-15')), []);
  await f.env.DB.prepare("UPDATE ledger_command_receipts SET checkpoint_json=NULL WHERE command_id='credit'").run();
  const [failure] = await f.push({ ...payment, args: { ...payment.args, date: '2026-03-12', amount: 9 } });
  assert.equal(failure.code, 'expect_failed');
  assert.equal(failure.reason, 'balance_basis_changed');
  assert.equal((await f.method()).balance, 105);
  assert.equal((await f.state()).subscriptions[0].payments?.length, 1);
});

test('missing FX refuses a credit while history keeps the calibrated anchor', async () => {
  const m = { ...wallet, balanceExpires: '2026-03-11' };
  const f = await fixture(m, [{ ...sub, currency: 'ZZZ' }]);
  assert.equal((await f.push(await f.top()))[0].reason, 'balance_unknown');
  const history = await f.top('archive', 'history');
  assert.deepEqual(await f.push({ ...history, args: { ...history.args, balanceExpires: null } }), []);
  assert.equal(await balanceAnchorHash(await f.method()), await balanceAnchorHash(m));
});

test('same-day manual balance edits via replace and web PUT retire stale chains so later credit succeeds', async () => {
  const f = await fixture();
  assert.deepEqual(await f.push(await f.top('c1')), []);
  assert.equal((await f.method()).balance, 120);
  const afterTop = await f.method();
  assert.deepEqual(
    await f.push({ name: 'replace@1', target, expect: { hash: await contentHash(afterTop) }, doc: { ...afterTop, balance: 50, balanceAsOf: date } }),
    [],
  );
  assert.equal((await f.method()).balance, 50);
  assert.deepEqual(await f.push(await f.top('c2')), []);
  assert.equal((await f.method()).balance, 70);

  await f.env.DB.prepare('INSERT INTO sessions(token_hash, expires_at) VALUES (?,?)')
    .bind(await sha256('fictional-put'), Date.now() + 60000)
    .run();
  const putRes = await worker.fetch(
    new Request('https://example.test/api/methods/w', {
      method: 'PUT',
      headers: { origin: 'https://example.test', 'content-type': 'application/json', cookie: 'sid=fictional-put' },
      body: JSON.stringify({ ...(await f.method()), balance: 30, balanceAsOf: date }),
    }),
    f.env,
  );
  assert.equal(putRes.status, 200);
  assert.equal(await f.env.DB.prepare('SELECT COUNT(*) AS n FROM ledger_command_receipts WHERE checkpoint_json IS NOT NULL').first('n'), 0);
  assert.deepEqual(await f.push(await f.top('c3')), []);
  assert.equal((await f.method()).balance, 50);
});

test('web POST /api/import defaults omitted client to server capabilities and rejects malformed client', async () => {
  const f = await fixture();
  await f.env.DB.prepare('INSERT INTO sessions(token_hash, expires_at) VALUES (?,?)')
    .bind(await sha256('fictional-imp'), Date.now() + 60000)
    .run();
  const postImport = (body: object) =>
    worker.fetch(
      new Request('https://example.test/api/import', {
        method: 'POST',
        headers: { origin: 'https://example.test', 'content-type': 'application/json', cookie: 'sid=fictional-imp' },
        body: JSON.stringify(body),
      }),
      f.env,
    );
  assert.equal((await postImport({ subscriptions: [sub], methods: [wallet], mode: 'replace' })).status, 200);
  const bad = await postImport({ subscriptions: [sub], methods: [wallet], mode: 'replace', client: 'invalid' });
  assert.equal(bad.status, 400);
  assert.equal((await postImport({ subscriptions: [sub], methods: [wallet], mode: 'replace', client: EMPTY_CAPABILITIES })).status, 200);
});

test('intents omitting op.target cannot delete objects with hidden financial fields', async () => {
  const subPolicy = [...ctx.policy, { kind: 'sub', capability: 'sub.meta.v2', field: 'hiddenCost', financial: true } as const];
  const hiddenMethod = { ...wallet, fees: { fixed: 2 } };
  const hiddenSub = { ...sub, methodId: undefined, hiddenCost: { value: 3 } };
  const f = await fixture(hiddenMethod, [hiddenSub]);
  const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
  const exec = new SyncExec(f.env, store, { capabilities: EMPTY_CAPABILITIES, view: 'ledger.v1', policy: subPolicy });
  const sp1 = store.savepoint();
  const r1 = await exec.run({ name: 'update_payment_method@1', at, args: { action: 'delete', method: 'w' } });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'invalid');
  assert.match(r1.detail, /lossy_write/);
  store.rollback(sp1);
  assert.ok(store.raw('methods', 'w'));

  const sp2 = store.savepoint();
  const r2 = await exec.run({ name: 'delete_subscription@1', at, args: { subscription: 's' } });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'invalid');
  assert.match(r2.detail, /lossy_write/);
  store.rollback(sp2);
  assert.ok(store.raw('subscriptions', 's'));
});

const other: PaymentMethod = { id: 'n', name: 'Other', kind: 'credit', currency: 'USD' };
const card291 = { id: 'm', name: 'Fictional wallet', kind: 'prepaid', currency: 'USD', balance: 20, balanceAsOf: '2026-12-20' } as const;
const futureCard = { ...card291, fundingMethodId: 'n' };
const split291 = {
  date: '2026-12-15',
  amount: 5,
  funding: [
    { methodId: 'm', amount: 3 },
    { methodId: 'n', amount: 2 },
  ],
};
const service291 = {
  id: 's',
  name: 'Fictional service',
  price: 5,
  currency: 'USD',
  start: '2026-11-01',
  status: 'active',
  cycle: { unit: 'month', every: 1 },
  methodId: 'm',
  payments: [split291],
} as Subscription;
const day291 = { date: '2026-12-27' };

async function legacyLedger(card: object = futureCard, service = service291) {
  const f = await fixture(card as PaymentMethod, [service]);
  await upsert(f.env, 'methods', 'n', other);
  const replace = async (doc: Subscription) => f.push({ name: 'replace@1', at: day291, target: 'sub/s', expect: { hash: await contentHash(service) }, doc });
  const saved = async () => (await f.state()).subscriptions[0];
  return { ...f, replace, saved };
}

for (const into of [undefined, 'n']) {
  const action = into ? 'migrate' : 'delete';
  const removal = into ? { into } : { clear: true };
  const collapsed = { date: split291.date, amount: 5, methodId: into };
  const cascade = { ...service291, methodId: into, payments: [collapsed] };
  test('Build 291 ' + action + ' cannot strip split funding before a locally blocked card deletion', async () => {
    const f = await legacyLedger();
    const [failure] = await f.replace(cascade);
    assert.equal(failure?.reason, 'lossy_write');
    assert.equal(failure.code, 'invalid');
    assert.doesNotMatch(failure.detail, /fundingMethodId/);
    assert.deepEqual(await f.saved(), service291);
    assert.equal((await f.push({ name: 'delete@1', target: 'method/m', ...removal }))[0].reason, 'lossy_write');
    assert.deepEqual(
      (await f.state()).methods.find((m) => m.id === 'm'),
      futureCard,
    );
    assert.deepEqual(await f.saved(), service291);
  });
  test('Build 291 ' + action + ' protects explicit payment methods and phase histories', async () => {
    const payment = { date: split291.date, amount: 5, methodId: 'm' };
    const service = { ...service291, payments: [payment] };
    const f = await legacyLedger(futureCard, service);
    assert.equal((await f.replace(cascade))[0]?.reason, 'lossy_write');
    assert.deepEqual(await f.saved(), service);
    const phase = { start: service.start, price: 5, currency: 'USD', cycle: service.cycle, methodId: 'm' };
    for (const history of [payment, split291]) {
      const phased = { ...service, payments: [], methodId: 'n', phases: [{ ...phase, payments: [history] }] };
      const g = await legacyLedger(futureCard, phased);
      const next = { ...phased, phases: [{ ...phase, methodId: into, payments: [collapsed] }] };
      assert.equal((await g.replace(next))[0]?.reason, 'lossy_write');
      assert.deepEqual(await g.saved(), phased);
    }
  });
  test('Build 291 ' + action + ' still works for an ordinary card and a future enum', async () => {
    for (const card of [card291, { ...card291, kind: 'future-wallet' }]) {
      const f = await legacyLedger(card);
      assert.deepEqual(await f.replace(cascade), []);
      assert.deepEqual(await f.push({ name: 'delete@1', target: 'method/m', ...removal }), []);
      assert.ok(!(await f.state()).methods.some((m) => m.id === 'm'));
      assert.equal((await f.saved()).methodId, into);
      assert.equal((await f.saved()).payments![0].methodId, into);
    }
  });
}

test('Build 291 edits and future enum keep history, even with an unregistered field on the wallet', async () => {
  for (const card of [futureCard, { ...futureCard, kind: 'future-wallet' }, { ...card291, kind: 'future-wallet' }]) {
    const f = await legacyLedger(card);
    assert.deepEqual(await f.replace({ ...service291, price: 8 }), []);
    assert.equal((await f.saved()).price, 8);
    assert.deepEqual((await f.saved()).payments, [split291]);
    assert.deepEqual(
      (await f.state()).methods.find((m) => m.id === 'm'),
      card,
    );
  }
});
test('Build 291 can append payments to a protected card, while moving its methodId is rejected conservatively', async () => {
  const extra = { date: '2026-12-26', amount: 4, methodId: 'm' };
  for (const payments of [[split291], [{ date: split291.date, amount: 5 }], []]) {
    const service = { ...service291, payments };
    const f = await legacyLedger(futureCard, service);
    const appended = { ...service, payments: [extra, ...payments] };
    assert.deepEqual(await f.replace(appended), []);
    assert.deepEqual((await f.saved()).payments, appended.payments);
    assert.equal((await f.saved()).methodId, 'm');

    const g = await legacyLedger(futureCard, service);
    const [err] = await g.replace({ ...service, methodId: 'n' });
    assert.equal(err?.code, 'invalid');
    assert.equal(err?.reason, 'lossy_write');
    assert.deepEqual(await g.saved(), service);
  }
});
test('Build 291 cannot hide lost split funding behind a duplicate or a new payment', async () => {
  const service = { ...service291, payments: [split291, split291] };
  const f = await legacyLedger(futureCard, service);
  const payments = [split291, { date: split291.date, amount: 5 }, { ...split291, date: '2026-12-26' }];
  assert.equal((await f.replace({ ...service, payments }))[0]?.reason, 'lossy_write');
  assert.deepEqual(await f.saved(), service);
});

test('Build 291 offline credit conflicts with a concurrent historical payment on the protected card', async () => {
  const f = await legacyLedger();
  const concurrent = { ...service291, payments: [split291, { date: '2026-12-26', amount: 4, methodId: 'm' }] };
  await upsert(f.env, 'subscriptions', 's', concurrent);
  const doc = { ...card291, balance: 30, balanceAsOf: day291.date, topUps: [{ date: day291.date, amount: 10 }] };
  const [failure] = await f.push({ name: 'replace@1', target: 'method/m', at: day291, expect: { hash: await contentHash(futureCard) }, doc });
  assert.equal(failure.code, 'expect_failed');
  assert.equal(failure.reason, 'balance_basis_changed');
  assert.deepEqual(
    (await f.state()).methods.find((m) => m.id === 'm'),
    futureCard,
  );
  assert.deepEqual(await f.saved(), concurrent);
});

test('the field dictionary matches the minimum client protocol', () => {
  assert.equal(BASELINE_PROTOCOL, MIN_CLIENT_PROTOCOL);
});

test('every persisted field in shared/types.ts belongs to the baseline or its exact schema path', async () => {
  const source = readFileSync(new URL('./types.ts', import.meta.url), 'utf8');
  const ast = await parsers.typescript.parse(source, {});
  const interfaces = new Map();
  for (const statement of ast.body) {
    const node = statement.declaration ?? statement;
    if (node.type === 'TSInterfaceDeclaration') interfaces.set(node.id.name, node);
  }
  function members(name) {
    const node = interfaces.get(name);
    assert.ok(node, 'Missing interface ' + name);
    return [...node.extends.flatMap((base) => members(base.expression.name)), ...node.body.body];
  }

  // Inline types share registry names across subscriptions, phases and bundle snapshots.
  const inline = {
    settled: 'Settled',
    periodDues: 'PeriodDue',
    link: 'MeterLink',
    intro: 'Intro',
    bonus: 'Bonus',
    spans: 'PauseSpan',
    pauses: 'PauseSpan',
    trial: 'Bonus',
    ended: 'ParentEnd',
    cycles: 'CycleSpan',
  };
  function* objects(type, field) {
    if (type.type === 'TSArrayType') yield* objects(type.elementType, field);
    else if (type.type === 'TSUnionType') {
      for (const variant of type.types) yield* objects(variant, field);
    } else if (type.type === 'TSTypeLiteral') {
      assert.ok(inline[field], 'Unmapped inline type for ' + field);
      yield [inline[field], type.members];
    } else if (type.type === 'TSTypeReference') {
      const name = type.typeName.name;
      if (name === 'Array') yield* objects(type.typeArguments.params[0], field);
      else if (interfaces.has(name)) yield [name, members(name)];
    }
  }

  const dictionary = { ...BASELINE_FIELDS, ...SCHEMA_OBJECTS };
  const visited = new Set<string>();
  function check(kind: 'method' | 'sub', entity: keyof typeof dictionary, properties, collection?: string) {
    visited.add(entity);
    for (const property of properties) {
      assert.equal(property.type, 'TSPropertySignature', entity);
      const field = property.key.name ?? property.key.value;
      const path = collection ? collection + '.' + field : field;
      const registered = SCHEMA_FIELDS.some((d) => d.kind === kind && d.collection === collection && d.field === field);
      assert.ok(dictionary[entity].includes(field) || registered, 'Unregistered field ' + kind + '/' + path + ' (' + entity + ')');
      for (const [child, nested] of objects(property.typeAnnotation.typeAnnotation, field)) check(kind, child, nested, path);
    }
  }
  check('method', 'PaymentMethod', members('PaymentMethod'));
  check('sub', 'Subscription', members('Subscription'));
  assert.deepEqual(visited, new Set(Object.keys(dictionary)));
});

test('Build 291 baseline protects unknown keys across projections but never enum values', async () => {
  for (const [kind, fields] of Object.entries(known291)) {
    assert.deepEqual(BASELINE_FIELDS[kind].toSorted(), fields.split(' ').sort());
    assert.ok(Object.isFrozen(BASELINE_FIELDS[kind]));
  }
  const key = 'method/m';
  const withFee = { ...card291, fees: { fixed: 2 } };
  assert.equal(hasUnsupportedFields(key, withFee, ctx), true);
  assert.equal(hasUnsupportedFields(key, withFee, { ...ctx, capabilities: { ...SERVER_CAPABILITIES, schema: ['fee.v2'] } }), false);
  for (const capabilities of [EMPTY_CAPABILITIES, SERVER_CAPABILITIES, { ...SERVER_CAPABILITIES, schema: ['unregistered'] }]) {
    const projection = { ...ctx, capabilities };
    assert.equal(hasUnsupportedFields(key, futureCard, projection), true);
    assert.equal(hasUnsupportedFields(key, { ...card291, kind: 'future-wallet' }, projection), false);
    const edit = { ...read291('PaymentMethod', futureCard), color: 'red' };
    assert.deepEqual(liftWrite(key, futureCard, edit, projection), { ok: true, doc: { ...futureCard, color: 'red' } });
    assert.deepEqual(liftWrite(key, futureCard, null, projection), {
      ok: false,
      code: 'invalid',
      reason: 'lossy_write',
      detail: 'Edit would discard protected data',
    });
  }
  const f = await legacyLedger();
  assert.deepEqual(await f.push({ name: 'replace@1', target: key, expect: { hash: await contentHash(futureCard) }, doc: { ...card291, name: 'Renamed' } }), []);
  assert.deepEqual(
    (await f.state()).methods.find((m) => m.id === 'm'),
    { ...futureCard, name: 'Renamed' },
  );
  const [failure] = await f.push({ name: 'update_payment_method@1', args: { action: 'delete', method: 'm', migrate_to: 'n' } });
  assert.equal(failure.reason, 'lossy_write');
  assert.deepEqual(await f.saved(), service291);
});

test('legacy delete intent resolves a card name before modifying any references', async () => {
  const f = await legacyLedger();
  const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
  const exec = new SyncExec(f.env, store);
  const args = { action: 'delete', method: futureCard.name, migrate_to: 'n' };
  const result = await exec.run({ name: 'update_payment_method@1', at: day291, args });
  assert.equal(result.ok, false);
  assert.match(result.detail, /lossy_write/);
  assert.equal(store.changed(), false);
});

test('nested unregistered data follows the matching top-up, phase, payment and funding source', () => {
  const slip = { date, amount: 5 };
  const canonical = {
    ...wallet,
    topUps: [
      { ...slip, extra: 'one' },
      { ...slip, amount: 9, extra: 'two' },
    ],
  };
  assert.equal(hasUnsupportedFields(target, canonical, ctx), true);
  assert.deepEqual(liftWrite(target, canonical, { ...wallet, topUps: [{ ...slip, amount: 9 }, slip] }, ctx), {
    ok: true,
    doc: { ...wallet, topUps: canonical.topUps.toReversed() },
  });
  assert.equal(liftWrite(target, canonical, { ...wallet, topUps: [] }, ctx).ok, false);
  const ambiguous = {
    ...wallet,
    topUps: [
      { ...slip, extra: 'a' },
      { ...slip, extra: 'b' },
    ],
  };
  assert.equal(liftWrite(target, ambiguous, { ...wallet, topUps: [slip] }, ctx).ok, false);
  const phase = { start: service291.start, price: 5, currency: 'USD', cycle: service291.cycle };
  const history = { ...split291, futurePayment: 2, funding: [{ ...split291.funding[0], futureShare: 3 }, split291.funding[1]] };
  const original = { ...service291, phases: [{ ...phase, futurePhase: 1, payments: [history] }] };
  const key = 'sub/s';
  const edited = { ...service291, name: 'Edited', phases: [{ ...phase, payments: [{ ...split291, note: 'ok', funding: split291.funding.toReversed() }] }] };
  assert.equal(hasUnsupportedFields(key, original, ctx), true);
  const result = liftWrite(key, original, edited, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(result.doc.phases, [{ ...phase, futurePhase: 1, payments: [{ ...history, note: 'ok', funding: history.funding.toReversed() }] }]);
  assert.equal(liftWrite(key, original, service291, ctx).ok, false);
  assert.equal(liftWrite(key, original, null, ctx).ok, false);
});

test('registered hidden fields protect legacy cascades, while explicit support, atomic-capable clients and settings edits remain independent', async () => {
  const f = await legacyLedger({ ...card291, fees: { fixed: 2 } });
  const key = 'sub/s';
  const op = {
    name: 'replace@1',
    target: key,
    at: day291,
    expect: { hash: await contentHash(service291) },
    doc: { ...service291, methodId: 'n', payments: [{ date: split291.date, amount: 5, methodId: 'n' }] },
  };
  for (const capabilities of [EMPTY_CAPABILITIES, { ...EMPTY_CAPABILITIES, schema: ['fee.v2'] }, SERVER_CAPABILITIES]) {
    const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
    const result = await new SyncExec(f.env, store, { ...ctx, capabilities }).run(op);
    if (capabilities === EMPTY_CAPABILITIES) {
      assert.equal(result.ok, false);
      assert.match(result.detail, /lossy_write/);
      assert.equal(store.changed(), false);
    } else assert.deepEqual(result, { ok: true });
  }
  await putKv(f.env, 'settings', { defaultMethodId: 'm' });
  const [settingsErr] = await f.push({ name: 'patch@1', target: 'kv/settings', fields: { defaultMethodId: { from: 'm', to: 'n' } } });
  assert.equal(settingsErr?.code, 'invalid');
  assert.equal(settingsErr?.reason, 'lossy_write');
  assert.equal((await f.state()).settings.defaultMethodId, 'm');
  assert.deepEqual(await f.saved(), service291);
});

test('inferred-payment sub and defaultMethodId on a protected card reject unbind across legacy ops', async () => {
  const inferred = { ...service291, payments: undefined };
  const f = await legacyLedger(futureCard, inferred);
  await putKv(f.env, 'settings', { defaultMethodId: 'm', baseCurrency: 'USD' });

  for (const op of [
    { name: 'replace@1', target: 'sub/s', expect: { hash: await contentHash(inferred) }, doc: { ...inferred, methodId: 'n' } },
    { name: 'patch@1', target: 'sub/s', fields: { methodId: { from: 'm', to: 'n' } } },
    { name: 'patch@1', target: 'sub/s', fields: { methodId: { from: 'm', to: null } } },
    { name: 'update_subscription@1', target: 'sub/s', expect: { methodId: 'm' }, args: { subscription: 's', set: { method: 'n' } } },
    { name: 'update_settings@1', target: 'kv/settings', expect: { defaultMethodId: 'm' }, args: { set: { defaultMethodId: 'n' } } },
    { name: 'patch@1', target: 'kv/settings', fields: { defaultMethodId: { from: 'm', to: null } } },
    {
      name: 'replace@1',
      target: 'kv/settings',
      expect: { hash: await contentHash({ defaultMethodId: 'm', baseCurrency: 'USD' }) },
      doc: { baseCurrency: 'USD' },
    },
  ] as SyncOp[]) {
    const [err] = await f.push(op);
    assert.equal(err?.code, 'invalid', op.name);
    assert.equal(err?.reason, 'lossy_write', op.name);
  }
  assert.equal((await f.saved()).methodId, 'm');
  assert.equal((await f.state()).settings.defaultMethodId, 'm');

  // Unrelated edits and new payments still work.
  assert.deepEqual(await f.push({ name: 'patch@1', target: 'sub/s', fields: { name: { from: inferred.name, to: 'Renamed' } } }), []);
  assert.deepEqual(await f.push({ name: 'patch@1', target: 'kv/settings', fields: { baseCurrency: { from: 'USD', to: 'EUR' } } }), []);
  assert.deepEqual(await f.push({ name: 'record_payment@1', target: 'sub/s', args: { subscription: 's', date: '2026-12-26', amount: 5 } }), []);
  assert.equal((await f.saved()).name, 'Renamed');
  assert.equal((await f.state()).settings.baseCurrency, 'EUR');
  assert.equal((await f.saved()).payments?.length, 1);

  // Ordinary unprotected card can still unbind defaultMethodId and inferred sub.
  const g = await legacyLedger(card291, inferred);
  await putKv(g.env, 'settings', { defaultMethodId: 'm' });
  assert.deepEqual(await g.push({ name: 'patch@1', target: 'sub/s', fields: { methodId: { from: 'm', to: 'n' } } }), []);
  assert.deepEqual(await g.push({ name: 'patch@1', target: 'kv/settings', fields: { defaultMethodId: { from: 'm', to: null } } }), []);
  assert.equal((await g.saved()).methodId, 'n');
  assert.equal((await g.state()).settings.defaultMethodId, undefined);
});

test('same-batch legacy failed method delete rolls back earlier unbinds and keeps unrelated writes', async () => {
  const otherSub: Subscription = { ...service291, id: 'other', name: 'Other', methodId: 'n', payments: undefined };
  const f = await legacyLedger(card291, service291);
  await upsert(f.env, 'subscriptions', 'other', otherSub);
  await putKv(f.env, 'settings', { defaultMethodId: 'm' });
  const req = parseSyncRequest({
    ...base,
    ledgerId: f.ledgerId,
    drEpoch: f.drEpoch,
    mutations: [
      {
        mid: 1,
        op: {
          name: 'replace@1',
          at: day291,
          target: 'sub/s',
          expect: { hash: await contentHash(service291) },
          doc: { ...service291, methodId: undefined, payments: [{ date: split291.date, amount: 5 }] },
        },
      },
      {
        mid: 2,
        op: { name: 'patch@1', at: day291, target: 'kv/settings', fields: { defaultMethodId: { from: 'm', to: null } } },
      },
      {
        mid: 3,
        op: { name: 'patch@1', at: day291, target: 'sub/other', fields: { name: { from: 'Other', to: 'Other renamed' } } },
      },
      {
        mid: 4,
        op: { name: 'replace@1', at: day291, target: 'method/m', expect: { hash: 'stale-hash' }, doc: null },
      },
    ],
  });
  const res = await runSync(f.env, req);
  assert.equal(res.status, 200);
  const rejections = res.body.rejections as Array<{ mid: number; code: string; reason?: string; detail: string }>;
  assert.equal(rejections.length, 3);
  assert.deepEqual(
    rejections.map((r) => [r.mid, r.code, r.reason]),
    [
      [1, 'expect_failed', 'cascade_aborted'],
      [2, 'expect_failed', 'cascade_aborted'],
      [4, 'expect_failed', undefined],
    ],
  );
  assert.equal(rejections[0].detail, 'method/m');
  assert.equal(rejections[1].detail, 'method/m');
  const st = await f.state();
  assert.deepEqual(
    st.subscriptions.find((s) => s.id === 's'),
    service291,
  );
  assert.equal(st.settings.defaultMethodId, 'm');
  assert.equal(st.subscriptions.find((s) => s.id === 'other')?.name, 'Other renamed');
  assert.ok(st.methods.some((m) => m.id === 'm'));
});

async function dormantLedger() {
  const env = { DB: openD1(':memory:') } as Env;
  await ensureMigrated(env);
  await replaceAll(env, [sub], [wallet], 'replace');
  const post = await webWallet(env);
  const command = async (commandId: string, through = date) => {
    const st = await loadState(env, false);
    return {
      name: 'top_up@1',
      at: { date: through },
      args: { commandId, currency: 'USD', mode: 'credit', topUp: { amount: 20, date } },
      expect: { anchorHash: await balanceAnchorHash(st.methods[0]), basisHash: await balanceBasisHash(st, 'w', through) },
    };
  };
  return { env, post, command };
}
const counts = (env: Env) => env.DB.prepare('SELECT count(*) AS total, count(checkpoint_json) AS chains FROM ledger_command_receipts').first();
test('dormant Web wallet retains 200 receipts, retries once and checks both tab fingerprints', async () => {
  const { env, post, command } = await dormantLedger();
  const first = await command('first');
  assert.equal((await post('top-up', first)).status, 200);
  assert.deepEqual(await counts(env), { total: 1, chains: 0 });
  const calibration = { at, expect: (await command('manual')).expect, args: { commandId: 'manual', currency: 'USD', balance: 7, balanceAsOf: date } };
  // Fill the window with real calibrations, including repeated identical anchors.
  for (let i = 0; i < 200; i++) {
    const op = i === 0 ? calibration : { ...calibration, expect: (await command('next')).expect, args: { ...calibration.args, commandId: 'manual-' + i } };
    assert.equal((await post('calibrate', op)).status, 200);
    if (!i) assert.equal((await post('calibrate', op)).status, 200);
  }
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
  assert.equal(await env.DB.prepare("SELECT command_id FROM ledger_command_receipts WHERE command_id='first'").first(), null);
  const latest = await command('latest');
  const stale = await command('stale');
  for (let i = 0; i < 2; i++) {
    const res = await post('top-up', latest);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).balance, 27);
  }
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
  assert.equal((await loadState(env, false)).methods[0].topUps!.length, 2);
  const conflict = await post('top-up', stale);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).reason, 'balance_anchor_changed');
  const late = await command('late', '2026-03-15');
  await upsert(env, 'subscriptions', 's', { ...sub, start: '2026-03-11' });
  const invalid = await post('top-up', late);
  assert.equal(invalid.status, 409);
  assert.equal((await invalid.json()).reason, 'balance_basis_changed');
  assert.equal(await env.DB.prepare('SELECT count(*) AS n FROM sync_objects').first('n'), 0);
  const { item } = await createSyncToken(env, 'Fixture');
  assert.equal((await post('top-up', await command('active'))).status, 200);
  assert.deepEqual(await counts(env), { total: 201, chains: 1 });
  await revokeSyncToken(env, item.id);
  assert.equal((await post('top-up', await command('dormant-again'))).status, 200);
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
});

test('backup restore, replace import, sync import and disaster recovery retire payloads but retain receipt identities', async () => {
  for (const action of ['restore', 'replace', 'sync', 'recovery']) {
    const f = await fixture();
    const op = await f.top();
    assert.deepEqual(await f.push(op), []);
    assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
    const st = await f.state();
    const backup = await exportAll(f.env);
    if (action === 'restore') await restoreAll(f.env, backup);
    if (action === 'replace') await replaceAll(f.env, [], st.methods, 'replace');
    if (action === 'sync') assert.deepEqual(await f.push({ name: 'import_ledger@1', objects: [[target, st.methods[0]]] }), []);
    if (action === 'recovery') await disasterRecovery(f.env);
    assert.deepEqual(await counts(f.env), { total: 1, chains: 0 }, action);
    const post = await webWallet(f.env);
    const response = await post('top-up', op);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).reason, 'generation_changed');
  }
});
test('wallet bookkeeping stays out of backups, CSV, private state, public responses and settings', async () => {
  const { env, post, command } = await dormantLedger();
  await putKv(env, 'settings', { publicView: true });
  const get = async (path: string) => {
    const r = await worker.fetch(new Request('https://example.test/api/' + path, { headers: path === 'state' ? { cookie: 'sid=fictional' } : {} }), env);
    assert.equal(r.status, 200);
    return r.json();
  };
  const settings = async () => [(await exportAll(env)).settings, (await get('state')).settings, (await get('public')).settings];
  const before = await settings();
  for (const enabled of [false, true]) {
    if (enabled) await createSyncToken(env, 'Fixture');
    assert.equal((await post('top-up', await command('private-command-' + enabled))).status, 200);
    const state = await get('state');
    const backup = await exportAll(env);
    const publicState = await get('public');
    const csv = exportSubscriptionsCsv(state);
    assert.equal(backup.version, 4);
    assert.equal(publicState.readonly, true);
    assert.match(csv, /Fee/);
    assert.deepEqual([backup.settings, state.settings, publicState.settings], before);
    for (const output of [backup, state, publicState, csv]) {
      assert.doesNotMatch(
        JSON.stringify(output),
        /ledger_command_receipts|checkpoint_json|payload_hash|command_?id|private-command-|sync_meta|ledgerId|drEpoch|tenantId|customerId|revenuecat|entitlement|commercial|cloudAccountId/i,
      );
    }
  }
});

async function batch(f: Awaited<ReturnType<typeof fixture>>, ops: SyncOp[], client = EMPTY_CAPABILITIES) {
  const res = await runSync(
    f.env,
    parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch, client, mutations: ops.map((op, i) => ({ mid: i + 1, op: { at, ...op } })) }),
  );
  assert.equal(res.status, 200);
  return res.body.rejections as { mid: number; reason?: string; code: string; detail: string; failedIndex?: number }[];
}
const unbind = (id = 's', from = 'w') => ({ name: 'patch@1', target: 'sub/' + id, fields: { methodId: { from, to: null } } });
const staleDelete = { name: 'replace@1', target, expect: { hash: 'stale' }, doc: null };
const latePayment = { name: 'record_payment@1', target: 'sub/s', args: { subscription: 's', date: sub.start, amount: 35 } };
const unrelated = { ...sub, id: 'other', name: 'Other', methodId: undefined };
const patchOther = { name: 'patch@1', target: 'sub/other', fields: { name: { from: 'Other', to: 'Edited' } } };

test('three passes undo a second dependent deletion without duplicating an independent payment', async () => {
  const f = await fixture(wallet, [sub, ...['a', 'b'].map((id) => ({ ...sub, id, methodId: 'n' })), unrelated]);
  await upsert(f.env, 'methods', 'n', other);
  const failures = await batch(f, [
    { ...latePayment, target: 'sub/other', args: { ...latePayment.args, subscription: 'other' } },
    unbind('a', 'n'),
    atomic([unbind(), unbind('b', 'n')]),
    { name: 'delete@1', target: 'method/n' },
    staleDelete,
  ]);
  assert.deepEqual(
    failures.map((r) => [r.mid, r.reason]),
    [
      [2, 'cascade_aborted'],
      [3, 'cascade_aborted'],
      [4, undefined],
      [5, undefined],
    ],
  );
  const st = await f.state();
  assert.deepEqual(Object.fromEntries(st.subscriptions.map((s) => [s.id, s.methodId])), { s: 'w', a: 'n', b: 'n', other: undefined });
  assert.equal(st.subscriptions.find((s) => s.id === 'other')?.payments?.length, 1);
  assert.equal(st.methods.length, 2);
  assert.deepEqual(await counts(f.env), { total: 0, chains: 0 });
});

for (const [label, ops, mid] of [
  ['atomic unbind', [atomic([unbind()]), staleDelete], 1],
  ['atomic delete', [unbind(), atomic([{ name: 'noop@1' }, staleDelete])], 1],
  [
    'renamed method',
    [
      { name: 'patch@1', target, fields: { name: { from: 'Wallet', to: 'Renamed' } } },
      unbind(),
      { name: 'update_payment_method@1', args: { action: 'delete', method: 'Renamed', migrate_to: 'missing' } },
    ],
    2,
  ],
  ['subscription deletion', [{ name: 'delete_subscription@1', args: { subscription: 'Fee' } }, staleDelete], 1],
  [
    'modern delete',
    [unbind(), { name: 'delete_method@1', target, args: { commandId: 'delete', action: { type: 'clear' } }, expect: { methodHash: 'stale' } }],
    1,
  ],
] as const) {
  test('prior unbinding rolls back for ' + label, async () => {
    const f = await fixture(wallet, [sub]);
    const failures = await batch(f, [...ops], label === 'modern delete' ? SERVER_CAPABILITIES : EMPTY_CAPABILITIES);
    assert.deepEqual(
      failures.map((r) => r.mid),
      [mid, mid + 1],
    );
    assert.equal(failures[0].reason, 'cascade_aborted');
    assert.equal(failures[0].detail, target);
    assert.equal((await f.state()).subscriptions[0].methodId, 'w');
    if (label === 'renamed method') assert.equal((await f.method()).name, 'Renamed');
  });
}
test('Builds 260-263 roll back settings and subscription replacements after a stale card deletion', async () => {
  const service = { ...sub, methodId: 'm' };
  const { methodId: _methodId, ...unbound } = service;
  const settings = { defaultMethodId: 'm' };
  const f = await fixture(card291, [service, unrelated]);
  await putKv(f.env, 'settings', settings);
  const failures = await batch(
    f,
    [
      { ...staleDelete, target: 'method/m' },
      { name: 'replace@1', target: 'kv/settings', expect: { hash: await contentHash(settings) }, doc: {} },
      { name: 'replace@1', target: 'sub/s', expect: { hash: await contentHash(service) }, doc: unbound },
      patchOther,
    ],
    EMPTY_CAPABILITIES,
  );
  assert.deepEqual(
    failures.map(({ mid, code, reason }) => [mid, code, reason]),
    [
      [1, 'expect_failed', undefined],
      [2, 'expect_failed', 'cascade_aborted'],
      [3, 'expect_failed', 'cascade_aborted'],
    ],
  );
  assert.deepEqual(
    failures.slice(1).map((r) => r.detail),
    ['method/m', 'method/m'],
  );
  const st = await f.state();
  assert.deepEqual(st.methods, [card291]);
  assert.equal(st.settings.defaultMethodId, 'm');
  assert.deepEqual(
    st.subscriptions.find((s) => s.id === 's'),
    service,
  );
  assert.equal(st.subscriptions.find((s) => s.id === 'other')?.name, 'Edited');
});

test('later unbinding survives a failed deletion with method.delete.v1, and a sequence gap still stops execution', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(
    (await batch(f, [staleDelete, unbind()], SERVER_CAPABILITIES)).map((r) => r.mid),
    [1],
  );
  assert.equal((await f.state()).subscriptions[0].methodId, undefined);
  const g = await fixture(wallet, [sub]);
  const r = await runSync(
    g.env,
    parseSyncRequest({
      ...base,
      ledgerId: g.ledgerId,
      drEpoch: g.drEpoch,
      mutations: [
        { mid: 1, op: { at, ...unbind() } },
        { mid: 3, op: { at, ...staleDelete } },
      ],
    }),
  );
  assert.equal(r.body.expected, 2);
  assert.deepEqual(r.body.rejections, []);
  assert.equal((await g.state()).subscriptions[0].methodId, undefined);
});

test('clearing or merging an ordinary co-payer cannot erase a protected card or a nested funding field', async () => {
  for (const nested of [false, true]) {
    const history = nested ? { ...split291, funding: [{ ...split291.funding[0], futureX: true }, split291.funding[1]] } : split291;
    const f = await legacyLedger(nested ? card291 : futureCard, { ...service291, payments: [history] });
    const st = await f.state();
    for (const op of [
      { name: 'delete@1', target: 'method/n', clear: true },
      { name: 'update_payment_method@1', args: { action: 'delete', method: other.name, migrate_to: 'm' } },
      {
        name: 'delete_method@1',
        target: 'method/n',
        args: { commandId: 'delete', action: { type: 'clear' } },
        expect: { methodHash: await contentHash(other), referencesHash: await methodReferencesHash(st, 'n') },
      },
    ]) {
      const [err] = await f.push(op);
      assert.equal(err?.reason, 'lossy_write', op.name);
      assert.deepEqual(await f.state(), st);
    }
  }
});

test('implicit payment references protect deletes, attribution edits and concurrent clear commands', async () => {
  const service = { ...service291, payments: [{ date: split291.date, amount: 5 }] };
  const f = await legacyLedger(futureCard, service);
  for (const op of [
    { name: 'delete@1', target: 'sub/s' },
    { name: 'replace@1', target: 'sub/s', doc: null, expect: { hash: await contentHash(service) } },
    { name: 'delete_subscription@1', args: { subscription: service.name } },
  ])
    assert.equal((await f.push(op))[0]?.reason, 'lossy_write');
  assert.equal((await f.replace({ ...service, payments: [{ ...service.payments[0], methodId: 'n' }] }))[0]?.reason, 'lossy_write');
  const g = await fixture(wallet, [sub]);
  const op = {
    name: 'delete_method@1',
    target,
    args: { commandId: 'del', action: { type: 'clear' } },
    expect: { methodHash: await contentHash(wallet), referencesHash: await methodReferencesHash(await g.state(), 'w') },
  };
  await upsert(g.env, 'subscriptions', 's', { ...sub, payments: [{ date: sub.start, amount: 9 }] });
  assert.equal((await g.push(op))[0]?.reason, 'references_changed');
});

async function webApi(env: Env) {
  await env.DB.prepare('INSERT INTO sessions(token_hash, expires_at) VALUES (?,?)')
    .bind(await sha256('fixture-api'), Date.now() + 60000)
    .run();
  return (method: string, path: string, body?: unknown, ifMatch?: string) =>
    worker.fetch(
      new Request('https://example.test/api/' + path, {
        method,
        headers: { origin: 'https://example.test', 'content-type': 'application/json', cookie: 'sid=fixture-api', ...(ifMatch ? { 'if-match': ifMatch } : {}) },
        body: JSON.stringify(body),
      }),
      env,
    );
}

test('whole imports protect both directions, merge lifts matching nested rows without losing unknown data', async () => {
  const simple = { ...sub, transfers: [{ kind: 'buy', date, amount: 2, currency: 'USD' }], perks: [{ id: 'p', name: 'Perk' }] };
  const rich = { ...simple, transfers: [{ ...simple.transfers[0], futureX: 3 }], perks: [{ ...simple.perks[0], futureY: 4 }] };
  const client = SERVER_CAPABILITIES;
  for (const [old, incoming] of [
    [rich, simple],
    [simple, rich],
  ]) {
    const f = await fixture(wallet, [old]);
    assert.equal((await f.push({ name: 'import_ledger@1', objects: [['sub/s', incoming]] }))[0]?.reason, 'ledger_requires_newer_client');
    const api = await webApi(f.env);
    const res = await api('POST', 'import', { mode: 'replace', client, subscriptions: [incoming] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'ledger_requires_newer_client');
    assert.deepEqual((await f.state()).subscriptions, [old]);
  }
  const f = await fixture(futureCard, [rich]);
  const api = await webApi(f.env);
  const merge = (body: object) => api('POST', 'import', { mode: 'merge', client, ...body });
  assert.equal(
    (
      await f.push({
        name: 'import_ledger@1',
        objects: [
          ['sub/s', sub],
          ['method/m', card291],
        ],
      })
    )[0]?.reason,
    'ledger_requires_newer_client',
  );
  assert.equal((await merge({ methods: [{ ...futureCard, id: 'new' }] })).status, 400);
  assert.equal((await merge({ subscriptions: [{ ...rich, id: 'new' }] })).status, 400);
  const bad = await merge({ subscriptions: [sub] });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).reason, 'lossy_write');
  const edit = await merge({ methods: [{ ...card291, color: 'blue' }], subscriptions: [{ ...simple, perks: [{ id: 'p', name: 'Updated' }] }] });
  assert.equal(edit.status, 200, await edit.clone().text());
  assert.deepEqual((await f.state()).methods, [{ ...futureCard, color: 'blue' }]);
  assert.deepEqual((await f.state()).subscriptions, [{ ...rich, perks: [{ ...rich.perks[0], name: 'Updated' }] }]);
  assert.equal((await api('POST', 'import', { mode: 'replace', methods: [wallet], subscriptions: [sub] })).status, 200);
});

test('dotted policies and nested objects stay with their parent on reorder, ambiguous edits fail closed', () => {
  const policy = [{ kind: 'sub', collection: 'phases.payments', field: 'secretCost', capability: 'cost.v2', financial: true }] as const;
  const view = { ...ctx, policy };
  const phases = ['2025-01-01', '2026-01-01'].map((start, i) => ({ start, payments: [{ date, amount: 10, secretCost: i }] }));
  const old = { ...sub, phases, contract: { start: date, term: { unit: 'day', every: 3, future: true } } };
  const visible = projectDoc('sub/s', old, view);
  assert.equal(visible.phases[0].payments[0].secretCost, undefined);
  assert.deepEqual(inspectLedgerRequirements({ methods: [], subscriptions: [old] }, policy).activeSchema, ['cost.v2']);
  const edit = { ...visible, phases: visible.phases.toReversed(), contract: { start: date, term: { unit: 'day', every: 3 } } };
  assert.deepEqual(liftWrite('sub/s', old, edit, view), { ok: true, doc: { ...old, phases: phases.toReversed() } });
  assert.equal(liftWrite('sub/s', old, { ...edit, contract: undefined }, view).ok, false);
  assert.equal(hasUnsupportedFields('sub/s', { ...sub, readings: [{ id: 'r', date, values: { arbitrary: 3 } }] }, view), false);
  const transfer = { date, amount: 2, currency: 'USD', kind: 'buy' };
  assert.equal(
    liftWrite(
      'sub/s',
      {
        transfers: [
          { ...transfer, future: 1 },
          { ...transfer, future: 2 },
        ],
      },
      { transfers: [transfer] },
      ctx,
    ).ok,
    false,
  );
});

test('equal timestamp dormant receipts retain the last insertion, disabling immediately trims active history', async () => {
  const { env, post, command } = await dormantLedger();
  const store = new BatchStore(await env.DB.batch(batchReadStmts(env)));
  for (let i = 0; i <= 200; i++)
    store.putReceipt({
      command_id: i === 200 ? 'aaa-latest' : 'zzz-' + i,
      generation: store.generation,
      payload_hash: 'hash',
      op_name: 'calibrate_balance@1',
      applied_at: '2026-01-01T00:00:00.000Z',
      checkpoint_json: null,
    });
  await env.DB.batch(store.commitStmts(env, { dormant: true }));
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
  const retained = () => env.DB.prepare("SELECT command_id FROM ledger_command_receipts WHERE command_id IN ('aaa-latest','zzz-0')").first('command_id');
  assert.equal(await retained(), 'aaa-latest');
  await env.DB.prepare("UPDATE ledger_command_receipts SET checkpoint_json='{}' WHERE command_id='aaa-latest'").run();
  const { item } = await createSyncToken(env, 'Fixture');
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
  assert.equal((await post('top-up', await command('active'))).status, 200);
  assert.deepEqual(await counts(env), { total: 201, chains: 1 });
  await revokeSyncToken(env, item.id);
  assert.deepEqual(await counts(env), { total: 200, chains: 0 });
  assert.equal(await retained(), 'aaa-latest');
});

test('a same-value calibration racing a credit clears only its parent and forces a retry without a rev change', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  const post = await webWallet(f.env);
  const rev = (await f.state()).rev;
  let runs = 0;
  const second = await f.top('second', 'credit', '2026-03-12');
  assert.deepEqual(
    await f.push(second, {
      beforeCommit: async () => {
        if (++runs !== 1) return;
        const r = await post('calibrate', {
          at,
          expect: (await f.top()).expect,
          args: { commandId: 'reset', balance: 110, balanceAsOf: date, currency: 'USD' },
        });
        assert.equal(r.status, 200);
        assert.equal((await f.state()).rev, rev);
        assert.deepEqual(await counts(f.env), { total: 2, chains: 0 });
      },
    }),
    [],
  );
  assert.equal(runs, 2);
  const point = await f.env.DB.prepare("SELECT checkpoint_json FROM ledger_command_receipts WHERE command_id='second'").first('checkpoint_json');
  assert.equal(JSON.parse(point).parent, undefined);
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 130);
});

const mcpCtx = (env: Env) => ({ env, access: { client: 'mcp', scope: 'write' }, today: date }) as const;
const lateSub = { ...sub, payments: [{ date: sub.start, amount: 35 }] };
for (const entry of ['PUT', 'DELETE', 'merge', 'record_payment', 'writePeople', 'remove', 'upsert']) {
  test(entry + ' reconciles cash with the same ledger commit', async () => {
    const f = await fixture(wallet, [sub]);
    assert.deepEqual(await f.push(await f.top()), []);
    assert.equal((await f.method()).balance, 110);
    const api = await webApi(f.env);
    if (entry === 'record_payment') {
      const { record_payment } = await import('../worker/ai/subscription-tools.ts');
      await record_payment.run(latePayment.args, mcpCtx(f.env));
    } else if (entry === 'writePeople') {
      const { writePeople } = await import('../worker/store.ts');
      await writePeople(f.env, [], [{ ...lateSub }]);
    } else if (entry === 'remove') {
      const { remove } = await import('../worker/store.ts');
      await remove(f.env, 'subscriptions', 's');
    } else if (entry === 'upsert') await upsert(f.env, 'subscriptions', 's', { ...lateSub });
    else {
      const res =
        entry === 'merge'
          ? await api('POST', 'import', { mode: 'merge', subscriptions: [lateSub] })
          : await api(entry, 'subscriptions/s', entry === 'PUT' ? lateSub : undefined);
      assert.equal(res.status, 200, await res.clone().text());
      assert.ok(res.headers.has('x-calends-rev'));
      assert.equal(res.headers.has('x-calends-rev-from'), false);
    }
    assert.equal((await f.method()).balance, entry === 'DELETE' || entry === 'remove' ? 120 : 85);
    assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
    assert.deepEqual(await f.push(await f.top('further')), []);
  });
}

for (const entry of ['MCP', 'merge', 'delete and recreate']) {
  test(entry + ' retires a calibrated wallet without blocking unrelated edits', async () => {
    const f = await fixture(wallet, [sub, unrelated]);
    assert.deepEqual(await f.push(await f.top()), []);
    const api = await webApi(f.env);
    const changed = { ...(await f.method()), balance: 7 };
    if (entry === 'MCP') {
      const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
      await paymentMethodTool.run({ method: 'w', balance: 7 }, mcpCtx(f.env));
    } else if (entry === 'merge') {
      assert.equal((await api('POST', 'import', { mode: 'merge', methods: [changed] })).status, 200);
    } else {
      assert.equal((await api('DELETE', 'methods/w?clear=1')).status, 200);
      assert.deepEqual(await counts(f.env), { total: 1, chains: 0 });
      assert.equal((await api('PUT', 'methods/w', changed, '-')).status, 200);
    }
    assert.deepEqual(await counts(f.env), { total: 1, chains: 0 });
    assert.deepEqual(await f.push(patchOther), []);
    assert.equal((await f.method()).balance, 7);
  });
}
test('web edits retire only the wallet whose new cash cannot be priced', async () => {
  const f = await fixture(wallet, [sub, unrelated]);
  const n = { ...wallet, id: 'n' };
  await upsert(f.env, 'methods', 'n', n);
  assert.deepEqual(await f.push(await f.top()), []);
  const otherTop = await f.top('other');
  otherTop.expect.basisHash = await balanceBasisHash(await f.state(), 'n', date);
  otherTop.expect.anchorHash = await balanceAnchorHash(n);
  assert.deepEqual(await f.push({ ...otherTop, target: 'method/n' }), []);
  await upsert(f.env, 'subscriptions', 's', { ...sub, currency: 'ZZZ' });
  assert.equal((await f.method()).balance, 110);
  assert.deepEqual(await counts(f.env), { total: 2, chains: 1 });
  assert.deepEqual(await f.push(patchOther), []);
});

test('conditional method PUT rejects a stale tab and PATCH preserves the live balance and history', async () => {
  const f = await fixture(wallet, [sub]);
  const api = await webApi(f.env);
  const hash = await contentHash(await f.method());
  assert.deepEqual(await f.push(await f.top()), []);
  for (const tag of [hash, '-']) {
    const res = await api('PUT', 'methods/w', { ...wallet, color: 'red' }, tag);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'write_conflict');
  }
  for (const body of [
    { balance: 20 },
    { balanceAsOf: date },
    { currency: 'EUR' },
    { topUps: [] },
    { kind: 'credit' },
    { name: ' ' },
    { order: -1 },
    { order: '1' },
  ])
    assert.equal((await api('PATCH', 'methods/w', body)).status, 400);
  assert.equal((await api('PATCH', 'methods/missing', { order: 0 })).status, 404);
  const latest = await f.method();
  const res = await api('PATCH', 'methods/w', { order: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ...latest, order: 2 });
  assert.equal((await f.method()).balance, 110);
  assert.deepEqual((await f.method()).topUps, [{ date, amount: 20 }]);
  const pm = await f.method();
  assert.equal((await api('PUT', 'methods/w', { ...pm, color: 'red' }, JSON.stringify(await contentHash(pm)))).status, 200);
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 85);
});

for (const entry of ['replace', 'intent']) {
  test('legacy ' + entry + ' extends a credit chain and historical payment reprices 130 to 105', async () => {
    const f = await fixture(wallet, [sub]);
    assert.deepEqual(await f.push(await f.top()), []);
    const old = await f.method();
    const replace = (balance: number, tops: object[]) => ({ name: 'replace@1', target, expect: { hash }, doc: { ...old, balance, topUps: tops } });
    const hash = await contentHash(old);
    const added = [
        { date, amount: 9 },
        { date, amount: 11 },
      ],
      first = old.topUps![0];
    if (entry === 'replace') {
      for (const op of [
        replace(131, [...added, first]),
        replace(122, [added[0], first]),
        replace(130, [...added]),
        replace(130, [{ date: '2026-03-11', amount: 20 }, first]),
        replace(130, [{ date, amount: -1 }, { date, amount: 21 }, first]),
      ]) {
        assert.equal((await f.push(op))[0]?.reason, 'balance_basis_changed');
        assert.deepEqual(await f.method(), old);
      }
      assert.deepEqual(await f.push(replace(130, [...added, first])), []);
    } else {
      assert.deepEqual(await f.push({ name: 'update_payment_method@1', args: { method: 'Wall', top_up: { date, amount: 20 } } }), []);
    }
    assert.equal((await f.method()).balance, 130);
    const checkpoint = await f.env.DB.prepare("SELECT checkpoint_json FROM ledger_command_receipts WHERE command_id LIKE 'legacy:%'").first('checkpoint_json');
    assert.equal(JSON.parse(checkpoint).parent, 'credit');
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, 105);
  });
}

test('a projected slip identity cannot bypass legacy credit checks after reordering', async () => {
  const prior = { date, amount: 4, id: 'hidden' };
  const f = await fixture({ ...wallet, topUps: [prior] }, [sub]);
  const store = new BatchStore(await f.env.DB.batch(batchReadStmts(f.env)));
  const exec = new SyncExec(f.env, store, ctx);
  const visible = exec.current(target);
  const op = {
    at,
    name: 'replace@1',
    target,
    expect: { hash: await contentHash(visible) },
    doc: { ...visible, balance: 120, balanceAsOf: date, topUps: [{ date, amount: 20 }, ...visible.topUps] },
  };
  const result = await exec.run(op);
  assert.equal(result.code, 'expect_failed');
  assert.match(result.detail, /balance_basis_changed/);
  assert.equal(store.changed(), false);
});

test('atomic preflight returns the same 400 for direct runSync and leaves the prefix uncommitted', async () => {
  const f = await fixture(wallet, [sub]);
  const req = parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch, mutations: [{ mid: 1, op: { at, ...unbind() } }] });
  for (const mid of [2, 3]) {
    const mutations = [...req.mutations, { mid, op: atomic([]) }];
    assert.throws(() => parseSyncRequest({ ...req, mutations }), { status: 400, code: 'invalid_atomic' });
    assert.deepEqual(await runSync(f.env, { ...req, mutations }), { status: 400, body: { error: 'invalid_atomic', code: 'invalid_atomic' } });
    assert.equal((await f.state()).subscriptions[0].methodId, 'w');
  }
  assert.deepEqual(await f.push(unbind()), []);
});

test('a failed atomic group protects every deletion target, including unexecuted children', async () => {
  const f = await fixture(wallet, [sub, { ...sub, id: 'b', methodId: 'n' }, unrelated]);
  await upsert(f.env, 'methods', 'n', other);
  const deletes = ['w', 'n'].map((id) => ({
    name: 'delete_method@1',
    target: 'method/' + id,
    args: { commandId: 'remove-' + id, action: { type: 'clear' } },
    expect: { methodHash: 'stale' },
  }));
  const rejected = await batch(f, [unbind(), unbind('b', 'n'), patchOther, atomic(deletes)], SERVER_CAPABILITIES);
  assert.deepEqual(
    rejected.map((r) => [r.mid, r.reason]),
    [
      [1, 'cascade_aborted'],
      [2, 'cascade_aborted'],
      [4, 'atomic_child_failed'],
    ],
  );
  assert.equal(rejected[1].detail, 'method/n');
  assert.equal(rejected[2].failedIndex, 0);
  const st = await f.state();
  assert.equal(st.methods.length, 2);
  assert.deepEqual(
    st.subscriptions.map((s) => s.methodId),
    ['w', 'n', undefined],
  );
  assert.equal(st.subscriptions[2].name, 'Edited');
});

test('a card unbound inside a cancelled atomic group also cancels earlier edits for the other deleted card', async () => {
  const f = await fixture(wallet, [sub, { ...sub, id: 'b', methodId: 'n' }]);
  await upsert(f.env, 'methods', 'n', other);
  const rejected = await batch(f, [unbind('b', 'n'), atomic([unbind(), { name: 'delete@1', target: 'method/n' }]), staleDelete]);
  assert.deepEqual(
    rejected.map((r) => r.mid),
    [1, 2, 3],
  );
  assert.equal(rejected[0].detail, 'method/n');
  assert.deepEqual(
    (await f.state()).subscriptions.map((s) => s.methodId),
    ['w', 'n'],
  );
});

test('explicit merge rejects new or modified unknown fields on existing rows but accepts an unchanged echo', async () => {
  const perk = { id: 'p', name: 'Initial', futureY: 7 };
  const old = { ...sub, perks: [perk] };
  const f = await fixture(wallet, [old]);
  const api = await webApi(f.env);
  const merge = (body: object) => api('POST', 'import', { mode: 'merge', client: SERVER_CAPABILITIES, ...body });
  for (const payload of [
    { methods: [{ ...wallet, fundingMethodId: 'n' }] },
    { subscriptions: [{ ...old, transfers: [{ kind: 'buy', date, amount: 1, currency: 'USD', futureX: 9 }] }] },
    { subscriptions: [{ ...old, perks: [{ ...perk, futureY: 8 }] }] },
    { subscriptions: [{ ...old, perks: [{ ...perk, futureZ: 8 }] }] },
  ]) {
    const res = await merge(payload);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'lossy_write');
    assert.deepEqual(await f.method(), wallet);
    assert.deepEqual((await f.state()).subscriptions, [old]);
  }
  const changed = { ...old, perks: [{ ...perk, name: 'Renamed' }] };
  assert.equal((await merge({ subscriptions: [changed] })).status, 200);
  assert.deepEqual((await f.state()).subscriptions, [changed]);
});

test('Web retains a repricable checkpoint after a timezone change', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  const api = await webApi(f.env);
  assert.equal((await api('PUT', 'settings', { timezone: 'Asia/Singapore' })).status, 200);
  assert.equal((await f.state()).settings.timezone, 'Asia/Singapore');
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 85);
  assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
});

const rates = (EUR: number) => ({ USD: 1, EUR, CNY: 7, GBP: 0.8 });
const fxAt = (n: number) => ({ base: 'USD', rates: rates(n), fetchedAt: date + 'T00:00:00Z' }) as const;
async function fxWallet() {
  const f = await fixture(wallet, [{ ...sub, currency: 'EUR' }]);
  await putKv(f.env, 'fx', fxAt(1));
  assert.deepEqual(await f.push(await f.top()), []);
  assert.equal((await f.method()).balance, 110);
  return f;
}
for (const via of ['kv', 'refresh', 'backfill']) {
  test('FX fallback updates the checkpoint and wallet via ' + via, async (t) => {
    const f = await fxWallet();
    if (via === 'kv') await putKv(f.env, 'fx', fxAt(2));
    else {
      const api = await webApi(f.env);
      t.mock.method(globalThis, 'fetch', async () => Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ EUR: 2 }), usd: rates(2) }));
      const res = await api('POST', 'fx/' + via);
      assert.equal(res.status, 200, await res.clone().text());
      if (via === 'backfill') assert.ok((await res.json()).filled > 0);
    }
    assert.equal((await f.method()).balance, 115);
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, 102.5);
    assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
  });
}

test('refresh commits live FX with daily FX, repriced wallets and receipts or rolls everything back', async (t) => {
  const f = await fxWallet();
  const before = await f.state();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ EUR: 2 }) }));
  const { refreshFx } = await import('../worker/fx.ts');
  await f.env.DB.prepare("CREATE TRIGGER fail_fx BEFORE INSERT ON fx_daily BEGIN SELECT RAISE(ABORT, 'fixture_fx_error'); END").run();
  await assert.rejects(refreshFx(f.env), /fixture_fx_error/);
  assert.deepEqual(await f.state(), before);
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 85);
});

test('FX source rollback and insert-only conflicts keep the winning day and its balance', async (t) => {
  const f = await fxWallet();
  const { saveFxChanges } = await import('../worker/store.ts');
  const { rollbackPluginFx, pluginFxSource } = await import('../worker/plugins/remote.ts');
  const fill = { date: sub.start, rates: rates(2), source: pluginFxSource('fictional') };
  const original = f.env.DB.batch.bind(f.env.DB);
  let raced = false;
  t.mock.method(f.env.DB, 'batch', async (stmts: { sql: string }[]) => {
    if (!raced && stmts.some((s) => s.sql.startsWith('INSERT INTO fx_daily'))) {
      raced = true;
      assert.equal(await saveFxChanges(f.env, { fill }), 1);
    }
    return original(stmts);
  });
  assert.equal(await saveFxChanges(f.env, { fill: { ...fill, source: 'other', rates: rates(4) } }), 0);
  assert.equal(raced, true);
  assert.equal((await f.method()).balance, 115);
  assert.equal(await rollbackPluginFx(f.env, 'other'), 0);
  assert.equal(await rollbackPluginFx(f.env, 'fictional'), 1);
  assert.equal((await f.method()).balance, 110);
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 85);
  assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
});

test('direct MCP top-up continues the current chain, including the first credit on a sync ledger', async () => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  for (const first of [true, false]) {
    const f = await fixture(wallet, [sub]);
    if (first) assert.deepEqual(await f.push(await f.top()), []);
    await paymentMethodTool.run({ method: 'w', top_up: { date, amount: 20 } }, mcpCtx(f.env));
    assert.equal((await f.method()).balance, first ? 130 : 110);
    const row = await f.env.DB.prepare("SELECT checkpoint_json FROM ledger_command_receipts WHERE op_name='legacy_top_up'").first('checkpoint_json');
    assert.equal(JSON.parse(row).parent, first ? 'credit' : undefined);
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, first ? 105 : 85);
    assert.equal((await counts(f.env)).chains, first ? 2 : 1);
  }
});

for (const entry of ['MCP balance', 'MCP set.balance', 'sync balance', 'sync set.balance', 'sync calibrate_balance@1', 'Web calibrate']) {
  test('same-value balance retires every checkpoint via ' + entry, async () => {
    const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
    const f = await fixture(wallet, [sub]);
    assert.deepEqual(await f.push(await f.top()), []);
    assert.deepEqual(await f.push(await f.top('second')), []);
    const old = await f.method();
    assert.equal(old.balance, 130);
    assert.equal(old.balanceAsOf, date);
    assert.deepEqual(await counts(f.env), { total: 2, chains: 2 });
    const args = { method: 'w', ...(entry.endsWith('set.balance') ? { set: { balance: 130 } } : { balance: 130 }) };
    if (entry.startsWith('MCP')) {
      const tool = TOOLS.find((x) => x.name === 'update_payment_method')!;
      await tool.run({ ...args, dry_run: true }, mcpCtx(f.env));
      assert.equal((await counts(f.env)).chains, 2);
      await tool.run(args, mcpCtx(f.env));
    } else if (entry === 'sync calibrate_balance@1' || entry === 'Web calibrate') {
      const calibration = { at, expect: (await f.top()).expect, args: { commandId: 'manual', balance: 130, balanceAsOf: date, currency: 'USD' } };
      if (entry === 'Web calibrate') {
        const post = await webWallet(f.env);
        assert.equal((await post('calibrate', calibration)).status, 200);
      } else {
        assert.deepEqual(await f.push({ name: 'calibrate_balance@1', target, ...calibration }), []);
      }
    } else {
      assert.deepEqual(await f.push({ name: 'update_payment_method@1', target, args, expect: { balance: 130, balanceAsOf: date } }), []);
    }
    assert.deepEqual(await counts(f.env), { total: entry.includes('calibrate') ? 3 : 2, chains: 0 });
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, 130);
  });
}

async function twoCredits() {
  const f = await fixture(wallet, [sub]);
  const first = await f.top();
  assert.deepEqual(await f.push({ ...first, args: { ...first.args, topUp: { ...first.args.topUp, note: 'first' } } }), []);
  assert.deepEqual(await f.push(await f.top('second')), []);
  assert.equal((await f.method()).balance, 130);
  assert.equal((await counts(f.env)).chains, 2);
  return f;
}

for (const edit of ['reorder', 'note', 'cost', 'remove', 'append']) {
  test('replace preserves checkpoints for history-only edits: ' + edit, async () => {
    const f = await twoCredits();
    const old = await f.method();
    const [a, b] = old.topUps!;
    const topUps =
      edit === 'reorder'
        ? [b, a]
        : edit === 'remove'
          ? [b]
          : edit === 'append'
            ? [a, b, { date: sub.start, amount: 8 }]
            : [{ ...a, ...(edit === 'note' ? { note: 'updated' } : { cost: 18, costCurrency: 'USD' }) }, b];
    const doc = { ...old, topUps };
    assert.deepEqual(await f.push({ name: 'replace@1', target, expect: { hash: await contentHash(old) }, doc }), []);
    assert.deepEqual(await f.method(), doc);
    assert.equal((await counts(f.env)).chains, 2);
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, 105);
    assert.deepEqual((await f.method()).topUps, topUps);
  });
}

for (const change of [{ balance: 125 }, { balanceAsOf: '2026-03-09' }, { currency: 'EUR' }]) {
  test('replace retires checkpoints on changed ' + Object.keys(change)[0], async () => {
    const f = await twoCredits();
    const old = await f.method();
    const doc = { ...old, ...change };
    assert.deepEqual(await f.push({ name: 'replace@1', target, expect: { hash: await contentHash(old) }, doc }), []);
    assert.deepEqual(await f.method(), doc);
    assert.equal((await counts(f.env)).chains, 0);
  });
}

test('an aborted atomic calibration keeps the chain for the next historical payment', async () => {
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  const reset = { name: 'update_payment_method@1', target, args: { method: 'w', balance: 110 }, expect: { balance: 110, balanceAsOf: date } };
  const [failure] = await f.push(atomic([reset, staleDelete]));
  assert.equal(failure.failedIndex, 1);
  assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 85);
});

test('currency change with automatic credit is rejected in previews, saves and sync', async () => {
  const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
  const tool = TOOLS.find((x) => x.name === 'update_payment_method')!;
  const { withLocaleScope, applyLocale } = await import('../worker/i18n.ts');
  const f = await fixture();
  assert.deepEqual(await f.push(await f.top()), []);
  const before = await f.method();
  const args = { method: 'w', set: { currency: 'EUR' }, top_up: { date, amount: 20 } };
  await withLocaleScope(async () => {
    applyLocale('en');
    for (const dry_run of [true, false]) await assert.rejects(tool.run({ ...args, dry_run }, mcpCtx(f.env)), /set\.currency/);
    const [failure] = await f.push({ name: 'update_payment_method@1', target, args, expect: { currency: 'USD' } });
    assert.equal(failure.code, 'invalid');
    assert.match(failure.detail, /set\.currency/);
  });
  assert.deepEqual(await f.method(), before);
  assert.deepEqual(await counts(f.env), { total: 1, chains: 1 });
});

test('matching credit arithmetic never turns an explicit balance into an automatic credit', async () => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  for (const entry of ['balance', 'set', 'PUT', 'merge']) {
    const f = await fixture(wallet, [sub]);
    assert.deepEqual(await f.push(await f.top()), []);
    const top = { date, amount: 20 };
    if (entry === 'balance' || entry === 'set') {
      await paymentMethodTool.run({ method: 'w', top_up: top, ...(entry === 'balance' ? { balance: 130 } : { set: { balance: 130 } }) }, mcpCtx(f.env));
    } else {
      const api = await webApi(f.env);
      const old = await f.method();
      const edited = { ...old, balance: 130, topUps: [...old.topUps!, top] };
      const res = entry === 'PUT' ? await api('PUT', 'methods/w', edited) : await api('POST', 'import', { mode: 'merge', methods: [edited] });
      assert.equal(res.status, 200, await res.clone().text());
    }
    assert.deepEqual(await counts(f.env), { total: 1, chains: 0 }, entry);
    assert.deepEqual(await f.push(latePayment), []);
    assert.equal((await f.method()).balance, 130, entry);
    assert.equal((await f.method()).topUps?.length, 2);
  }
});

test('direct MCP refuses future automatic credits and invalid amounts without changing the checkpoint', async () => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  const before = await f.method();
  assert.equal(before.balance, 110);
  const receipts = () => f.env.DB.prepare('SELECT * FROM ledger_command_receipts').all();
  const initial = (await receipts()).results;
  const { withLocaleScope, applyLocale } = await import('../worker/i18n.ts');
  await withLocaleScope(async () => {
    applyLocale('en');
    for (const dry_run of [true, false]) {
      const credit = (amount: number, day = date, today = date) =>
        paymentMethodTool.run({ method: 'w', top_up: { amount, date: day }, dry_run }, { ...mcpCtx(f.env), today });
      await assert.rejects(credit(20, '2026-03-11'), /top_up.date/);
      await assert.rejects(credit(20, '2026-03-09', '2026-03-09'), /top_up.date/);
      for (const amount of [0, -1, NaN, Infinity]) await assert.rejects(credit(amount), /top_up.amount/);
    }
  });
  assert.deepEqual(await f.method(), before);
  assert.deepEqual((await receipts()).results, initial);
});

test('method creation replay compares the top-level balance first and rejects nonfinite amounts', async () => {
  const f = await fixture();
  const set = { name: wallet.name, kind: wallet.kind, currency: wallet.currency, balance: 100, balanceAsOf: wallet.balanceAsOf };
  const replay = (balance: unknown, nested = 100) =>
    f.push({
      name: 'update_payment_method@1',
      target,
      args: { action: 'create', id: 'w', balance, set: { ...set, balance: nested } },
    });
  assert.equal((await replay(999))[0]?.code, 'id_conflict');
  assert.deepEqual(await replay(100, 999), []);
  assert.equal((await replay('not-a-number'))[0]?.code, 'invalid');
  assert.deepEqual(await f.method(), wallet);
});

test('method create replay validates amounts before comparing frozen fields', async () => {
  const f = await fixture();
  const set = { name: wallet.name, kind: wallet.kind, currency: wallet.currency, balanceAsOf: wallet.balanceAsOf };
  for (const fields of [
    { set: { ...set, balance: '100' } },
    ...['', false, [], null].map((balance) => ({ set, balance })),
    { set: { kind: wallet.kind, currency: wallet.currency } },
  ]) {
    const [failure] = await f.push({ name: 'update_payment_method@1', target, args: { action: 'create', ...fields } });
    assert.equal(failure?.code, 'invalid', JSON.stringify(fields));
  }
  assert.deepEqual(await f.method(), wallet);
});

test('method creation and replay both reject an invalid effective name or currency', async () => {
  const f = await fixture();
  const set = { name: wallet.name, kind: wallet.kind, currency: wallet.currency };
  for (const fields of [{ set, name: '' }, { set, name: '   ' }, { set: { ...set, name: '   ' } }, { set: { ...set, currency: 'ZZZ' } }]) {
    for (const key of ['method/new', target]) {
      const [failure] = await f.push({ name: 'update_payment_method@1', target: key, args: { action: 'create', ...fields } });
      assert.equal(failure?.code, 'invalid', JSON.stringify({ key, fields }));
    }
  }
  assert.deepEqual((await f.state()).methods, [wallet]);
});

test('method create replay treats empty regions as cleared without changing stored data', async () => {
  const f = await fixture();
  const set = { name: 'Blank region', kind: 'credit', currency: 'USD', region: '' };
  const op = { name: 'update_payment_method@1', target: 'method/new', args: { action: 'create', set } };
  assert.deepEqual(await f.push(op), []);
  const before = await f.state();
  assert.equal(before.methods.find((m) => m.id === 'new')?.region, '');
  assert.deepEqual(await f.push(op), []);
  assert.deepEqual(await f.push({ ...op, args: { ...op.args, region: '' } }), []);
  assert.equal((await f.push({ ...op, args: { ...op.args, region: 'US' } }))[0]?.code, 'id_conflict');
  assert.deepEqual((await f.state()).methods, before.methods);
});

test('method create replay uses the same name and region overrides as creation', async () => {
  const f = await fixture();
  const set = { name: 'Internal', kind: 'credit', currency: 'USD', region: 'US' };
  const args = { action: 'create', name: 'Display', region: 'GB', set };
  const op = { name: 'update_payment_method@1', target: 'method/new', args };
  assert.deepEqual(await f.push(op), []);
  assert.deepEqual(await f.push(op), []);
  const current = (await f.state()).methods.find((x) => x.id === 'new')!;
  assert.equal(current.name, 'Display');
  assert.equal(current.region, 'GB');
  for (const override of [{ name: 'Changed' }, { region: 'US' }, { region: '' }])
    assert.equal((await f.push({ ...op, args: { ...args, ...override } }))[0]?.code, 'id_conflict');
});

test('subscription creation replay resolves a method name to its saved id', async () => {
  const f = await fixture();
  const args = { id: 's', name: sub.name, price: sub.price, currency: sub.currency, cycle: sub.cycle, start: sub.start, method: 'Wallet' };
  const op = { name: 'create_subscription@1', target: 'sub/s', args };
  assert.deepEqual(await f.push(op), []);
  assert.deepEqual(await f.push(op), []);
  assert.equal((await f.push({ ...op, args: { ...args, method: 'Missing' } }))[0]?.code, 'id_conflict');
  assert.deepEqual(
    (await f.state()).subscriptions.map((s) => s.methodId),
    ['w'],
  );
});

test('create intents validate the target before replay and bind omitted ids', async () => {
  const f = await fixture(wallet, [sub]);
  const createSub = { name: 'create_subscription@1', target: 'sub/x', args: { name: 'New', price: 5, currency: 'USD', cycle: sub.cycle, start: date } };
  const createCard = {
    name: 'update_payment_method@1',
    target: 'method/new',
    args: { action: 'create', set: { name: 'New', kind: 'credit', currency: 'USD' } },
  };
  const wrong = [
    { ...createSub, target: 'sub/s', args: { ...createSub.args, id: 'x' } },
    { ...createCard, target, args: { ...createCard.args, id: 'new' } },
    { ...createSub, target: 'method/x' },
    { ...createCard, target: 'sub/new' },
    { name: 'save_person@1', target: 'kv/settings', args: { action: 'create', id: 'p', set: { name: 'Person' } } },
    { name: 'save_category@1', target: 'kv/people', args: { action: 'create', set: { name: 'Custom' } } },
  ];
  for (const replay of [false, true]) {
    const before = await f.state();
    for (const op of wrong) assert.equal((await f.push(op))[0]?.code, 'invalid', op.name);
    assert.deepEqual(await f.state(), before);
    for (const op of [createSub, createCard]) assert.deepEqual(await f.push(op), [], String(replay));
    const st = await f.state();
    assert.equal(st.subscriptions.find((s) => s.id === 'x')?.name, 'New');
    assert.equal(st.methods.find((m) => m.id === 'new')?.name, 'New');
  }
});

test('intent targets agree with resolved method, subscription and key-value records', async () => {
  const f = await fixture(wallet, [sub, unrelated]);
  await upsert(f.env, 'methods', 'n', other);
  const initial = await f.state();
  for (const op of [
    { name: 'update_payment_method@1', target: 'method/n', args: { method: 'w', top_up: { date, amount: 20 } } },
    { name: 'update_payment_method@1', target: 'method/n', args: { method: 'Wall', name: 'Edited' } },
    { ...latePayment, target: 'sub/other' },
    { name: 'update_settings@1', target: 'kv/people', args: { set: { notifyHour: 6 } } },
    { name: 'save_category@1', target: 'kv/people', args: { name: 'Home', action: 'rename', new_name: 'Other' } },
    { name: 'save_person@1', target: 'kv/settings', args: { person: 'p', set: { name: 'Other' } } },
  ]) {
    assert.equal((await f.push(op))[0]?.code, 'invalid', op.name);
    assert.deepEqual(await f.state(), initial);
  }
  assert.deepEqual(await f.push({ name: 'update_payment_method@1', target, args: { method: 'Wall', top_up: { date, amount: 20 } } }), []);
  assert.equal((await f.method()).balance, 110);
});

const namedDelete = (method: string) => ({ name: 'update_payment_method@1', args: { action: 'delete', method, migrate_to: 'missing' } });
test('a missing or ambiguous delete target cannot roll back unrelated unbindings', async () => {
  for (const name of ['missing', 'Wallet']) {
    const f = await fixture(wallet, [sub]);
    if (name === 'Wallet') await upsert(f.env, 'methods', 'n', { ...other, name });
    const rejected = await batch(f, [unbind(), namedDelete(name)]);
    assert.deepEqual(
      rejected.map((r) => r.mid),
      [2],
    );
    assert.equal((await f.state()).subscriptions[0].methodId, undefined);
  }
});

test('atomic failures track renamed, executed and pending deletes at the correct savepoint', async () => {
  const renamed = [
    { name: 'patch@1', target: 'method/n', fields: { name: { from: 'Other', to: 'Extra' } } },
    { name: 'patch@1', target, fields: { name: { from: 'Wallet', to: 'Other' } } },
  ];
  for (const [children, index] of [
    [[...renamed, namedDelete('Other')], 2],
    [[staleDelete, namedDelete('missing')], 0],
    [[...renamed, { name: 'delete@1', target, clear: true }, namedDelete('missing')], 3],
    [[...renamed, namedDelete('missing'), namedDelete('Other')], 2],
  ] as const) {
    const f = await fixture(wallet, [sub, { ...sub, id: 'b', methodId: 'n' }]);
    await upsert(f.env, 'methods', 'n', other);
    const failures = await batch(f, [unbind(), unbind('b', 'n'), atomic([...children])]);
    assert.deepEqual(
      failures.map((r) => [r.mid, r.reason]),
      [
        [1, 'cascade_aborted'],
        [3, 'atomic_child_failed'],
      ],
    );
    assert.equal(failures[0].detail, target);
    assert.equal(failures[1].failedIndex, index);
    const st = await f.state();
    assert.deepEqual(
      st.subscriptions.map((s) => s.methodId),
      ['w', undefined],
    );
    assert.deepEqual(st.methods.map((m) => m.name).sort(), ['Other', 'Wallet']);
  }
});

const thirdWallet = { ...wallet, id: 'p', name: 'Third Wallet', topUps: [{ date, amount: 47 }] };
const deleteIntent = (method: string, migrate_to?: string) => ({ name: 'update_payment_method@1', args: { action: 'delete', method, migrate_to } });

for (const nested of [false, true]) {
  const label = nested ? 'atomic' : 'direct';
  test('blank method and migration references cannot delete a wallet: ' + label, async () => {
    const f = await fixture();
    await upsert(f.env, 'methods', 'p', thirdWallet);
    const before = (await f.state()).methods;
    for (const [i, op] of [deleteIntent(' '), deleteIntent('w', ' '), deleteIntent('w', '   ')].entries()) {
      const [failure] = await f.push(nested ? atomic([op], 'blank-' + i) : op);
      assert.equal(failure?.code, 'invalid');
      if (nested) assert.equal(failure.reason, 'atomic_child_failed');
      assert.deepEqual((await f.state()).methods, before);
    }
  });

  test('outer CAS retry pins migration destination: ' + label, async () => {
    const f = await fixture(wallet, [sub]);
    const n = { ...other, name: 'Reserve' };
    await upsert(f.env, 'methods', 'n', n);
    await upsert(f.env, 'methods', 'p', thirdWallet);
    const op = deleteIntent('w', 'Reserve');
    let attempts = 0;
    const [failure] = await f.push(nested ? atomic([op]) : op, {
      beforeCommit: async () => {
        if (++attempts !== 1) return;
        await upsert(f.env, 'methods', 'n', { ...n, name: thirdWallet.name });
        await upsert(f.env, 'methods', 'p', { ...thirdWallet, name: n.name });
      },
    });
    assert.equal(attempts, 2);
    assert.equal(failure?.code, 'expect_failed');
    assert.equal(failure.reason, nested ? 'atomic_child_failed' : 'target_changed');
    assert.equal(failure.detail, nested ? 'atomic[0]:[target_changed] method/n' : 'method/n');
    const st = await f.state();
    assert.equal(st.subscriptions[0].methodId, 'w');
    assert.deepEqual(Object.fromEntries(st.methods.map((m) => [m.id, m])), {
      w: wallet,
      n: { ...n, name: thirdWallet.name },
      p: { ...thirdWallet, name: n.name },
    });
  });
}

test('method references trim ids and names before substring matching', async () => {
  const f = await fixture(wallet, [sub]);
  await upsert(f.env, 'methods', 'n', other);
  await upsert(f.env, 'methods', 'p', thirdWallet);
  assert.deepEqual(await f.push({ name: 'update_payment_method@1', target, args: { method: ' w ', region: 'GB' }, expect: { region: null } }), []);
  assert.equal((await f.method()).region, 'GB');
  assert.deepEqual(await f.push({ ...deleteIntent(' Wallet ', ' n '), target }), []);
  const st = await f.state();
  assert.equal(st.subscriptions[0].methodId, 'n');
  assert.equal(await f.method(), undefined);
  assert.deepEqual(
    st.methods.find((m) => m.id === 'p'),
    thirdWallet,
  );
});

test('a padded id matching two cards cannot select a wallet by display order', async () => {
  const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
  const tool = TOOLS.find((x) => x.name === 'update_payment_method')!;
  const f = await fixture(wallet, [sub]);
  const padded = { ...thirdWallet, id: ' w ', order: 0 };
  await upsert(f.env, 'methods', padded.id, padded);
  const before = await f.state();
  const op = deleteIntent(padded.id);
  await assert.rejects(tool.run(op.args, mcpCtx(f.env)));
  const failures = await batch(f, [unbind(), op]);
  assert.deepEqual(
    failures.map((x) => [x.mid, x.code]),
    [[2, 'invalid']],
  );
  const after = await f.state();
  assert.equal(after.subscriptions[0].methodId, undefined);
  assert.deepEqual(after.methods, before.methods);
});

async function raceDelete(f: Awaited<ReturnType<typeof fixture>>, ops: SyncOp[], concurrent?: SyncOp) {
  const ledger = { ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch };
  const req = parseSyncRequest({ ...ledger, mutations: ops.map((op, i) => ({ mid: i + 1, op: { at, ...op } })) });
  const peer = { ...ledger, installId: 'peer' };
  if (concurrent) assert.equal((await runSync(f.env, parseSyncRequest({ ...peer, register: true }))).status, 200);
  let attempts = 0;
  const res = await runSync(f.env, req, {
    beforeCommit: async () => {
      if (++attempts !== 1) return;
      if (!concurrent) {
        await removeRow(f.env, 'methods', 'w');
        return;
      }
      const committed = await runSync(f.env, parseSyncRequest({ ...peer, mutations: [{ mid: 1, op: { at, ...concurrent } }] }));
      assert.equal(committed.status, 200);
      assert.deepEqual(committed.body.rejections, []);
    },
  });
  assert.equal(res.status, 200);
  assert.equal(attempts, 2);
  assert.equal(await f.method(), undefined);
  return res.body.rejections;
}

for (const same of [true, false]) {
  test('outer CAS concurrent delete_method with ' + (same ? 'the same command' : 'another command'), async () => {
    const f = await fixture();
    const expect = { methodHash: await contentHash(wallet), referencesHash: await methodReferencesHash(await f.state(), 'w') };
    const command = (commandId: string) => ({ name: 'delete_method@1', target, args: { commandId, action: { type: 'delete' } }, expect });
    const failures = await raceDelete(f, [command('first')], command(same ? 'first' : 'second'));
    if (same) assert.deepEqual(failures, []);
    else
      assert.deepEqual(
        failures.map((r) => r.code),
        ['target_deleted'],
      );
    assert.equal((await counts(f.env)).total, 1);
  });
}

test('outer CAS concurrent deletion preserves idempotency and replace expectations', async () => {
  for (const op of [
    { name: 'delete@1', target },
    { ...deleteIntent('w'), target },
    { ...deleteIntent('Wallet'), target },
  ])
    assert.deepEqual(await raceDelete(await fixture(), [op]), []);
  const [failure] = await raceDelete(await fixture(), [{ ...staleDelete, expect: { hash: await contentHash(wallet) } }]);
  assert.equal(failure.code, 'expect_failed');
  assert.equal(failure.detail, 'replace method/w');
});

test('a failed migration cancels earlier unbindings when rollback restores the source wallet', async () => {
  for (const op of [{ name: 'delete@1', target: 'method/n', into: 'w' }, deleteIntent('Other', 'Wallet')]) {
    const f = await fixture(wallet, [
      { ...sub, methodId: 'n' },
      { ...sub, id: 'b', methodId: 'n', currency: 'ZZZ' },
    ]);
    await upsert(f.env, 'methods', 'n', other);
    // Moving b onto the credited wallet fails when reconciliation needs its missing exchange rate.
    const failures = await batch(f, [await f.top(), unbind('s', 'n'), op]);
    assert.deepEqual(
      failures.map((r) => [r.mid, r.reason]),
      [
        [2, 'cascade_aborted'],
        [3, 'balance_basis_changed'],
      ],
    );
    const state = await f.state();
    assert.deepEqual(
      state.subscriptions.map((s) => s.methodId),
      ['n', 'n'],
    );
    assert.deepEqual(
      state.methods.find((m) => m.id === 'n'),
      other,
    );
    assert.equal((await f.method()).balance, 120);
  }
});

test('outer CAS concurrent deletion must not cancel the remaining unbinding', async () => {
  const del = { name: 'delete@1', target };
  const fail = { name: 'patch@1', target: 'sub/missing', fields: { name: { from: 'Old', to: 'New' } } };
  for (const nested of [false, true]) {
    const f = await fixture(wallet, [sub]);
    const failures = await raceDelete(f, [unbind(), nested ? atomic([del, fail]) : del]);
    if (nested)
      assert.deepEqual(
        failures.map((r) => [r.mid, r.reason]),
        [[2, 'atomic_child_failed']],
      );
    else assert.deepEqual(failures, []);
    assert.equal((await f.state()).subscriptions[0].methodId, undefined);
  }
});

for (const nested of [false, true]) {
  test('outer CAS retry pins a named delete ' + (nested ? 'in an atomic group' : 'directly'), async () => {
    const f = await fixture();
    const n = { ...other, name: 'Temp' };
    const p = { ...wallet, id: 'p', name: 'Third', topUps: [{ date, amount: 47 }] };
    await upsert(f.env, 'methods', n.id, n);
    await upsert(f.env, 'methods', p.id, p);
    const remove = { name: 'update_payment_method@1', args: { action: 'delete', method: 'Temp' } };
    let attempts = 0;
    const failures = await f.push(nested ? atomic([{ name: 'noop@1' }, remove]) : remove, {
      beforeCommit: async () => {
        if (++attempts !== 1) return;
        await upsert(f.env, 'methods', n.id, { ...n, name: 'Third' });
        await upsert(f.env, 'methods', p.id, { ...p, name: 'Temp' });
      },
    });
    assert.equal(attempts, 2);
    assert.equal(failures.length, 1);
    const [failure] = failures;
    assert.equal(failure.code, 'expect_failed');
    assert.equal(failure.reason, nested ? 'atomic_child_failed' : 'target_changed');
    assert.equal(failure.detail, nested ? 'atomic[1]:[target_changed] method/n' : 'method/n');
    const { methods } = await f.state();
    assert.deepEqual(
      methods.find((m) => m.id === 'p'),
      { ...p, name: 'Temp' },
    );
    assert.deepEqual(
      methods.find((m) => m.id === 'n'),
      { ...n, name: 'Third' },
    );
  });
}

test('a retry cannot redirect a named delete after another atomic rename rolls back', async () => {
  const p = { ...wallet, id: 'p', name: 'Temp', topUps: [{ date, amount: 47 }] };
  const remove = { name: 'update_payment_method@1', args: { action: 'delete', method: 'Temp' } };
  const rename = (id: string, from: string, to: string) => ({ name: 'patch@1', target: 'method/' + id, fields: { name: { from, to } } });
  for (const variant of ['direct', 'nested', 'pending', 'unresolved']) {
    const nested = variant === 'nested' || variant === 'pending';
    const f = await fixture(wallet, [sub, { ...sub, id: 'b', methodId: 'n' }, { ...sub, id: 'c', methodId: 'p' }]);
    await upsert(f.env, 'methods', 'n', other);
    await upsert(f.env, 'methods', 'p', p);
    const pinned = variant !== 'unresolved';
    const group = atomic([unbind(), rename('p', 'Temp', 'Third'), ...(pinned ? [rename('n', 'Other', 'Temp')] : [])]);
    // The pending delete is first reached only after the failed unbinding has been rolled back.
    const first = variant === 'pending' ? { name: 'patch@1', target: 'sub/s', fields: { methodId: { from: 'w', to: 'p' } } } : { name: 'noop@1' };
    const deletion = nested ? atomic([first, remove], 'del') : remove;
    const rejected = await batch(f, [unbind('b', 'n'), unbind('c', 'p'), group, deletion, staleDelete]);
    assert.deepEqual(
      rejected.map((r) => r.mid),
      pinned ? [1, 3, 4, 5] : [3, 4, 5],
      variant,
    );
    if (pinned) assert.equal(rejected[0].detail, 'method/n');
    const failure = rejected.find((r) => r.mid === 4)!;
    assert.equal(failure.code, 'expect_failed');
    assert.equal(failure.reason, nested ? 'atomic_child_failed' : 'target_changed');
    assert.equal(failure.detail, nested ? 'atomic[1]:[target_changed] method/n' : pinned ? 'method/n' : '');
    const st = await f.state();
    assert.deepEqual(Object.fromEntries(st.subscriptions.map((s) => [s.id, s.methodId])), { s: 'w', b: pinned ? 'n' : undefined, c: undefined });
    assert.deepEqual(
      st.methods.find((m) => m.id === 'p'),
      p,
    );
    assert.deepEqual(
      st.methods.find((m) => m.id === 'n'),
      other,
    );
  }
});

test('a failed rename and credit cannot hide a pending atomic delete from cascade rollback', async () => {
  for (const invalid of [{ top_up: { date: '2026-03-11', amount: 20 } }, { top_up: { date, amount: 20 }, set: { currency: 'EUR' } }]) {
    const f = await fixture({ ...wallet, id: 'm1' }, [{ ...sub, methodId: 'm1' }]);
    const edit = {
      name: 'update_payment_method@1',
      target: 'method/m1',
      args: { method: 'm1', name: 'Renamed', ...invalid },
      expect: { name: 'Wallet', currency: 'USD' },
    };
    const rejected = await batch(f, [unbind('s', 'm1'), atomic([edit, namedDelete('Wallet')])]);
    assert.deepEqual(
      rejected.map((r) => [r.mid, r.reason]),
      [
        [1, 'cascade_aborted'],
        [2, 'atomic_child_failed'],
      ],
    );
    assert.equal(rejected[0].detail, 'method/m1');
    assert.equal(rejected[1].failedIndex, 0);
    assert.equal(rejected[1].code, 'invalid');
    const st = await f.state();
    assert.equal(st.subscriptions[0].methodId, 'm1');
    assert.deepEqual(st.methods, [{ ...wallet, id: 'm1' }]);
  }
});

for (const reused of [false, true]) {
  test('cancelled atomic rename keeps the deleted id when the name ' + (reused ? 'belongs to a different card' : 'disappears'), async () => {
    const f = await fixture(wallet, [sub, { ...sub, id: 'b', methodId: 'n' }, { ...sub, id: 'c', methodId: 'p' }]);
    await upsert(f.env, 'methods', 'n', other);
    await upsert(f.env, 'methods', 'p', { ...other, id: 'p', name: reused ? 'Temp' : 'Third' });
    const rename = (id: string, from: string, to: string) => ({ name: 'patch@1', target: 'method/' + id, fields: { name: { from, to } } });
    const group = atomic([
      unbind(),
      ...(reused ? [rename('p', 'Temp', 'Third')] : []),
      { name: 'update_payment_method@1', target: 'method/n', args: { method: 'n', name: 'Temp' }, expect: { name: 'Other' } },
      { name: 'update_payment_method@1', args: { action: 'delete', method: 'Temp' } },
    ]);
    const rejected = await batch(f, [unbind('b', 'n'), unbind('c', 'p'), group, staleDelete]);
    assert.deepEqual(
      rejected.map((r) => r.mid),
      [1, 3, 4],
    );
    assert.deepEqual(
      rejected.slice(0, 2).map((r) => [r.reason, r.detail]),
      [
        ['cascade_aborted', 'method/n'],
        ['cascade_aborted', target],
      ],
    );
    const st = await f.state();
    assert.deepEqual(Object.fromEntries(st.subscriptions.map((s) => [s.id, s.methodId])), { s: 'w', b: 'n', c: undefined });
    assert.deepEqual(Object.fromEntries(st.methods.map((m) => [m.id, m.name])), { w: 'Wallet', n: 'Other', p: reused ? 'Temp' : 'Third' });
    assert.deepEqual(await counts(f.env), { total: 0, chains: 0 });
  });
}

for (const via of ['Web', 'MCP']) {
  test(via + ' refuses to delete a card with unknown fields on the card or its top-ups', async () => {
    const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
    for (const method of [
      { ...wallet, futureFlag: true },
      { ...wallet, topUps: [{ date, amount: 5, futureTag: 1 }] },
    ]) {
      for (const referenced of [false, true]) {
        const f = await fixture(method, referenced ? [sub] : []);
        await upsert(f.env, 'methods', 'n', other);
        const before = await f.state();
        if (via === 'Web') {
          const api = await webApi(f.env);
          for (const query of referenced ? ['?clear=1', '?into=n'] : ['']) {
            const res = await api('DELETE', 'methods/w' + query);
            assert.equal(res.status, 400);
            assert.equal((await res.json()).reason, 'lossy_write');
          }
        } else {
          const args = { action: 'delete', method: 'w', ...(referenced ? { migrate_to: 'n' } : {}) };
          await assert.rejects(paymentMethodTool.run(args, mcpCtx(f.env)), /lossy_write/);
        }
        assert.deepEqual(await f.state(), before);
      }
    }
  });
}

test('Web and MCP cannot collapse another protected funding source when deleting a co-payer', async () => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  const f = await legacyLedger();
  const before = await f.state();
  const api = await webApi(f.env);
  for (const query of ['clear=1', 'into=m']) {
    const res = await api('DELETE', 'methods/n?' + query);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'lossy_write');
  }
  await assert.rejects(paymentMethodTool.run({ action: 'delete', method: 'n', migrate_to: 'm' }, mcpCtx(f.env)), /lossy_write/);
  assert.deepEqual(await f.state(), before);
});

test('PUT, batch and clientless merge lift nested unknown fields and reject lost identities', async () => {
  const top = { date, amount: 1 };
  const method = { ...wallet, topUps: [top] };
  const simple = { ...sub, transfers: [{ kind: 'buy' as const, date, amount: 2, currency: 'USD' }], perks: [{ id: 'p', name: 'Benefit' }] };
  const rich = { ...simple, transfers: [{ ...simple.transfers[0], futureX: 42 }], perks: [{ ...simple.perks[0], futureY: 43 }] };
  const f = await fixture({ ...method, topUps: [{ ...top, futureId: 'keep' }] }, [rich]);
  const api = await webApi(f.env);
  for (const [verb, path, data] of [
    ['PUT', 'methods/w', { ...method, name: 'Card' }],
    ['PUT', 'subscriptions/s', { ...simple, name: 'Edited' }],
    ['POST', 'subscriptions/batch', { subscriptions: [{ ...simple, name: 'Batch' }] }],
    ['POST', 'import', { mode: 'merge', subscriptions: [simple], methods: [method] }],
  ] as const) {
    const res = await api(verb, path, data);
    assert.equal(res.status, 200, await res.clone().text());
    const st = await f.state();
    assert.equal(st.methods[0].topUps![0].futureId, 'keep');
    assert.deepEqual(st.subscriptions[0].transfers, rich.transfers);
    assert.deepEqual(st.subscriptions[0].perks, rich.perks);
  }
  for (const [verb, path, data] of [
    ['PUT', 'methods/w', wallet],
    ['PUT', 'subscriptions/s', sub],
    ['POST', 'subscriptions/batch', { subscriptions: [sub] }],
  ] as const) {
    const res = await api(verb, path, data);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'lossy_write');
  }
});

test('direct MCP and assistant previews preserve omitted perk, cycle and resale fields on save', async () => {
  const { save_subscription } = await import('../worker/ai/subscription-tools.ts');
  const perk = { id: 'p', name: 'Benefit', cycle: sub.cycle };
  const resale = { id: 'r', item: 'Sale', amount: 3, date, currency: 'USD' };
  const rich = { ...sub, perks: [{ ...perk, futurePerk: 1, cycle: { ...sub.cycle, futureCycle: 2 } }], resales: [{ ...resale, futureResale: 3 }] };
  const f = await fixture(wallet, [rich]);
  const subscription = { ...sub, notes: 'Edit', perks: [perk], resales: [resale] };
  const check = (s: Subscription) => {
    assert.deepEqual(s.perks, rich.perks);
    assert.deepEqual(s.resales, rich.resales);
    assert.equal(s.notes, 'Edit');
  };
  const overlay = new Map();
  const preview = await save_subscription.run({ subscription, dry_run: true }, { ...mcpCtx(f.env), access: { client: 'assistant', scope: 'write' }, overlay });
  check(preview.after);
  assert.ok(preview.changes.every((change) => !change.path.includes('future')));
  check(overlay.get('s'));
  assert.equal((await f.state()).subscriptions[0].notes, undefined);
  await save_subscription.run({ subscription }, mcpCtx(f.env));
  check((await f.state()).subscriptions[0]);
});

test('subscription deletion refuses unknown fields before preview, review or persistence', async () => {
  const { delete_subscription } = await import('../worker/ai/subscription-tools.ts');
  const rich = { ...sub, future: { protected: true } };
  const f = await fixture(wallet, [rich]);
  const before = await f.state();
  for (const dry_run of [true, false]) {
    await assert.rejects(
      delete_subscription.run({ subscription: 's', dry_run }, { ...mcpCtx(f.env), review: async () => assert.fail('unexpected review') }),
      /lossy_write/,
    );
  }
  const res = await (await webApi(f.env))('DELETE', 'subscriptions/s');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).reason, 'lossy_write');
  assert.deepEqual(await f.state(), before);
});

test('transfer cleaning retains distinct extension fields on identical visible rows', async () => {
  const { cleanTransfers } = await import('./transfers.ts');
  const ext = JSON.parse('{"__proto__":{"unsafe":true}}');
  const rows = [1, 2].map((future) => ({ kind: 'buy', date, amount: 5, currency: 'USD', future, ...ext }));
  const cleaned = cleanTransfers(rows);
  assert.deepEqual(cleaned, rows);
  assert.equal(Object.getPrototypeOf(cleaned![0]), Object.prototype);
});

test('validated add_readings preserves stored extensions and rejects new unknown properties', async () => {
  const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
  const add_readings = TOOLS.find((x) => x.name === 'add_readings')!;
  const meter = { id: 'm', name: 'Meter', unit: 'kWh' };
  const reading = { id: 'r', date: sub.start, values: { m: 3 }, futureReading: 1 };
  const f = await fixture(wallet, [{ ...sub, meters: [meter], readings: [reading] }]);
  const next = { id: 'next', date, values: { m: 5 } };
  await assert.rejects(add_readings.run({ subscription: 's', readings: [{ ...next, futureReading: 2 }] }, mcpCtx(f.env)), { code: 'invalid_input' });
  assert.deepEqual((await f.state()).subscriptions[0].readings, [reading]);
  await add_readings.run({ subscription: 's', readings: [{ date: sub.start, values: { m: 4 } }, next] }, mcpCtx(f.env));
  assert.deepEqual((await f.state()).subscriptions[0].readings, [{ ...reading, values: { m: 4 } }, next]);
});

test('cleaning perks, nested cycles and resales retains own extension properties safely', async () => {
  const { cleanPerks, cleanResales } = await import('./perks.ts');
  const ext = JSON.parse('{"future":2,"__proto__":{"unsafe":true}}');
  const cycle = { unit: 'month', every: 1, ...ext };
  const perk = { id: 'p', name: ' Benefit ', cycle, ...ext };
  const resale = { id: 'r', item: ' Sale ', amount: 3, date, currency: 'usd', ...ext };
  const p = cleanPerks([perk])![0];
  const r = cleanResales([resale])![0];
  assert.equal(p.name, 'Benefit');
  assert.equal(r.currency, 'USD');
  for (const value of [p, p.cycle!, r]) {
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal(Object.hasOwn(value, '__proto__'), true);
    assert.equal(value.future, 2);
  }
});

test('reading values require finite numeric meter values and guard their identity', () => {
  const reading = (values: unknown) => ({ ...sub, readings: [{ id: 'r', date, values }] });
  assert.equal(hasUnsupportedFields('sub/s', reading({ a: 0 }), ctx), false);
  for (const values of [null, [], { a: { future: 1 } }, { a: '1' }, { a: NaN }, { a: Infinity }]) {
    assert.equal(hasUnsupportedFields('sub/s', reading(values), ctx), true);
    assert.equal(liftWrite('sub/s', reading(values), reading({ a: 1 }), ctx).ok, false);
  }
});

test('explicit legacy merge cannot drop default or implicit payment references to a protected card', async () => {
  const protectedSub = { ...sub, payments: [{ date: sub.start, amount: 10 }] };
  const f = await fixture({ ...wallet, future: true }, [protectedSub]);
  const api = await webApi(f.env);
  for (const next of [
    { ...protectedSub, methodId: undefined },
    { ...protectedSub, payments: [] },
  ]) {
    const res = await api('POST', 'import', { mode: 'merge', client: {}, subscriptions: [next] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'lossy_write');
    assert.deepEqual((await f.state()).subscriptions, [protectedSub]);
  }
});

test('hosted and HTTP preflight reject the whole request before touching storage', async () => {
  const noop = { name: 'noop@1' };
  const sparseCaps: string[] = [];
  sparseCaps[1] = 'method.delete.v1';
  const sparse = [noop];
  sparse.length = 2;
  const ops = (n: number) => Array.from({ length: n }, () => noop);
  const mutations = (...seq: SyncOp[]) => seq.map((op, i) => ({ mid: i + 1, op: { at, ...op } }));
  const req = parseSyncRequest({ ...base, ledgerId: 'ledger', drEpoch: 'epoch' });
  const { prepareSync } = await import('../worker/sync.ts');
  const env = {
    get DB() {
      throw new Error('preflight accessed the ledger');
    },
  } as Env;
  for (const [patch, status, code] of [
    [{ protocol: 2 }, 426, 'server_too_old'],
    [{ mutations: mutations(...ops(301)) }, 413, 'too_many_mutations'],
    [{ mutations: mutations(unbind(), atomic(ops(300))) }, 413, 'too_many_mutations'],
    [{ mutations: mutations(unbind(), { name: 'import_ledger@1' }) }, 400, 'invalid_request'],
    [{ mutations: mutations(unbind(), { name: 'patch@2' }) }, 426, 'op_version'],
    [{ mutations: mutations(unbind(), atomic(sparse)) }, 400, 'invalid_atomic'],
    [{ mutations: [...mutations(noop), ...mutations(noop)] }, 400, 'invalid_request'],
    [{ client: { protocol: 'bad' } }, 400, 'invalid_capabilities'],
    [{ client: { protocol: sparseCaps } }, 400, 'invalid_capabilities'],
    ...[{ installId: '' }, { ledgerId: 2 }, { drEpoch: {} }, { ackedMid: -1 }, { view: [] }, { cookie: { gen: 'v', seq: -1 } }].map(
      (p) => [p, 400, 'invalid_request'] as const,
    ),
  ] as const) {
    const input = { ...req, ...patch };
    assert.throws(() => parseSyncRequest(input), { status, code });
    await assert.rejects(prepareSync(env, input), { status, code });
    assert.deepEqual(await runSync(env, input), { status, body: { code, error: code } });
  }
});

test('draft 0016 without rowid rebuilds in timestamp order and survives token revocation', async () => {
  const env = { DB: openD1(':memory:') } as Env;
  await ensureMigrated(env);
  const { item } = await createSyncToken(env, 'Draft');
  const schema = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name='ledger_command_receipts'").first('sql');
  await env.DB.batch([
    env.DB.prepare('DROP TABLE ledger_command_receipts'),
    env.DB.prepare(schema + ' WITHOUT ROWID'),
    ...Array.from({ length: 202 }, (_, i) =>
      env.DB.prepare('INSERT INTO ledger_command_receipts VALUES (?,?,?,?,?,?)').bind(
        'id-' + (300 - i),
        'top_up@1',
        'h' + i,
        'gen',
        '{"methodId":"w"}',
        new Date(1000 * i).toISOString(),
      ),
    ),
  ]);
  const rows = () => env.DB.prepare('SELECT * FROM ledger_command_receipts ORDER BY applied_at').all();
  const original = await rows();
  const cold = { DB: { ...env.DB } } as Env;
  await ensureMigrated(cold);
  assert.deepEqual((await cold.DB.prepare('SELECT * FROM ledger_command_receipts ORDER BY rowid').all()).results, original.results);
  await revokeSyncToken(cold, item.id);
  assert.deepEqual(
    (await rows()).results,
    original.results.slice(2).map((r) => ({ ...r, checkpoint_json: null })),
  );
});

test('MCP credit retries a receipt-only calibration race without duplicating the slip', async (t) => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  const { withWriteGuard } = await import('../worker/write-guard.ts');
  const f = await fixture(wallet, [sub]);
  assert.deepEqual(await f.push(await f.top()), []);
  const batch = f.env.DB.batch.bind(f.env.DB);
  let attempts = 0;
  t.mock.method(f.env.DB, 'batch', async (stmts: { sql: string }[]) => {
    if (stmts.some((s) => s.sql.startsWith('INSERT INTO ledger_command_receipts')) && ++attempts === 1) {
      await f.env.DB.prepare("UPDATE ledger_command_receipts SET checkpoint_json=NULL WHERE command_id='credit'").run();
    }
    return batch(stmts);
  });
  await withWriteGuard(f.env, () => paymentMethodTool.run({ method: 'w', top_up: { date, amount: 20 } }, mcpCtx(f.env)));
  assert.equal(attempts, 2);
  assert.equal((await f.method()).topUps?.length, 2);
  assert.deepEqual(await counts(f.env), { total: 2, chains: 1 });
  const point = await f.env.DB.prepare("SELECT checkpoint_json FROM ledger_command_receipts WHERE op_name='legacy_top_up'").first('checkpoint_json');
  assert.equal(JSON.parse(point).parent, undefined);
  assert.deepEqual(await f.push(latePayment), []);
  assert.equal((await f.method()).balance, 130);
});

const channel = { ...wallet, id: 'via', name: 'Channel', fallbackMethodId: 'w', points: { unit: 'pt', rate: 100 }, fee: { fixed: 0.25 } };
const destination = { ...wallet, id: 'dest', name: 'Destination' };
async function chainFixture() {
  const f = await fixture();
  for (const m of [channel, destination]) await upsert(f.env, 'methods', m.id, m);
  return f;
}
test('baseline clients read fiat, rename losslessly and cannot clear or migrate an invisible fallback target', async () => {
  const f = await chainFixture();
  const key = 'method/via';
  const visible = read291('PaymentMethod', channel);
  const pull = await runSync(f.env, parseSyncRequest({ ...base, ledgerId: f.ledgerId, drEpoch: f.drEpoch, client: EMPTY_CAPABILITIES }));
  assert.deepEqual(pull.body.objects.find(([id]) => id === key)[1], visible);
  assert.deepEqual(await f.push({ name: 'replace@1', target: key, expect: { hash: await contentHash(visible) }, doc: { ...visible, name: 'Edited' } }), []);
  const stored = async () => (await f.state()).methods.find((m) => m.id === 'via');
  assert.deepEqual(await stored(), { ...channel, name: 'Edited' });
  const old = await f.state();
  const expect = { methodHash: await contentHash(wallet), referencesHash: await methodReferencesHash(old, 'w') };
  for (const op of [
    { name: 'delete@1', target, clear: true },
    { name: 'delete@1', target, into: 'dest' },
    { name: 'replace@1', target, expect: { hash: expect.methodHash }, doc: null },
    { name: 'update_payment_method@1', args: { action: 'delete', method: 'w', migrate_to: 'dest' } },
    { name: 'delete_method@1', target, expect, args: { commandId: 'old', action: { type: 'clear' } } },
    { name: 'patch@1', target: key, fields: { points: { from: null, to: { rate: 1, unit: 'p' } } } },
    { name: 'update_payment_method@1', target: key, args: { method: 'via', fallback_method: null }, expect: { fallbackMethodId: null } },
    { name: 'replace@1', target: key, expect: { hash: await contentHash({ ...visible, name: 'Edited' }) }, doc: { ...visible, currency: 'EUR' } },
  ]) {
    const failure = (await f.push(op))[0];
    assert.equal(failure?.reason, 'lossy_write', JSON.stringify({ op, failure }));
    assert.deepEqual((await f.state()).methods, old.methods);
  }
});
test('modern delete entry points persist channel migrations and clear, atomic failures undo both changes', async () => {
  const { paymentMethodTool } = await import('../worker/ai/ledger-tools.ts');
  for (const via of ['web', 'mcp', 'delete', 'intent', 'kernel', 'rollback', 'clear']) {
    const f = await chainFixture();
    const before = await f.state();
    const migrate = {
      name: 'delete_method@1',
      target,
      expect: {
        methodHash: await contentHash(wallet),
        referencesHash: await methodReferencesHash(before, 'w'),
        destinationHash: await contentHash(destination),
      },
      args: { commandId: 'move', action: { type: via === 'clear' ? 'clear' : 'migrate', into: 'dest' } },
    };
    const args = { action: 'delete', method: 'w', migrate_to: 'dest' };
    if (via === 'web') {
      const api = await webApi(f.env);
      assert.equal((await api('DELETE', 'methods/w')).status, 409);
      assert.equal((await api('DELETE', 'methods/w?into=dest')).status, 200);
    } else if (via === 'mcp') await paymentMethodTool.run(args, mcpCtx(f.env));
    else if (via === 'rollback') {
      const r = await batch(
        f,
        [atomic([migrate, { name: 'patch@1', target: 'method/missing', fields: { name: { from: 'x', to: 'y' } } }])],
        SERVER_CAPABILITIES,
      );
      assert.equal(r[0].failedIndex, 1);
      assert.deepEqual((await f.state()).methods, before.methods);
      assert.equal(await f.env.DB.prepare('SELECT count(*) AS n FROM ledger_command_receipts').first('n'), 0);
      continue;
    } else {
      const op = via === 'delete' ? { name: 'delete@1', target, into: 'dest' } : via === 'intent' ? { name: 'update_payment_method@1', args } : migrate;
      assert.deepEqual(await batch(f, [op], SERVER_CAPABILITIES), [], via);
    }
    const methods = (await f.state()).methods;
    assert.equal(
      methods.some((m) => m.id === 'w'),
      false,
      via,
    );
    const changed = methods.find((m) => m.id === 'via')!;
    assert.equal(changed.fallbackMethodId, via === 'clear' ? undefined : 'dest', via);
    assert.deepEqual(changed.points, channel.points);
  }
});
test('modern patch and guarded intent edit the three fields while web validates the complete graph', async () => {
  const f = await fixture();
  await upsert(f.env, 'methods', 'dest', destination);
  const fee = { fixed: 0.5, percent: 2 };
  const points = { unit: 'pt', rate: 100 };
  assert.deepEqual(
    await batch(
      f,
      [
        { name: 'patch@1', target, fields: { points: { from: null, to: points }, fee: { from: null, to: fee } } },
        { name: 'update_payment_method@1', target, args: { method: 'w', fallback_method: 'Destination' }, expect: { fallbackMethodId: null } },
      ],
      SERVER_CAPABILITIES,
    ),
    [],
  );
  assert.deepEqual(await f.method(), { ...wallet, points, fee, fallbackMethodId: 'dest' });
  const api = await webApi(f.env);
  assert.equal((await api('PATCH', 'methods/dest', { fallbackMethodId: 'w' })).status, 400);
  assert.equal((await api('PATCH', 'methods/w', { points: null, fee: null, fallbackMethodId: null })).status, 200);
  assert.deepEqual(await f.method(), wallet);
  const newer = { ...channel, id: 'new', fallbackMethodId: 'last' };
  const last = { ...destination, id: 'last' };
  assert.equal((await api('POST', 'import', { mode: 'merge', methods: [newer, last], client: SERVER_CAPABILITIES })).status, 200);
  assert.equal((await api('PUT', 'methods/last', { ...last, fallbackMethodId: 'dest' })).status, 400);
});

test('backup recovery validates channels against the incoming batch before replacing any rows', async () => {
  const f = await fixture();
  const original = await exportAll(f.env);
  await assert.rejects(restoreAll(f.env, { ...original, methods: [channel, { ...wallet, fallbackMethodId: channel.id }] }));
  await assert.rejects(restoreAll(f.env, { ...original, methods: [channel] }));
  assert.deepEqual((await f.state()).methods, [wallet]);
  await restoreAll(f.env, { ...original, methods: [channel, wallet] });
  assert.equal((await f.state()).methods.find((m) => m.id === channel.id)?.fallbackMethodId, wallet.id);
});
