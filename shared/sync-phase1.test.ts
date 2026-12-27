import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import type { Env } from '../worker/env.ts';
import { sha256 } from '../worker/auth.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { createSyncToken } from '../worker/sync-auth.ts';
import { BatchStore, batchReadStmts } from '../worker/sync-store.ts';
import { loadState, putKv, replaceAll, upsert } from '../worker/store.ts';
import { runwayFor } from './billing.ts';
import {
  balanceAnchorHash,
  balanceBasisHash,
  computeViewId,
  contentHash,
  EMPTY_CAPABILITIES,
  SERVER_CAPABILITIES,
  methodReferencesHash,
  parseCapabilities,
  supportsFeature,
} from './sync-check.ts';
import { checkWholeLedgerCapability, inspectLedgerRequirements, liftWrite, projectDoc, projectedHash } from './sync-projection.ts';
import type { SyncOp } from '../worker/sync-ops.ts';
import type { PaymentMethod, Subscription } from './types.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: 'export default ' + readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const { hello, parseSyncRequest, runSync } = await import('../worker/sync.ts');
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
const atomic = (ops: SyncOp[]) => ({ name: 'atomic@1', at, args: { commandId: 'tx', ops } });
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
test('session-only web wallet commands share receipts with sync and reject stale writes', async () => {
  const f = await fixture();
  await f.env.DB.prepare('INSERT INTO sessions(token_hash, expires_at) VALUES (?,?)')
    .bind(await sha256('fictional'), Date.now() + 60000)
    .run();
  const post = (path: string, body: SyncOp, auth = true) =>
    worker.fetch(
      new Request('https://example.test/api/methods/w/' + path, {
        method: 'POST',
        headers: { origin: 'https://example.test', 'content-type': 'application/json', cookie: auth ? 'sid=fictional' : '' },
        body: JSON.stringify(body),
      }),
      f.env,
    );
  const op = await f.top();
  for (const path of ['top-up', 'calibrate']) assert.equal((await post(path, op, false)).status, 401);
  const res = await post('top-up', op);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).balance, 120);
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
