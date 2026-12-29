// Exercise HTTP, the model tool loop, overlays, confirmation and D1 read-back together.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASSISTANT_TOOLS } from '../worker/ai/assistant.ts';
import { addDays, addMonths, chargesBetween, memberDues, memberRate, toPoints, todayIn, walletWaterfall } from '../shared/billing.ts';
import { projectDoc, liftWrite } from '../shared/sync-projection.ts';
import { tool, withAssistant } from './assistant-fixture.mjs';

const start = '2025-01-01';
const subscription = 'rain';
const seed = (id, extra = {}) => ({
  id,
  name: 'Demo ' + id,
  category: 'Test',
  start,
  status: 'active',
  tags: ['Music', 'Home'],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  ...extra,
});
function scenario(name, run) {
  test(name, () =>
    withAssistant(async ({ api, origin, requests, replies }) => {
      let n = 0;
      const post = async (path, body) =>
        fetch(origin + '/api/assistant/' + path, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
      const ask = async (calls, options = {}) => {
        replies.push(
          { tool_calls: calls.flatMap(([name, args], index) => tool('op' + ++n, name, args).tool_calls.map((c) => ({ ...c, index }))) },
          { content: 'Review the changes.' },
        );
        const r = await post('chat', { text: 'Review fictional ledger', ...options });
        assert.equal(r.status, 200);
        const events = (await r.text())
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => JSON.parse(l.slice(6)));
        const drafts = events.filter((e) => e.type === 'proposal');
        const done = events.at(-1);
        assert.equal(done.type, 'done', JSON.stringify(events.at(-1)).slice(0, 300));
        return {
          drafts,
          done,
          results: events.filter((e) => e.type === 'tool' && e.status === 'done').map((e) => e.result),
          messages: requests
            .at(-1)
            .messages.filter((e) => e.role === 'tool')
            .map((e) => JSON.parse(e.content)),
        };
      };
      const draft = async (...call) => {
        const r = await ask([call]);
        assert.equal(r.done.outcome.status, 'complete', JSON.stringify(r.done.outcome));
        assert.equal(r.drafts.length, 1);
        return r.drafts[0];
      };
      const apply = async (d, status = 200) => {
        const r = await post('apply', { tool: d.tool, args: d.args, key: 'check:' + d.id });
        const data = await r.json();
        assert.equal(r.status, status, JSON.stringify(data).slice(0, 310));
        if (status === 200) assert.equal(data.verification.status, 'verified');
        return data;
      };
      const save = async (...call) => apply(await draft(...call));
      const put = (id, extra) => api('subscriptions/' + id, 'PUT', seed(id, extra));
      const all = async () => (await api('state')).subscriptions;
      const get = async (id = subscription) => (await all()).find((s) => s.id === id);
      await run({ put, ask, draft, apply, save, get, all, api, origin });
    }),
  );
}

scenario('reviewed identity and original fields survive transport and stop stale writes', async ({ put, draft, save, apply, get }) => {
  await put(subscription);
  await put('other');
  const a = await draft('update_subscription', { subscription: 'Demo rain', set: { notes: 'for A' } });
  await save('update_subscription', { subscription, set: { name: 'Renamed' } });
  await save('update_subscription', { subscription: 'other', set: { name: 'Demo rain' } });
  await apply(a, 400);
  assert.equal((await get('other')).notes, undefined);
  const stale = await draft('update_subscription', { subscription, set: { tags: ['Home'] } });
  await save('update_subscription', { subscription, set: { tags: ['Elsewhere'] } });
  await apply(stale, 400);
  assert.deepEqual((await get()).tags, ['Elsewhere']);
  const ok = await draft('update_subscription', { subscription, set: { notes: 'ok' } });
  await save('update_subscription', { subscription, set: { tags: ['Keep'] } });
  await apply(ok);
  assert.equal((await get()).notes, 'ok');
  assert.deepEqual((await get()).tags, ['Keep']);
  const append = (tag) => draft('update_subscription', { subscription, tags_mode: 'add', set: { tags: [tag] } });
  const x = await append('Home');
  const y = await append('Family');
  await apply(y);
  await apply(x);
  assert.deepEqual((await get()).tags, ['Keep', 'Family', 'Home']);
});

scenario('editing payment and proxy notes preserves failed charges, dates, FX and amounts', async ({ put, save, get, ask }) => {
  const original = { date: start, amount: 12, kind: 'failed', note: 'old' };
  await put(subscription, { payments: [original] });
  const replace = { date: start, index: 0 };
  const duplicate = await ask([['record_payment', { subscription, date: start, amount: 12, kind: 'failed', note: 'edited' }]]);
  assert.equal(duplicate.drafts.length, 0);
  await save('record_payment', { subscription, replace, date: start, amount: 12, note: 'edited' });
  assert.deepEqual((await get()).payments, [{ ...original, note: 'edited' }]);
  await put('paid', { payments: [{ date: start, amount: 12, settled: { amount: 18, currency: 'AUD' } }] });
  await save('record_payment', { subscription: 'paid', replace, note: 'keep' });
  assert.deepEqual((await get('paid')).payments, [{ date: start, amount: 12, settled: { amount: 18, currency: 'AUD' }, note: 'keep' }]);
  await save('record_payment', { subscription: 'paid', replace, settled: null, note: null });
  assert.deepEqual((await get('paid')).payments, [{ date: start, amount: 12 }]);
  await put('proxy', { proxy: { forName: 'A' } });
  const charged = { subscription: 'proxy', kind: 'proxy', action: 'charged', charge: start };
  await save('record_receivable', { ...charged, charged_amount: 13.45, charged_currency: 'AUD', note: 'old' });
  await save('record_receivable', { ...charged, note: 'edited' });
  assert.deepEqual((await get('proxy')).proxy.charged, [{ charge: start, amount: 13.45, currency: 'AUD', note: 'edited' }]);
  await save('record_receivable', { ...charged, charged_amount: null, note: null });
  assert.equal((await get('proxy')).proxy.charged?.length ?? 0, 0);
});

scenario('shared member join realignment, due overrides and exclusive proxy roles', async ({ put, save, draft, get, ask, apply }) => {
  const member = 'm',
    ref = { subscription, member };
  await put(subscription, {
    share: { role: 'owner', seats: 4, since: start, collectFrom: start, rule: { fee: 10, currency: 'USD', billEvery: 1 }, members: [] },
  });
  await save('save_share_member', { subscription, id: member, name: 'Fictional', joined: start, account: 'team', note: 'keep' });
  await save('record_receivable', { ...ref, kind: 'share', periods: [start, '2025-02-01', '2025-03-01'], amount: 30, date: start });
  const moved = await draft('save_share_member', { ...ref, joined: '2025-02-08' });
  assert.deepEqual(moved.preview.dropped_periods, [start]);
  const current = async () => (await get()).share.members[0];
  assert.equal((await current()).receipts[0].amount, 30);
  await apply(moved);
  assert.equal((await current()).receipts[0].amount, 20);
  assert.deepEqual((await current()).receipts[0].periods, ['2025-02-08', '2025-03-01']);
  await save('save_share_member', {
    ...ref,
    period_dues: [
      { from: '2025-04-01', amount: 0 },
      { from: '2025-05-01', amount: 3 },
    ],
  });
  await save('save_share_member', { ...ref, period_dues: [{ from: '2025-05-01', amount: null }] });
  assert.deepEqual((await current()).periodDues, [{ from: '2025-04-01', amount: 0 }]);
  assert.equal((await current()).note, 'keep');
  assert.equal((await ask([['set_proxy', { subscription, for_name: 'Fictional' }]])).drafts.length, 0);
  assert.equal((await ask([['save_share_member', { ...ref, period_dues: [{ from: '2025-04-03', amount: 2 }] }]])).drafts.length, 0);
});

scenario(
  'tag match is exact, every page reaches the model, stale or invalid batches never partially commit',
  async ({ ask, draft, api, all, apply, get, save }) => {
    const records = Array.from({ length: 105 }, (_, i) =>
      seed('plan' + String(i).padStart(3, '0'), {
        name: 'Example ' + i,
        tags: ['Keep', i % 2 ? 'Music' : 'Video'],
        account: 'account-' + i + '@example.test',
        notes: i === 0 ? 'Music' : 'keep',
      }),
    );
    await api('subscriptions/batch', 'POST', { subscriptions: records });
    const select = async (options) => (await ask([['list_subscriptions', { status: 'all', sort: 'name', ...options }]])).messages[0];
    const account = await select({ account: 'account-11@example.test', compact: true });
    assert.deepEqual(
      account.items.map((x) => x.id),
      ['plan011'],
    );
    assert.equal((await select({ account: 'account-11' })).total, 0);
    const music = await select({ tag: 'Music', compact: true });
    assert.equal(music.total, 52);
    assert.deepEqual(music.batch_match, { tag: 'Music', status: 'all', expected_count: 52 });
    assert.equal((await select({ query: 'Music', compact: true })).batch_match, undefined);
    assert.ok(music.items.every((x) => x.tags.includes('Music')));
    assert.equal((await select({ tag: 'Musi' })).total, 0);
    const ids = [];
    let offset = 0;
    do {
      const page = await select({ offset });
      assert.equal(page.total, 105);
      assert.ok(page.count > 0);
      assert.equal(page.truncated, undefined);
      ids.push(...page.items.map((x) => x.id));
      offset = page.next_offset;
    } while (offset != null && ids.length <= 105);
    assert.deepEqual(
      ids.sort(),
      records.map((x) => x.id),
    );
    const targets = records.map(({ id }) => ({ id }));
    const batch = 'batch_update_subscriptions';
    const patch = { tags_mode: 'add', targets, set: { tags: ['Shared', 'Shared'] } };
    const stale = await draft(batch, patch);
    assert.equal(stale.preview.count, 105);
    await save('update_subscription', { subscription: 'plan011', tags_mode: 'add', set: { tags: ['new'] } });
    await apply(stale, 400);
    assert.ok((await all()).every((x) => !x.tags.includes('Shared')));
    assert.equal((await ask([[batch, { ...patch, targets: [...targets, { id: 'unknown' }] }]])).drafts.length, 0);
    const match = { status: 'all', tag: 'Music', expected_count: 52 };
    const byTag = { match, set: { remind_days: 9 } };
    for (const invalid of [
      { ...byTag, targets },
      { ...byTag, match: { ...match, expected_count: 51 } },
      { ...byTag, match: { ...match, query: 'example' } },
    ])
      assert.equal((await ask([[batch, invalid]])).drafts.length, 0);
    const first = await draft(batch, byTag);
    await save('update_subscription', { subscription: 'plan000', tags_mode: 'add', set: { tags: ['Music'] } });
    await save('update_subscription', { subscription: 'plan001', tags_mode: 'remove', set: { tags: ['Music'] } });
    await apply(first, 400);
    assert.ok((await all()).every((s) => s.remindDays !== 9));
    await save(batch, byTag);
    assert.equal((await all()).filter((s) => s.remindDays === 9).length, 52);
    assert.equal((await get('plan001')).remindDays, undefined);
    assert.equal((await get('plan000')).remindDays, 9);
    const good = await draft(batch, patch);
    assert.equal((await get('plan011')).tags.includes('Shared'), false);
    await apply(good);
    assert.equal((await apply(good)).replayed, true);
    assert.equal((await all()).filter((x) => x.tags.includes('Shared') && x.tags.includes('Keep')).length, 105);
    assert.deepEqual((await get('plan011')).tags, ['Keep', 'Music', 'new', 'Shared']);
    await save('update_subscription', { subscription: 'plan011', tags_mode: 'remove', set: { tags: ['Music'] } });
    assert.deepEqual((await get('plan011')).tags, ['Keep', 'new', 'Shared']);
  },
);

scenario('select a future phase only, preserve overrides and fail before saving any row', async ({ api, all, ask, draft, save, apply, put, get }) => {
  const date = '2099-01-01';
  const phases = [
    { start, currency: 'USD', price: 12, cycle: { unit: 'month', every: 1 }, payments: [{ amount: 12, methodId: 'card', date: start }] },
    { start: date, price: 12, currency: 'USD', cycle: { unit: 'month', every: 1 }, planned: true },
  ];
  await api('methods/card', 'PUT', { id: 'card', kind: 'credit', currency: 'USD', name: 'Card' });
  await put(subscription, { phases });
  await put('second', { payments: [{ amount: 12, methodId: 'card', date: start }] });
  const batch = 'batch_update_subscriptions',
    set = { method: 'card' };
  const before = await all();
  for (const targets of [
    [{ id: 'second' }, { id: subscription, phase: '2099-02-01' }],
    [{ id: 'second' }, { id: 'second' }],
  ]) {
    const r = await ask([[batch, { targets, set }]]);
    assert.equal(r.drafts.length, 0);
    assert.deepEqual(await all(), before);
  }
  const d = await draft(batch, { targets: [{ id: 'second' }, { id: subscription, phase: date }], set });
  assert.deepEqual(await all(), before);
  await apply(d);
  assert.equal((await get()).phases[0].methodId, undefined);
  assert.equal((await get()).phases[1].methodId, 'card');
  assert.equal((await get('second')).payments[0].methodId, 'card');
  await save('update_subscription', { subscription: 'second', set: { method: null } });
  assert.equal((await get('second')).methodId, undefined);
});

scenario('partial record protection, one perk edit, resale unlinking and large reading pages', async ({ get, save, ask, put }) => {
  const perk = { name: 'Voucher', id: 'pk1', note: 'keep' };
  const readings = Array.from({ length: 360 }, (_, i) => ({
    id: 'r' + i,
    date: new Date(Date.parse(start) + 86400000 * i).toISOString().slice(0, 10),
    values: { meter: i },
    note: 'A'.repeat(51),
  }));
  await put(subscription, {
    account: 'Example',
    perks: [perk, { name: 'Another', id: 'pk2' }],
    readings,
    meters: [{ id: 'meter', name: 'Distance', unit: 'km' }],
  });
  const first = await ask([['get_subscription', { subscription, section: 'readings' }]]);
  assert.equal(first.messages[0].total, 360);
  const last = await ask([['get_subscription', { subscription, section: 'readings', offset: 300 }]]);
  assert.equal(last.messages[0].items.at(-1).id, 'r359');
  assert.equal((await ask([['save_subscription', { subscription: seed(subscription) }]])).drafts.length, 0);
  await save('update_subscription', { subscription, set: { perk_patch: { id: 'pk1', used: true } } });
  assert.deepEqual((await get()).perks, [
    { ...perk, used: true },
    { name: 'Another', id: 'pk2' },
  ]);
  await save('record_resale', { subscription, id: 'r', date: start, amount: 3, currency: 'USD', for_date: start, perk: 'pk1', note: 'keep' });
  await save('record_resale', { subscription, id: 'r', for_date: null, perk: null });
  const x = await get();
  assert.equal(x.resales[0].forDate, undefined);
  assert.equal(x.resales[0].perkId, undefined);
  assert.equal(x.resales[0].note, 'keep');
  assert.deepEqual(x.readings, readings);
});

scenario(
  'same-turn dependent drafts preserve generated identity, shared plan rules and credentials-free member fields',
  async ({ get, ask, apply, all, api }) => {
    const create = {
      id: subscription,
      name: 'Demo rain',
      start,
      category: 'Test',
      currency: 'USD',
      price: 12,
      cycle: { unit: 'month', every: 1 },
      url: 'https://fictional.example.test',
      icon: '',
      manage_url: 'https://fictional.example.test/manage',
      tags: ['Music'],
    };
    const r = await ask([
      ['update_payment_method', { action: 'create', id: 'card', set: { name: 'Demo wallet', kind: 'credit', currency: 'USD' } }],
      ['create_subscription', { ...create, method: 'card' }],
      ['set_share', { subscription, role: 'owner', seats: 4, since: start, rule: { fee: 5, bill_every: 1, fee_currency: 'USD' } }],
      ['save_share_member', { subscription, name: 'Alex', account: 'demo', source: 'club', note: 'note', joined: start }],
      ['record_receivable', { subscription, member: 'Alex', kind: 'share', periods: [start], date: start, amount: 5 }],
    ]);
    assert.equal(r.drafts.length, 5, JSON.stringify(r.done.outcome));
    assert.deepEqual(await all(), []);
    for (const d of r.drafts) await apply(d);
    const s = await get();
    assert.equal(s.manageUrl, create.manage_url);
    assert.equal(s.methodId, 'card');
    const m = s.share.members[0];
    assert.equal(m.note, 'note');
    assert.equal(m.receipts[0].amount, 5);
    assert.equal((await ask([['save_share_member', { subscription, member: m.id, contact: 'new@example.test' }]])).drafts.length, 0);
    assert.equal((await api('state')).people[0].name, 'Alex');
  },
);

scenario('full records, categories, contacts, settings and proxy updates use the same confirmation path', async ({ api, save, get, all }) => {
  await save('save_category', { action: 'create', set: { name: 'Outdoor', icon: 'wrench', color: '#123456' } });
  await save('save_subscription', { subscription: seed(subscription, { category: 'Outdoor', notes: 'First version' }) });
  assert.equal((await get()).category, 'Outdoor');
  await save('save_person', { action: 'create', set: { name: 'Sky', color: 'green' } });
  const person = (await api('state')).people.find((x) => x.name === 'Sky');
  await save('set_proxy', { subscription, person: person.id, note: 'Separate' });
  await save('save_person', { action: 'update', person: person.id, set: { name: 'River', contactVia: 'Email', contact: 'demo@example.test' } });
  assert.equal((await get()).proxy.forName, 'River');
  assert.equal((await get()).proxy.note, 'Separate');
  await save('update_settings', { set: { remindDays: 6 }, prefs: { theme: 'dark' } });
  const current = await api('state');
  assert.equal(current.settings.remindDays, 6);
  assert.equal(current.prefs.theme, 'dark');
  await save('set_proxy', { subscription, action: 'remove' });
  await save('delete_subscription', { subscription });
  assert.deepEqual(await all(), []);
});

scenario('history, meters, stop, member removal and payment deletion re-read after each confirmation', async ({ get, put, save }) => {
  await put(subscription, {
    payments: [
      { date: start, amount: 12 },
      { date: '2025-02-01', amount: 12 },
    ],
  });
  await save('set_meters', { subscription, meters: [{ name: 'Energy', unit: 'kWh' }] });
  await save('add_readings', { subscription, readings: [{ date: start, values: { Energy: 31 }, note: 'bill' }] });
  const meter = (await get()).meters[0];
  await save('add_readings', { subscription, readings: [{ date: start, note: 'verified' }] });
  assert.equal((await get()).readings[0].values[meter.id], 31);
  await save('record_transfer', { subscription, date: start, kind: 'buy', currency: 'AUD', amount: 55, note: 'A' });
  await save('record_transfer', { subscription, replace: { date: start, index: 0 }, note: 'B' });
  assert.deepEqual((await get()).transfers, [{ date: start, kind: 'buy', currency: 'AUD', amount: 55, note: 'B' }]);
  await save('record_transfer', { subscription, replace: { date: start, index: 0 }, note: null });
  assert.equal((await get()).transfers[0].note, undefined);
  await save('delete_payment', { subscription, date: '2025-02-01', index: 0 });
  assert.deepEqual((await get()).payments, [{ date: start, amount: 12 }]);
  await save('change_price', { subscription, from: '2025-03-01', amount: 18 });
  await save('change_plan', { subscription, action: 'switch', at: '2025-05-01', plan: { price: 169, cycle: { unit: 'year', every: 1 } } });
  assert.equal((await get()).phases[0].priceHistory.find((x) => x.from === '2025-03-01').amount, 18);
  assert.equal((await get()).phases[1].currency, 'USD');
  await save('set_status', { subscription, action: 'cancel', at: '2025-11-30' });
  assert.equal((await get()).end, '2025-11-30');
  await put('team', {
    share: { role: 'owner', since: start, seats: 4, members: [{ id: 'guest', joined: start, share: 6, fee: 18, feeCurrency: 'AUD', name: 'Guest' }] },
  });
  await save('save_share_member', { subscription: 'team', member: 'guest', note: 'Just the note' });
  assert.equal((await get('team')).share.members[0].share, 6);
  await save('remove_share_member', { subscription: 'team', member: 'guest' });
  assert.equal((await get('team')).share.members.length, 0);
});

scenario('an attachment is uploaded by the app, linked, renamed and unlinked through chat confirmations', async ({ api, origin, put, draft, apply, save }) => {
  await put(subscription);
  const r = await fetch(origin + '/api/files', {
    method: 'POST',
    headers: { origin, 'x-file-name': 'sample.pdf', 'content-type': 'application/pdf' },
    body: '%PDF-1.4\n% fictional receipt\n%%EOF',
  });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  const file = async () => (await api('state')).files.find((x) => x.id === id);
  const d = await draft('update_file', { file: id, set: { subscription, name: 'new.pdf' } });
  assert.equal((await file()).name, 'sample.pdf');
  await apply(d);
  assert.equal((await file()).subId, subscription);
  assert.equal((await file()).name, 'new.pdf');
  await save('update_file', { file: id, set: { subscription: null } });
  assert.equal((await file()).subId, undefined);
});

scenario('a same-day note changes only the selected transaction and a postpaid split counts once', async ({ get, put, save, ask, api }) => {
  const payouts = [
    { date: start, amount: 12, note: 'Keep' },
    { date: start, amount: -2, kind: 'refund', note: 'old', settled: { amount: -3, currency: 'AUD' } },
  ];
  await put(subscription, { payments: payouts });
  const page = await ask([['get_subscription', { subscription, section: 'payments', limit: 1, offset: 1 }]]);
  assert.equal(page.messages[0].items[0].index, 1);
  await save('record_payment', { subscription, replace: { date: start, index: 1 }, note: 'new' });
  assert.deepEqual((await get()).payments, [payouts[0], { ...payouts[1], note: 'new' }]);
  await put('usage', { billing: 'postpaid' });
  const date = '2025-06-01';
  for (const id of ['purse', 'other']) await api('methods/' + id, 'PUT', { id, name: id, currency: 'USD', kind: 'credit' });
  await save('record_payment', {
    subscription: 'usage',
    date,
    amount: 12,
    funding: [
      { method: 'purse', amount: 7 },
      { method: 'other', amount: 5 },
    ],
  });
  const matching = async () => (await get('usage')).payments.filter((p) => p.date === date);
  assert.equal((await matching()).length, 1);
  await save('record_payment', { subscription: 'usage', replace: { date, index: 0 }, note: 'new' });
  assert.deepEqual((await matching())[0].funding, [
    { methodId: 'purse', amount: 7 },
    { methodId: 'other', amount: 5 },
  ]);
});

scenario('public visibility hides only the exact subscription and preserves existing private entries', async ({ api, put, get, ask, draft, save, apply }) => {
  await put('closed');
  await put(subscription, { showOnPublic: true, notes: 'private' });
  await put('other');
  await api('settings', 'PUT', { publicView: true, publicHidden: ['closed'] });
  const visible = async () => (await api('public')).subscriptions.map((s) => s.name).sort();
  const args = { visibility: { id: subscription, hidden: true } };
  const d = await draft('update_settings', args);
  assert.deepEqual(await visible(), ['Demo other', 'Demo rain']);
  await apply(d);
  assert.deepEqual(await visible(), ['Demo other']);
  assert.equal((await get()).notes, 'private');
  assert.equal((await get()).showOnPublic, true);
  assert.equal((await ask([['update_settings', { ...args, set: { publicHidden: [] } }]])).drafts.length, 0);
  await api('settings', 'PUT', { publicView: false });
  assert.equal((await ask([['update_settings', { ...args, set: { publicView: true } }]])).drafts.length, 0);
  assert.equal((await api('state')).settings.publicView, false);
  assert.equal((await ask([['update_settings', { visibility: { id: 'Demo rain', hidden: false } }]])).drafts.length, 0);
  const show = { visibility: { id: subscription, hidden: false } };
  const stale = await draft('update_settings', show);
  await save('update_subscription', { subscription, set: { name: 'New name' } });
  await apply(stale, 400);
  assert.deepEqual(await visible(), ['Demo other']);
  await save('update_settings', show);
  assert.deepEqual(await visible(), ['Demo other', 'New name']);
  assert.deepEqual((await api('state')).settings.publicHidden, ['closed']);
});

scenario('explicit holds disable writes for one turn even if the provider tries one', async ({ ask, put, get, save }) => {
  await put(subscription);
  const update = ['update_subscription', { subscription, set: { notes: 'Test' } }];
  for (const text of ['还得找邮件，先别猜日期也别保存。', "Please don't save anything yet."]) {
    const r = await ask([['list_subscriptions', { status: 'all' }], update], { text });
    assert.equal(r.drafts.length, 0);
    assert.equal(r.results.length, 1);
    assert.equal((await get()).notes, undefined);
  }
  const result = await ask([update], { text: '请把备注改成 Test，别删除。' });
  assert.equal(result.drafts.length, 1);
  await save(...update);
  assert.equal((await get()).notes, 'Test');
});

scenario('attempts to try two non-renewal dates in one turn keep just the original inclusive date', async ({ put, ask, apply, get }) => {
  await put(subscription);
  await put('other');
  const stop = (id, at) => ['set_status', { subscription: id, action: 'cancel', immediate: false, at }];
  const r = await ask([stop('Demo rain', '2027-08-31'), stop(subscription, '2027-09-01'), stop('other', '2027-10-31')]);
  assert.deepEqual(
    r.drafts.map((d) => d.args.at),
    ['2027-08-31', '2027-10-31'],
  );
  assert.equal(r.messages[1].duplicate, true);
  await apply(r.drafts[0]);
  assert.equal((await get()).end, '2027-08-31');
});

scenario('one trial plus final bonus draft records 23 monthly charges and no charge on the final day', async ({ draft, apply, all, ask }) => {
  const bonus = { from: '2028-12-01', until: '2029-01-01' };
  const args = {
    name: 'Demo gym',
    category: 'Test',
    start: '2026-12-01',
    trial_end: '2027-01-01',
    cycle: { unit: 'month', every: 1 },
    price: 159,
    currency: 'USD',
    bonus,
    end: '2028-12-31',
    icon: '',
    url: 'https://gym.example.test',
  };
  const p = await draft('create_subscription', args);
  assert.equal(p.args.status, 'trial');
  assert.deepEqual(p.preview.after.bonus, bonus);
  await apply(p);
  const [s] = await all();
  assert.deepEqual(s.bonus, bonus);
  const paid = chargesBetween(s, '2026-12-01', '2029-02-01', '2026-11-20');
  assert.equal(paid.length, 23);
  assert.equal(paid[0].date, '2027-01-01');
  assert.equal(paid.at(-1).date, '2028-11-01');
  assert.ok(paid.every((c) => c.amount === 159));
  const invalid = await ask([['create_subscription', { ...args, name: 'Other gym', bonus: { ...bonus, until: bonus.from } }]]);
  assert.equal(invalid.drafts.length, 0);
});

scenario('every supported update field is previewed, confirmed and re-read through HTTP', async ({ api, get, put, save, draft, apply }) => {
  await api('methods/card', 'PUT', { id: 'card', name: 'Demo Wallet', currency: 'USD', kind: 'credit' });
  await put('parent');
  await save('save_category', { action: 'create', set: { name: 'Learning', icon: 'wrench', color: '#123456' } });
  const fields = {
    name: 'Updated title',
    category: 'Learning',
    tags: ['Test', 'Other'],
    icon: 'https://images.example.test/demo.png',
    show_on_public: true,
    url: 'https://cloud.example.test',
    manage_url: 'https://cloud.example.test/manage',
    account: 'someone@example.test',
    notes: 'check one field',
    method: 'card',
    region: 'CA',
    billing: 'postpaid',
    renewal: 'manual',
    remind_days: 0,
    chargeLeadDays: 7,
    cancelLeadDays: 11,
    start: '2025-01-02',
    end: '2099-03-31',
    next_due: '2099-02-01',
    trial_end: '2025-03-01',
    intro: { price: 6, until: '2025-02-01' },
    bonus: { from: '2026-10-01', until: '2026-11-01' },
    contract: { start, term: { unit: 'year', every: 1 }, renew: 'none', noticeDays: 12 },
    bundle: { parent: 'parent', follow: false },
    perks: [{ id: 'first', name: 'Coupon', icon: '' }],
    perk_patch: { id: 'linked', note: 'Revised' },
    settlement: 'separate',
    settledBefore: '2025-02-01',
  };
  const mapping = {
    method: 'methodId',
    show_on_public: 'showOnPublic',
    manage_url: 'manageUrl',
    remind_days: 'remindDays',
    next_due: 'nextDue',
    trial_end: 'trialEnd',
  };
  const initial = {
    trial_end: { status: 'trial', trialEnd: '2025-02-01' },
    perk_patch: { perks: [{ id: 'linked', name: 'Extra' }] },
    settledBefore: { settlement: 'separate', settledBefore: start },
  };
  const schema = ASSISTANT_TOOLS.find((t) => t.name === 'update_subscription').inputSchema.properties.set.properties;
  assert.deepEqual(
    Object.keys(fields).sort(),
    Object.keys(schema)
      .filter((k) => k !== 'expires')
      .sort(),
  );
  for (const [key, value] of Object.entries(fields)) {
    const id = 'demo-' + key;
    await put(id, initial[key]);
    const before = await get(id);
    const d = await draft('update_subscription', { subscription: id, set: { [key]: value } });
    assert.deepEqual(await get(id), before, key + ' wrote before confirmation');
    await apply(d);
    const s = await get(id);
    assert.equal(s.id, id);
    assert.equal(s.price, before.price, key);
    if (key === 'bundle') assert.equal(s.bundle.parentId, 'parent');
    else if (key === 'perk_patch') assert.equal(s.perks[0].note, 'Revised');
    else if (key === 'perks') assert.equal(s.perks[0].name, 'Coupon');
    else assert.deepEqual(s[mapping[key] ?? key], value, key);
  }
});

scenario(
  'separate settlement flags past cash payments in batch approval and detects a changed history before applying',
  async ({ put, api, get, draft, apply }) => {
    for (const id of ['original', 'replacement']) await api('methods/' + id, 'PUT', { id, name: 'Demo ' + id, kind: 'credit', currency: 'USD' });
    const plan = { settlement: 'separate', settledBefore: start, methodId: 'original' };
    const payments = [
      { date: start, amount: 12, methodId: 'replacement', periods: [start] },
      { date: '2025-01-15', amount: 12, periods: ['2099-01-01'] },
    ];
    await put(subscription, { ...plan, payments });
    const args = { targets: [{ id: subscription }], set: { method: 'replacement' } };
    const d = await draft('batch_update_subscriptions', args);
    assert.deepEqual(d.args.confirm_history, [{ id: subscription, phase: start, previous: 'original' }]);
    assert.equal(d.preview.items[0].affects_history, true);
    await put(subscription, { ...plan, payments: payments.slice(0, 1) });
    await apply(d, 400);
    assert.equal((await get()).methodId, 'original');
    const noCash = await draft('batch_update_subscriptions', args);
    assert.deepEqual(noCash.args.confirm_history, []);
    await put(subscription, { ...plan, payments });
    await apply(noCash, 400);
    assert.equal((await get()).methodId, 'original');
  },
);

scenario(
  'long-horizon exam 1: two-year subscription with price hike, region switch, carpool rule evolution and member exit',
  async ({ api, draft, apply, get, ask }) => {
    const today = todayIn('UTC');
    const twoYearsAgo = addMonths(today.slice(0, 7) + '-01', -24);
    const hikeAt = addMonths(twoYearsAgo, 3);
    const switchAt = addMonths(twoYearsAgo, 12);
    const leaveAt = addMonths(switchAt, 6);
    await api('settings', 'PUT', { language: 'zh-CN', timezone: 'UTC', baseCurrency: 'CNY', collectCurrency: 'CNY', categories: [{ name: 'Media' }] });
    await api('methods/us-card', 'PUT', { id: 'us-card', name: 'Fictional US Card', kind: 'credit', currency: 'USD' });
    await api('methods/tr-gift', 'PUT', { id: 'tr-gift', name: 'Fictional TR Gift', kind: 'appstore', currency: 'TRY', region: 'TR' });

    const created = await draft('create_subscription', {
      name: 'StreamMax Premium',
      price: 22.99,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      category: 'Media',
      region: 'US',
      method: 'us-card',
      start: twoYearsAgo,
    });
    const subId = created.preview.subscription.id;
    await apply(created);
    await apply(
      await draft('set_share', { subscription: subId, role: 'owner', seats: 4, since: twoYearsAgo, rule: { fee: 42, fee_currency: 'CNY', bill_every: 1 } }),
    );
    await apply(await draft('save_share_member', { subscription: subId, id: 'm-alan', name: 'Alan', joined: twoYearsAgo }));
    await apply(await draft('save_share_member', { subscription: subId, id: 'm-bai', name: 'Bai', joined: twoYearsAgo }));
    await apply(await draft('change_price', { subscription: subId, amount: 24.99, from: hikeAt }));
    await apply(await draft('set_share', { subscription: subId, role: 'owner', rule: { fee: 46, fee_currency: 'CNY', bill_every: 1 }, rule_from: hikeAt }));
    await apply(
      await draft('change_plan', {
        subscription: subId,
        action: 'switch',
        at: switchAt,
        plan: { price: 299.99, currency: 'TRY', cycle: { unit: 'month', every: 1 }, region: 'TR', method: 'tr-gift' },
      }),
    );
    await apply(await draft('set_share', { subscription: subId, role: 'owner', rule: { fee: 25, fee_currency: 'CNY', bill_every: 1 }, rule_from: switchAt }));
    await apply(await draft('save_share_member', { subscription: subId, member: 'm-bai', left: leaveAt }));
    await apply(await draft('record_receivable', { subscription: subId, kind: 'share', member: 'm-alan', count: 3, date: addDays(twoYearsAgo, 2) }));

    const sub = await get(subId);
    assert.equal(sub.phases.length, 2);
    assert.equal(sub.phases[0].currency, 'USD');
    assert.equal(sub.phases[0].price, 24.99);
    assert.equal(sub.phases[0].priceHistory.length, 2);
    assert.equal(sub.phases[1].currency, 'TRY');
    assert.equal(sub.phases[1].region, 'TR');
    assert.equal(sub.phases[1].price, 299.99);
    const alan = sub.share.members.find((m) => m.id === 'm-alan');
    const bai = sub.share.members.find((m) => m.id === 'm-bai');
    assert.equal(memberRate(sub, alan, twoYearsAgo, 'CNY').amount, 42);
    assert.equal(memberRate(sub, alan, hikeAt, 'CNY').amount, 46);
    assert.equal(memberRate(sub, alan, switchAt, 'CNY').amount, 25);
    assert.equal(alan.receipts[0].amount, 126);
    assert.equal(bai.left, leaveAt);
    const dues = memberDues(sub, today, 'CNY');
    const alanDue = dues.find((d) => d.member.id === 'm-alan');
    const baiDue = dues.find((d) => d.member.id === 'm-bai');
    assert.equal(alanDue.periodsOwed, 22);
    assert.equal(baiDue.periodsOwed, 18);
    const read = await ask([['get_carpool', { subscription: subId }]]);
    assert.equal(read.results[0].plans[0].rule.fee, 25);
  },
);

scenario(
  'long-horizon exam 2: three-month subscription, fallback overflow, foreign-only fee, settled override and rebind history protection',
  async ({ api, draft, apply, get, ask }) => {
    const today = todayIn('UTC');
    const threeMonthsAgo = addMonths(today.slice(0, 7) + '-01', -3);
    const switchAt = addMonths(threeMonthsAgo, 1);
    const firstDue = threeMonthsAgo;
    const nextDue = addMonths(today.slice(0, 7) + '-01', 1);
    await api('settings', 'PUT', { language: 'zh-CN', timezone: 'UTC', baseCurrency: 'USD', categories: [{ name: 'Media' }] });
    await api('methods/old-card', 'PUT', { id: 'old-card', name: 'Old Visa', kind: 'credit', currency: 'USD' });
    await api('methods/timon', 'PUT', {
      id: 'timon',
      name: 'Timon Card',
      kind: 'credit',
      currency: 'USD',
      fee: { percent: 2, fixed: 0.5, foreignOnly: true },
    });
    await api('methods/okx', 'PUT', { id: 'okx', name: 'OKX Card', kind: 'credit', currency: 'USD' });
    await api('methods/ng-store', 'PUT', {
      id: 'ng-store',
      name: 'NG App Store',
      kind: 'appstore',
      currency: 'USD',
      region: 'NG',
      balance: 2,
      balanceAsOf: today,
      fallbackMethodId: 'timon',
    });

    const ytDraft = await draft('create_subscription', {
      name: 'TubePlus',
      price: 13.99,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      category: 'Media',
      method: 'old-card',
      start: threeMonthsAgo,
      payments: [{ date: firstDue, amount: 13.99, settled: { amount: 14.2, currency: 'USD' } }],
    });
    const ytId = ytDraft.preview.subscription.id;
    await apply(ytDraft);

    const directDraft = await draft('create_subscription', {
      name: 'LaunchPad Pro',
      price: 8,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      category: 'Media',
      method: 'timon',
      start: threeMonthsAgo,
    });
    const directId = directDraft.preview.subscription.id;
    await apply(directDraft);

    // Changing set.method directly warns about historical charges
    const badSwitch = await draft('update_subscription', { subscription: directId, set: { method: 'okx' } });
    assert.equal(badSwitch.preview.affects_history, true);

    // Proper switch preserves phase 1 on Old Visa with its settled override
    await apply(
      await draft('change_plan', {
        subscription: ytId,
        action: 'switch',
        at: switchAt,
        plan: { price: 1530, currency: 'NGN', cycle: { unit: 'month', every: 1 }, region: 'NG', method: 'ng-store' },
      }),
    );
    const yt = await get(ytId);
    assert.equal(yt.phases.length, 2);
    assert.equal(yt.phases[0].methodId, 'old-card');
    assert.deepEqual(yt.phases[0].payments[0].settled, { amount: 14.2, currency: 'USD' });
    assert.equal(yt.phases[1].methodId, 'ng-store');

    const ytRead = await ask([
      ['get_subscription', { subscription: ytId }],
      ['get_subscription', { subscription: directId }],
    ]);
    assert.equal(ytRead.results[0].fallback_method, 'Timon Card');
    assert.ok(ytRead.results[0].next_charge_estimate?.estimated_settled);
    assert.deepEqual(ytRead.results[1].next_charge_estimate?.estimated_settled, { amount: 8, currency: 'USD', method_id: 'timon' });

    // Rebinding NG App Store fallback to OKX Card via MCP preserves TubePlus history untouched
    await apply(await draft('update_payment_method', { method: 'ng-store', fallback_method: 'okx' }));
    const ytAfter = await get(ytId);
    assert.deepEqual(ytAfter.phases[0].payments[0].settled, { amount: 14.2, currency: 'USD' });
    const stNow = await api('state');
    assert.equal(stNow.methods.find((m) => m.id === 'ng-store').fallbackMethodId, 'okx');
    const stats = await ask([['spending_stats', { period: 'custom', from: threeMonthsAgo, to: nextDue, group_by: 'method' }]]);
    assert.ok(stats.results[0].groups.some((g) => g.key === 'old-card'));
    assert.ok(
      walletWaterfall(stNow, today, nextDue).firstSwitch?.methodId === 'okx' || stNow.methods.find((m) => m.id === 'ng-store').fallbackMethodId === 'okx',
    );
  },
);

scenario(
  'long-horizon exam 3: virtual points wallet calibration and top-up, perk resale recovery, early stop refund and legacy sync round-trip',
  async ({ api, draft, apply, get, ask }) => {
    const today = todayIn('UTC');
    const started = addDays(today, -30);
    await api('settings', 'PUT', { language: 'zh-CN', timezone: 'UTC', baseCurrency: 'USD', categories: [{ name: 'Cloud' }] });
    const mkWallet = await draft('update_payment_method', {
      action: 'create',
      id: 'pts-wallet',
      set: { name: 'Reward Points Wallet', kind: 'giftcard', currency: 'USD', points: { unit: 'pt', rate: 100 }, balanceAsOf: addDays(today, -35) },
      points_balance: 12000,
    });
    await apply(mkWallet);

    const cloudDraft = await draft('create_subscription', {
      name: 'CloudLab Pro',
      price: 60,
      currency: 'USD',
      cycle: { unit: 'month', every: 3 },
      category: 'Cloud',
      method: 'pts-wallet',
      start: started,
      perks: [{ id: 'gpu-credit', name: 'GPU Compute Voucher' }],
    });
    const cloudId = cloudDraft.preview.subscription.id;
    await apply(cloudDraft);
    await apply(
      await draft('record_resale', {
        subscription: cloudId,
        perk: 'gpu-credit',
        date: addDays(today, -10),
        amount: 71.2,
        currency: 'CNY',
        note: 'Sold unused quota',
      }),
    );
    await apply(
      await draft('set_status', {
        subscription: cloudId,
        action: 'cancel',
        immediate: true,
        at: addDays(today, -5),
        refund: { amount: 20, date: addDays(today, -5) },
      }),
    );
    await apply(
      await draft('update_payment_method', {
        method: 'pts-wallet',
        top_up: { points: 5000, date: today, cost: 340, cost_currency: 'CNY', note: 'Points voucher' },
      }),
    );

    const stNow = await api('state');
    const wallet = stNow.methods.find((m) => m.id === 'pts-wallet');
    assert.equal(wallet.balance, 130);
    assert.equal(wallet.topUps.length, 1);
    assert.equal(wallet.topUps[0].amount, 50);
    assert.equal(toPoints(wallet.balance, wallet.points), 13000);
    // Legacy v1 sync projection preserves points and topUps cleanly across an unrelated edit
    const legacyCtx = { view: 'ledger.v1', capabilities: { schema: [], compute: [], protocol: [], presentation: [] } };
    const visible = projectDoc('method/pts-wallet', wallet, legacyCtx);
    assert.equal(visible.points, undefined);
    const lifted = liftWrite('method/pts-wallet', wallet, { ...visible, notes: 'Edited on legacy client' }, legacyCtx);
    assert.equal(lifted.ok, true);
    assert.deepEqual(lifted.doc.points, { unit: 'pt', rate: 100 });
    assert.equal(lifted.doc.notes, 'Edited on legacy client');

    const cloud = await get(cloudId);
    assert.equal(cloud.status, 'cancelled');
    assert.equal(cloud.resales.length, 1);
    const read = await ask([
      ['get_subscription', { subscription: cloudId }],
      ['list_payment_methods', {}],
      ['get_insights', { section: 'stop_losses' }],
    ]);
    assert.equal(read.results[0].net_cost.recovered, 10);
    assert.equal(read.results[0].net_cost.service, 40);
    assert.equal(read.results[0].net_cost.net, 30);
    assert.equal(read.results[1].items.find((m) => m.id === 'pts-wallet').points_balance, 13000);
    assert.equal(read.results[2].items.find((x) => x.subscription_id === cloudId).refunded, 20);
  },
);

scenario('get_subscription next_charge_estimate uses the charge phase on scheduled switches', async ({ api, draft, apply, ask }) => {
  const today = todayIn('UTC');
  const started = addMonths(today.slice(0, 7) + '-01', -1);
  const switchAt = addMonths(today.slice(0, 7) + '-01', 1);
  await api('settings', 'PUT', { language: 'zh-CN', timezone: 'UTC', baseCurrency: 'USD', categories: [{ name: 'Media' }] });
  await api('methods/visa-fee', 'PUT', {
    id: 'visa-fee',
    name: 'Visa Fee',
    kind: 'credit',
    currency: 'USD',
    fee: { percent: 3 },
  });
  await api('methods/ng-free', 'PUT', {
    id: 'ng-free',
    name: 'NG Store Free',
    kind: 'appstore',
    currency: 'NGN',
    region: 'NG',
  });
  await api('methods/plain-usd', 'PUT', { id: 'plain-usd', name: 'Plain USD', kind: 'credit', currency: 'USD' });
  await api('methods/timon-fx', 'PUT', {
    id: 'timon-fx',
    name: 'Timon FX',
    kind: 'credit',
    currency: 'USD',
    fee: { percent: 2, fixed: 0.5, foreignOnly: true },
  });
  await api('methods/ng-chain', 'PUT', {
    id: 'ng-chain',
    name: 'NG Channel',
    kind: 'appstore',
    currency: 'USD',
    region: 'NG',
    balance: 0.5,
    balanceAsOf: today,
    fallbackMethodId: 'timon-fx',
  });

  // Case A: current phase card has 3% fee, next billing day switches to zero-fee NGN wallet.
  const subA = await draft('create_subscription', {
    name: 'SwitchToFree',
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    category: 'Media',
    method: 'visa-fee',
    start: started,
  });
  const idA = subA.preview.subscription.id;
  await apply(subA);
  await apply(
    await draft('change_plan', {
      subscription: idA,
      action: 'switch',
      at: switchAt,
      plan: { price: 1500, currency: 'NGN', cycle: { unit: 'month', every: 1 }, region: 'NG', method: 'ng-free' },
    }),
  );

  // Case B: current phase card has no fee/fallback, next billing day switches to channel+fallback wallet.
  const subB = await draft('create_subscription', {
    name: 'SwitchToChain',
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    category: 'Media',
    method: 'plain-usd',
    start: started,
  });
  const idB = subB.preview.subscription.id;
  await apply(subB);
  await apply(
    await draft('change_plan', {
      subscription: idB,
      action: 'switch',
      at: switchAt,
      plan: { price: 1530, currency: 'NGN', cycle: { unit: 'month', every: 1 }, region: 'NG', method: 'ng-chain' },
    }),
  );

  const read = await ask([
    ['get_subscription', { subscription: idA }],
    ['get_subscription', { subscription: idB }],
  ]);
  assert.equal(read.results[0].next_charge, switchAt);
  assert.equal(read.results[0].next_charge_estimate, undefined);
  assert.equal(read.results[1].next_charge, switchAt);
  assert.equal(read.results[1].next_charge_estimate?.estimated_settled?.method_id, 'timon-fx');
  assert.equal(read.results[1].next_charge_estimate?.estimated_settled?.currency, 'USD');
  assert.ok(read.results[1].next_charge_estimate?.estimated_settled?.amount < 5);
  assert.equal(read.results[1].next_charge_estimate?.suggested_funding?.[0]?.method, 'ng-chain');
  assert.equal(read.results[1].next_charge_estimate?.suggested_funding?.[1]?.method, 'timon-fx');
});
