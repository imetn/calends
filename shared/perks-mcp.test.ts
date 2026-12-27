import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { getRev, loadState, putKv, upsert } from '../worker/store.ts';
import type { Env } from '../worker/env.ts';
import { createToken } from '../worker/ai/mcp.ts';
import { MCP_APP_URIS, readMcpAppResource } from '../worker/ai/mcp-apps.ts';
import { DEFAULT_SETTINGS, type Subscription } from './types.ts';
import { buildLinkedSubRecord } from './perks.ts';
import { confirmationArgs } from '../worker/ai/assistant.ts';
const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
// 直接调用工具（不经请求）时没有请求作用域，用全局语言
const { applyLocale } = await import('../worker/i18n.ts');
applyLocale('en');
hook.deregister();
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) {
    for (const sql of m.statements) db.exec(sql);
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  }

  const prepare = (sql: string) => {
    let args: Array<string | number | null> = [];
    const stmt = {
      bind(...values: typeof args) {
        args = values;
        return stmt;
      },
      async first() {
        return db.prepare(sql).get(...args) ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...args) };
      },
      async run() {
        const query = db.prepare(sql);
        if (query.columns().length) return { results: query.all(...args) };
        return { results: [], meta: { changes: Number(query.run(...args).changes) } };
      },
    };
    return stmt;
  };
  const env = {
    DB: {
      prepare,
      async batch(stmts: Array<ReturnType<typeof prepare>>) {
        db.exec('BEGIN');
        try {
          const results = [];
          for (const stmt of stmts) results.push(await stmt.run());
          db.exec('COMMIT');
          return results;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    },
    DEV_BYPASS_AUTH: '1',
    BASE_PATH: '/ledger',
  } as unknown as Env;
  const request = (path: string, method = 'GET', body?: unknown, auth = true) =>
    worker.fetch(
      new Request(`https://example.test/ledger/api/${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      auth ? env : { ...env, DEV_BYPASS_AUTH: undefined },
    );
  return { db, env, request };
}

const parent: Subscription = {
  id: 'parent',
  name: 'Fictional parent',
  category: 'Other',
  tags: [],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'year', every: 1 },
  start: '2023-01-01',
  status: 'active',
  perks: [{ id: 'voucher', name: 'Cinema pass' }],
};
const child = buildLinkedSubRecord(
  {
    id: 'child',
    name: 'Film club',
    category: 'Other',
    price: 0,
    currency: 'USD',
    cycle: parent.cycle,
    start: '2023-01-01',
    end: '2023-12-31',
    after: { price: 5 },
    follow: false,
  },
  parent,
  parent,
  '2023-01-01',
);
async function setup(t) {
  const f = fixture();
  t.after(() => f.db.close());
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, baseCurrency: 'USD', timezone: 'UTC' });
  await upsert(f.env, 'subscriptions', parent.id, { ...parent });
  const write = (await createToken(f.env, 'writer', 'write')).token;
  const read = (await createToken(f.env, 'reader', 'read')).token;
  async function call(name: string, args: object, token = write) {
    const response = await worker.fetch(
      new Request('https://example.test/ledger/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      f.env,
    );
    return (await response.json()).result;
  }
  async function run(name: string, args: object) {
    const r = await call(name, args);
    assert.ok(!r.isError, JSON.stringify(r));
    return r.structuredContent;
  }
  return { ...f, read, call, run };
}
test('batch validates every record before committing child and parent', async (t) => {
  const f = await setup(t);
  const active = { ...parent, perks: [{ ...parent.perks![0], used: true, linkedSubId: child.id }] };
  const batch = (subscriptions: unknown) => f.request('subscriptions/batch', 'POST', { subscriptions });
  assert.equal((await f.request('subscriptions/batch', 'POST', { subscriptions: [child] }, false)).status, 401);
  const rev = await getRev(f.env);
  for (const records of [[], [child, child], [{ ...child, id: ' ' }], [{ ...child, id: 'bad/id' }], [child, { ...active, price: -10 }]])
    assert.equal((await batch(records)).status, 400);
  assert.equal(await getRev(f.env), rev);
  assert.deepEqual(
    (await loadState(f.env, false)).subscriptions.map((s) => s.id),
    ['parent'],
  );
  const ok = await batch([child, active]);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).subscriptions.length, 2);
  const stored = (await loadState(f.env, false)).subscriptions;
  assert.equal(stored.find((s) => s.id === 'child')?.phases?.length, 2);
  assert.deepEqual(stored.find((s) => s.id === 'parent')?.perks, active.perks);
});
test('batch saves methods alone in one revision, and still refuses an empty batch', async (t) => {
  const f = await setup(t);
  const before = await loadState(f.env, false);
  const methods = ['z', 'y'].map((id, order) => ({ id, name: id, kind: 'debit', currency: 'USD', order }));
  const rev = await getRev(f.env);
  assert.equal((await f.request('subscriptions/batch', 'POST', { subscriptions: [], methods: [] })).status, 400);
  assert.equal(await getRev(f.env), rev);
  assert.equal((await f.request('subscriptions/batch', 'POST', { subscriptions: [], methods })).status, 200);
  const after = await loadState(f.env, false);
  assert.deepEqual(
    after.methods.filter((m) => m.id === 'z' || m.id === 'y').map((m) => m.id),
    ['z', 'y'],
  );
  assert.deepEqual(after.subscriptions, before.subscriptions);
});
test('linked perk creation and resale preview, confirmation, replacement and removal', async (t) => {
  const f = await setup(t);
  const args = {
    name: 'Film club',
    id: 'child',
    start: '2023-01-01',
    price: 0,
    bundle: { parent: 'parent', from_perk: 'voucher', follow: false, end: '2023-12-31', after: { price: 5 } },
  };
  const preview = await f.run('create_subscription', { ...args, dry_run: true });
  await f.run('create_subscription', confirmationArgs('create_subscription', args, preview));
  const linked = (await loadState(f.env, false)).subscriptions;
  assert.equal(linked.find((s) => s.id === 'parent')?.perks?.[0].linkedSubId, 'child');
  assert.equal(linked.find((s) => s.id === 'child')?.phases?.[1].start, '2024-01-01');
  const receipt = { subscription: 'child', date: '2024-01-04', for_date: '2023-12-28', amount: 4, note: 'private-buyer' };
  assert.equal((await f.call('record_resale', receipt, f.read)).isError, true);
  assert.equal((await f.call('record_resale', { ...receipt, for_date: '2022-12-01' })).isError, true);
  const p = await f.run('record_resale', { ...receipt, dry_run: true });
  assert.equal(p.owner_subscription.id, 'parent');
  assert.equal(p.net_cost.after.recovered, 4);
  assert.equal(p.net_cost.before.recovered, 0);
  assert.equal((await f.run('get_subscription', { subscription: 'parent' })).resales.length, 0);
  const pinned = confirmationArgs('record_resale', receipt, p);
  assert.equal(pinned.id, p.resale_id);
  await f.run('record_resale', pinned);
  // Updating by id without re-passing date/for_date stays on original parent (even though child is now in paid phase) and preserves original date
  await f.run('record_resale', { subscription: 'child', id: p.resale_id, amount: 6 });
  const detail = await f.run('get_subscription', { subscription: 'parent' });
  assert.equal(detail.resales.length, 1);
  assert.equal(detail.resales[0].date, '2024-01-04');
  assert.equal(detail.resales[0].forDate, '2023-12-28');
  assert.equal(detail.net_cost.recovered, 6);
  assert.equal((await f.run('get_subscription', { subscription: 'child' })).resales.length, 0);
  // Two identical sales without id must create two separate records instead of silently overwriting
  const second = await f.run('record_resale', receipt);
  assert.notEqual(second.resale_id, p.resale_id);
  assert.equal((await f.run('get_subscription', { subscription: 'parent' })).resales.length, 2);
  await f.run('record_resale', { subscription: 'child', delete_id: second.resale_id });
  assert.equal(detail.perks[0].status, 'used');
  assert.equal((await f.run('get_subscription', { subscription: 'child' })).child_resales[0].item, 'Film club');
  assert.equal((await f.run('list_subscriptions', { query: 'Cinema pass', status: 'all' })).items[0].perks[0].linked_sub_id, 'child');
  const stats = { period: 'custom', from: '2024-01-01', to: '2024-01-31' };
  const normal = await f.run('spending_stats', stats);
  const net = await f.run('spending_stats', { ...stats, include_resales: true });
  assert.equal(net.total, normal.total - 6);
  for (const section of ['month_report', 'year_review', 'scope_report']) {
    const report = await f.run('get_insights', { section, month: '2024-01', year: '2024' });
    assert.equal(report.recovered, 6);
    assert.doesNotMatch(JSON.stringify(report), /private-buyer/);
  }
  await f.run('record_resale', { subscription: 'child', delete_id: p.resale_id });
  assert.equal((await f.run('get_subscription', { subscription: 'parent' })).resales.length, 0);
});
test('missing resale FX retains original currency in detail, reports and aggregates', async (t) => {
  const f = await setup(t);
  const year = new Date().getUTCFullYear().toString(),
    date = year + '-01-01';
  await upsert(f.env, 'subscriptions', parent.id, {
    ...parent,
    resales: [{ id: 'x', date, amount: 2, currency: 'ZZZ', item: 'Cinema', perkId: 'voucher', note: 'private-buyer' }],
  });
  const detail = await f.run('get_subscription', { subscription: 'parent' });
  assert.equal(detail.net_cost.recovered, null);
  assert.equal(detail.perks[0].recovered, null);
  const stats = await f.run('spending_stats', { include_resales: true });
  assert.equal(stats.total, null);
  assert.equal(stats.unconverted.ZZZ, -2);
  for (const section of ['month_report', 'year_review', 'scope_report', 'year_outlook']) {
    const r = await f.run('get_insights', { section, year, month: year + '-01' });
    assert.equal(r.recovered, null);
    assert.equal(r.recovered_partial.incomplete, true);
    assert.equal(r.recovered_partial.unconverted.ZZZ, 2);
    assert.doesNotMatch(JSON.stringify(r), /private-buyer/);
  }
});

test('perks can be replaced and cleared; full-record previews retain original-currency recovery', async (t) => {
  const f = await setup(t);
  await f.run('update_subscription', { subscription: 'parent', set: { perks: [{ id: 'pass', name: 'Film Pass' }] } });
  await f.run('record_resale', { subscription: 'parent', date: '2023-06-01', perk: 'Film Pass', amount: 3 });
  const detail = await f.run('get_subscription', { subscription: 'parent' });
  assert.equal(detail.perks[0].recovered, 3);
  const preview = await f.run('save_subscription', { subscription: { ...detail.record, perks: [] }, dry_run: true });
  assert.equal(preview.computed.before.perks[0].id, 'pass');
  assert.deepEqual(preview.computed.after.perks, []);
  assert.equal(preview.computed.after.net_cost.recovered, 3);
  await f.run('update_subscription', { subscription: 'parent', set: { perks: null } });
  assert.deepEqual((await f.run('get_subscription', { subscription: 'parent' })).perks, []);
});

test('record_resale validates owner, currency and global id uniqueness; from_perk rejects stopped parent, expired perk and invalid after.currency', async (t) => {
  const f = await setup(t);
  await upsert(f.env, 'subscriptions', 'other', {
    ...parent,
    id: 'other',
    name: 'Unrelated sub',
    perks: undefined,
  });
  await upsert(f.env, 'subscriptions', 'stopped-parent', {
    ...parent,
    id: 'stopped-parent',
    name: 'Stopped parent',
    status: 'cancelled',
    end: '2023-06-01',
    perks: [{ id: 'p-stop', name: 'Old perk' }],
  });
  await upsert(f.env, 'subscriptions', 'expired-perk-parent', {
    ...parent,
    id: 'expired-perk-parent',
    name: 'Expired perk parent',
    perks: [{ id: 'p-exp', name: 'Expired voucher', until: '2023-01-31' }],
  });

  // Unrelated owner rejected
  assert.equal((await f.call('record_resale', { subscription: 'parent', owner: 'other', amount: 3, item: 'Voucher' })).isError, true);
  // Unknown currency rejected
  assert.equal((await f.call('record_resale', { subscription: 'parent', currency: 'XYZ', amount: 3, item: 'Voucher' })).isError, true);
  // Global resale id uniqueness enforced across subscriptions
  const first = await f.run('record_resale', { subscription: 'parent', id: 'rs_unique_1', amount: 3, item: 'Voucher', date: '2024-01-01' });
  assert.equal(first.resale_id, 'rs_unique_1');
  assert.equal((await f.call('record_resale', { subscription: 'other', id: 'rs_unique_1', amount: 2, item: 'Other', date: '2024-01-02' })).isError, true);

  // create_subscription from_perk rejects stopped parent, expired perk, and invalid bundle.after.currency
  assert.equal(
    (
      await f.call('create_subscription', {
        name: 'Bad stopped',
        start: '2024-01-01',
        price: 0,
        bundle: { parent: 'stopped-parent', from_perk: 'p-stop', follow: true },
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await f.call('create_subscription', {
        name: 'Bad expired',
        start: '2024-01-01',
        price: 0,
        bundle: { parent: 'expired-perk-parent', from_perk: 'p-exp', follow: true },
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await f.call('create_subscription', {
        name: 'Bad after ccy',
        start: '2024-01-01',
        price: 0,
        bundle: { parent: 'parent', from_perk: 'voucher', follow: false, end: '2024-06-30', after: { price: 5, currency: 'XYZ' } },
      })
    ).isError,
    true,
  );
});

test('create_subscription accepts perks directly with optional auto-generated ids pinned across confirmation', async (t) => {
  const f = await setup(t);
  const args = {
    name: 'Cloud Pro',
    price: 99,
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    start: '2025-01-01',
    perks: [
      { name: 'API $50 credit', cycle: { unit: 'month', every: 1 }, note: 'Refreshes on the 1st' },
      { name: 'Hardware voucher', until: '2026-12-31' },
    ],
  };
  const preview = await f.run('create_subscription', { ...args, dry_run: true });
  assert.equal(preview.after.perks.length, 2);
  assert.ok(preview.after.perks[0].id);
  const pinned = confirmationArgs('create_subscription', args, preview);
  await f.run('create_subscription', pinned);
  const detail = await f.run('get_subscription', { subscription: preview.subscription.id });
  assert.equal(detail.perks.length, 2);
  assert.equal(detail.perks[0].id, preview.after.perks[0].id);
  assert.equal(detail.perks[1].id, preview.after.perks[1].id);
  // Adding a perk via update_subscription without id also auto-generates id
  await f.run('update_subscription', {
    subscription: preview.subscription.id,
    set: { perks: [...detail.record.perks, { name: 'Lounge pass' }] },
  });
  const afterUpdate = await f.run('get_subscription', { subscription: preview.subscription.id });
  assert.equal(afterUpdate.perks.length, 3);
  assert.ok(afterUpdate.perks[2].id);
});

test('perk icon: catalog auto-match, opt-out, explicit emoji/url and from_perk inheritance', async (t) => {
  const f = await setup(t);
  const created = await f.run('create_subscription', {
    name: '88VIP Bundle',
    price: 88,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    start: '2025-01-01',
    perks: [
      { id: 'pk-youku', name: '优酷' },
      { id: 'pk-plain', name: '优酷', icon: '' },
      { id: 'pk-emoji', name: '退货包运费', icon: '📦' },
      { id: 'pk-custom', name: 'Custom Club', icon: 'https://example.com/club.png' },
    ],
  });
  const detail = await f.run('get_subscription', { subscription: created.subscription.id });
  assert.equal(detail.perks.find((p: { id: string }) => p.id === 'pk-youku').icon, '/brands/youku.webp');
  assert.equal(detail.perks.find((p: { id: string }) => p.id === 'pk-plain').icon, undefined);
  assert.equal(detail.perks.find((p: { id: string }) => p.id === 'pk-emoji').icon, '📦');
  assert.equal(detail.perks.find((p: { id: string }) => p.id === 'pk-custom').icon, 'https://example.com/club.png');

  // Activating a perk inherits its custom icon when child icon is omitted and name has no catalog match
  const activated = await f.run('create_subscription', {
    name: 'Custom Club',
    price: 0,
    start: '2025-02-01',
    bundle: { parent: created.subscription.id, from_perk: 'pk-custom', follow: true },
  });
  assert.equal(activated.after.icon, 'https://example.com/club.png');

  // list_subscriptions exposes perk icons and linked_children icons for chat and MCP cards
  const listed = await f.run('list_subscriptions', { query: '88VIP' });
  const listedParent = listed.items.find((s: { id: string }) => s.id === created.subscription.id);
  assert.equal(listedParent.perks.find((p: { id: string }) => p.id === 'pk-youku').icon, '/brands/youku.webp');
  assert.equal(listedParent.perks.find((p: { id: string }) => p.id === 'pk-emoji').icon, '📦');
  assert.equal(listedParent.linked_children.find((c: { id: string }) => c.id === activated.subscription.id).icon, 'https://example.com/club.png');

  assert.equal(
    (await f.call('update_subscription', { subscription: created.subscription.id, set: { perks: [{ name: 'Bad', icon: 'javascript:alert(1)' }] } })).isError,
    true,
  );
});

test('MCP App subscription-card & in-app assistant cards render perks, perk icons, linked children and manual due', () => {
  const res = readMcpAppResource(MCP_APP_URIS.subscriptionCard);
  assert.ok(res);
  const html = res.contents[0].text;
  // Every inline <script> inside the MCP App HTML must be valid JavaScript.
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 2);
  for (const code of scripts) assert.equal(typeof new Function(code), 'function');

  assert.match(html, /Attached Perks/);
  assert.match(html, /Linked Subscriptions/);
  assert.match(html, /Resale Recovered/);
  assert.match(html, /perkBadge/);
  assert.match(html, /Array\.isArray\(parsed\.data\.items\)/);
  assert.match(html, /data:image\\\/\(png\|jpe\?g\|webp\|gif\);base64,/);

  const widgets = readFileSync(new URL('../app/src/views/AssistantWidgets.tsx', import.meta.url), 'utf8');
  assert.match(widgets, /<PerkIcon\b/);
  assert.match(widgets, /linked_children/);
  assert.match(widgets, /manual_due/);
  assert.match(widgets, /detail\.perk\.title/);

  const proposal = readFileSync(new URL('../app/src/views/AssistantProposal.tsx', import.meta.url), 'utf8');
  assert.match(proposal, /<PerkIcon\b/);
  assert.match(proposal, /resolvePreviewPerks/);
  assert.match(proposal, /PerkPreviewList/);
});

test('MCP dashboard renders multiline renewal insights and still distinguishes amount rows (#63)', () => {
  const html = readMcpAppResource(MCP_APP_URIS.spendingDashboard)!.contents[0].text;
  const dashboard = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)![1];
  const root = { innerHTML: '' };
  let render!: (message: unknown) => void;
  const app = {
    onMessage(handler: typeof render) {
      render = handler;
    },
    init() {},
    scheduleSize() {},
    esc: (s: string) => s.replaceAll('<', '&lt;'),
    fmtMoney: String,
    extractData: (data: unknown) => ({ data }),
  };
  new Function('window', 'document', dashboard)({ CalendsMcpApp: app }, { getElementById: () => root });
  const show = (params: unknown) => {
    render({ method: 'ui/notifications/tool-result', params });
    return root.innerHTML;
  };
  const items = [{ title: 'Renewals', tone: 'warn', body: 'Auto 150\nManual 18\n<All> 168' }];
  for (const data of [{ items }, { mrr: 10, active_count: 1, insights: items }]) {
    const card = show(data);
    assert.match(card, /Renewals/);
    assert.match(card, /Auto 150\nManual 18\n&lt;All> 168/);
    assert.doesNotMatch(card, /bar-row|<All>/);
    assert.equal(card.match(/Insights/g)?.length, 1);
  }
  assert.match(html, /\.insight-body\s*\{[^}]*white-space:\s*pre-line/);
  assert.match(show({ items: [{ name: 'Games', amount: 42 }] }), /bar-row.*Games.*42/);
  assert.match(show({ groups: [{ label: 'Audio', total: 18 }] }), /bar-row.*Audio.*18/);
});
