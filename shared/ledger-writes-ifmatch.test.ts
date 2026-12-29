// 网页写入的版本绑定（审查 R3 P1-2 / P1-3）：If-Match 用草稿打开时冻结的版本，设置只发改动字段。只用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';
import { formatMethodAmount } from './format.ts';
import { FALLBACK_FX, runwayFor, liveExpiry, toPoints, fromPoints } from './billing.ts';
import { transformSync } from 'oxc-transform-react';
import { extractUiFunction } from '../scripts/ui-test-source.ts';
import * as React from 'react';

registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === './base.ts' && ctx.parentURL?.includes('/app/src/'))
      return { url: 'data:text/javascript,export const storageKey=(k)=>k;', shortCircuit: true };
    return next(specifier, ctx);
  },
});
const { createLedgerWrites, withoutTopUp, methodEditConflict } = await import('../app/src/ledger-writes.ts');

const SUB = (extra: Partial<Subscription> = {}): Subscription =>
  ({ id: 's1', name: 'Fictional Svc', price: 10, currency: 'USD', cycle: { unit: 'month' }, start: '2026-01-05', status: 'active', ...extra }) as Subscription;

/** 模拟 store：乐观写本地，请求成功后按 apply 换上服务器结果；api 记下每次请求 */
function harness(initial: Subscription[]) {
  let state: AppState = { subscriptions: initial, methods: [], settings: { ...DEFAULT_SETTINGS }, fx: FALLBACK_FX };
  const sent: Array<{ path: string; method?: string; ifMatch?: string; body: Record<string, unknown> }> = [];
  let stamp = 0;
  const gates: Array<() => void> = [];
  let hold = false;
  const api = async (path: string, init: RequestInit) => {
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const h = init.headers as Record<string, string> | undefined;
    sent.push({ path, method: init.method, ifMatch: h?.['if-match'] ? JSON.parse(h['if-match']) : undefined, body });
    if (hold) await new Promise<void>((r) => gates.push(r));
    if (path.startsWith('/api/subscriptions/')) return { ...body, updatedAt: `S${++stamp}` };
    if (path.startsWith('/api/methods/') && init.method === 'PUT') return body;
    return { ...state.settings, ...body };
  };
  const write = async (local: (s: AppState) => AppState, req: () => Promise<unknown>, apply?: (s: AppState, r: unknown) => AppState) => {
    state = local(state);
    const r = await req();
    if (apply) state = apply(state, r);
    return r;
  };
  const w = createLedgerWrites({
    api: api as never,
    getState: () => state,
    syncFx: async () => {},
    write: write as never,
    upsertById: <T extends { id: string }>(list: T[], x: T) => (list.some((y) => y.id === x.id) ? list.map((y) => (y.id === x.id ? x : y)) : [...list, x]),
  } as never);
  return {
    w,
    sent,
    get state() {
      return state;
    },
    set state(s: AppState) {
      state = s;
    },
    hold(on: boolean) {
      hold = on;
      if (!on) gates.splice(0).forEach((g) => g());
    },
  };
}

test('R3 P1-2：后台同步刷新后，编辑开始时打开的旧草稿仍带打开时的版本（服务器据此 409），不取保存时的当前版本', async () => {
  const h = harness([SUB({ updatedAt: 'V1', notes: 'base' })]);
  const draft = { ...h.state.subscriptions[0], notes: 'old draft' }; // 编辑器打开时冻结 V1
  // 编辑期间同步拿到别处的新版本
  h.state = { ...h.state, subscriptions: [SUB({ updatedAt: 'V2', notes: 'from sync' })] };
  await h.w.saveSub(draft);
  assert.equal(h.sent[0].ifMatch, 'V1');
  assert.equal(h.sent[0].body.updatedAt, undefined);
});

test('R3 P1-2：记录已从本地消失（别处删除）时旧草稿仍带版本；新建与撤销本页删除不带', async () => {
  const h = harness([SUB({ updatedAt: 'V1' })]);
  const draft = { ...h.state.subscriptions[0], notes: 'x' };
  h.state = { ...h.state, subscriptions: [] };
  await h.w.saveSub(draft);
  assert.equal(h.sent[0].ifMatch, 'V1');
  await h.w.saveSub(SUB({ id: 's2' }));
  assert.equal(h.sent[1].ifMatch, undefined);
  // 撤销本页刚删的：删除后用原记录重建
  const h2 = harness([SUB({ updatedAt: 'V1' })]);
  const orig = h2.state.subscriptions[0];
  await h2.w.deleteSub('s1');
  await h2.w.saveSub(orig);
  assert.equal(h2.sent.at(-1)!.ifMatch, undefined);
});

test('R3 P1-2：基于自己保存中那条继续改的草稿换成服务器返回的版本；同时打开的其他旧草稿不被升级', async () => {
  const h = harness([SUB({ updatedAt: 'V1' })]);
  const other = { ...h.state.subscriptions[0], notes: 'other sheet' }; // 另一个面板同样基于 V1 打开
  h.hold(true);
  const first = h.w.saveSub({ ...h.state.subscriptions[0], notes: 'first' });
  // 保存未返回时，基于本地乐观那条继续改（例如连续点两次操作）
  const follow = h.w.saveSub({ ...h.state.subscriptions[0], tags: ['next'] });
  const stale = h.w.saveSub(other);
  h.hold(false);
  await Promise.all([first, follow, stale]);
  assert.deepEqual(
    h.sent.map((x) => x.ifMatch),
    ['V1', 'S1', 'V1'],
  );
  assert.equal(h.sent[1].body.notes, 'first');
});

test('R3 P1-3：网页设置只发送改动字段（清空为 null），不带本地其他设置的旧快照', async () => {
  const h = harness([]);
  h.state = { ...h.state, settings: { ...h.state.settings, timezone: 'UTC', notifyHour: 9 } };
  await h.w.saveSettings({ notifyHour: 7, defaultMethodId: undefined });
  assert.deepEqual(h.sent[0].body, { notifyHour: 7, defaultMethodId: null });
});

const { mergeEditorSave } = await import('../app/src/views/editor/save.ts');

test('R3 收口 P1：编辑器三方同字段冲突（本地与别处都改了备注且不同）→ 保持草稿冻结版本 V1，服务器据此 409', async () => {
  const opened = SUB({ updatedAt: 'V1', notes: 'base' });
  const h = harness([opened]);
  // 编辑期间同步：备注改为 from sync，版本 V2
  const latest = SUB({ updatedAt: 'V2', notes: 'from sync' });
  h.state = { ...h.state, subscriptions: [latest] };
  const out = { ...opened, notes: 'old draft' };
  await h.w.saveSub(
    mergeEditorSave(
      opened,
      out,
      h.state.subscriptions.find((x) => x.id === 's1'),
      false,
    ),
  );
  assert.equal(h.sent[0].ifMatch, 'V1');
  assert.equal(h.sent[0].body.notes, 'old draft');
});

test('R3 收口 P1：编辑器无冲突（别处改备注、本地改价格）→ 合并两边，采用 latest 版本 V2；两边改成同值也不算冲突', async () => {
  const opened = SUB({ updatedAt: 'V1', notes: 'base' });
  const h = harness([SUB({ updatedAt: 'V2', notes: 'from sync' })]);
  await h.w.saveSub(mergeEditorSave(opened, { ...opened, price: 12 }, h.state.subscriptions[0], false));
  assert.equal(h.sent[0].ifMatch, 'V2');
  assert.equal(h.sent[0].body.notes, 'from sync');
  assert.equal(h.sent[0].body.price, 12);
  const h2 = harness([SUB({ updatedAt: 'V2', notes: 'same' })]);
  await h2.w.saveSub(mergeEditorSave(opened, { ...opened, notes: 'same' }, h2.state.subscriptions[0], false));
  assert.equal(h2.sent[0].ifMatch, 'V2');
});

async function workerApi() {
  const hook = registerHooks({
    load(url, ctx, next) {
      if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
      return next(url, ctx);
    },
  });
  const { default: worker } = await import('../worker/index.ts');
  const { openD1 } = await import('../docker/d1.mjs');
  const { ensureMigrated } = await import('../worker/migrate.ts');
  hook.deregister();
  const env = { DB: openD1(':memory:'), DEV_BYPASS_AUTH: '1' } as never as Parameters<typeof worker.fetch>[1];
  await ensureMigrated(env);
  const fetchJson = async (path: string, init: RequestInit = {}) => {
    const r = await worker.fetch(
      new Request(`https://example.test${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as object) } }),
      env,
    );
    const body = await r.json();
    if (!r.ok) throw Object.assign(new Error(body.error), { status: r.status });
    return body;
  };
  return fetchJson;
}

test('R3 收口 P1 端到端：编辑器调用链 mergeEditorSave → saveSub → 真实 Worker；同字段冲突 409 且同步备注保留，无冲突 200', async () => {
  const fetchJson = await workerApi();
  const base = SUB({ cycle: { unit: 'month', every: 1 }, notes: 'base' });
  const opened = (await fetchJson('/api/subscriptions/s1', { method: 'PUT', body: JSON.stringify(base) })) as Subscription;
  // 别处（同步）改了备注，版本前进（隔开几毫秒，保证时间戳不同）
  await new Promise((r) => setTimeout(r, 5));
  const latest = (await fetchJson('/api/subscriptions/s1', { method: 'PUT', body: JSON.stringify({ ...opened, notes: 'from sync' }) })) as Subscription;
  let state: AppState = { subscriptions: [latest], methods: [], settings: { ...DEFAULT_SETTINGS }, fx: FALLBACK_FX };
  const w = createLedgerWrites({
    api: fetchJson as never,
    getState: () => state,
    syncFx: async () => {},
    write: (async (local: (s: AppState) => AppState, req: () => Promise<unknown>) => {
      const prev = state;
      state = local(state);
      try {
        return await req();
      } catch (e) {
        state = prev;
        throw e;
      }
    }) as never,
    upsertById: <T extends { id: string }>(list: T[], x: T) => list.map((y) => (y.id === x.id ? x : y)),
  } as never);
  const stored = async () => ((await fetchJson('/api/state')) as AppState).subscriptions.find((x) => x.id === 's1')!;
  await assert.rejects(w.saveSub(mergeEditorSave(opened, { ...opened, notes: 'old draft' }, latest, false)), (e: { status?: number }) => e.status === 409);
  assert.equal((await stored()).notes, 'from sync');
  await w.saveSub(mergeEditorSave(opened, { ...opened, price: 12 }, latest, false));
  const now = await stored();
  assert.equal(now.notes, 'from sync');
  assert.equal(now.price, 12);
});

test('wallet sheet sends frozen command expectations and keeps ordinary method edits on PUT', async () => {
  const h = harness([]);
  const wallet = { id: 'a', name: 'Fictional wallet', kind: 'prepaid', currency: 'USD', balance: 10, balanceAsOf: '2026-02-01' } as const;
  h.state = { ...h.state, methods: [wallet] };
  const before = h.state;
  const date = '2026-02-03';
  const top = { date, amount: 9 };
  const { balanceAnchorHash, balanceBasisHash } = await import('./sync-check.ts');
  await h.w.saveMethod(wallet, { balance: 19, date, top });
  assert.equal(h.sent[0].path, '/api/methods/a/top-up');
  const first = h.sent[0].body;
  assert.deepEqual(first.expect, { anchorHash: await balanceAnchorHash(wallet), basisHash: await balanceBasisHash(before, 'a', date) });
  assert.equal(first.args.mode, 'credit');
  assert.deepEqual(first.args.topUp, top);
  assert.equal(first.args.balance, undefined);
  assert.equal(h.state.methods[0].balance, 19);
  await h.w.saveMethod(h.state.methods[0], { date, balance: 12 });
  assert.equal(h.sent[1].path, '/api/methods/a/calibrate');
  assert.notEqual(h.sent[1].body.args.commandId, first.args.commandId);
  const { contentHash } = await import('./sync-check.ts');
  const tag = await contentHash(h.state.methods[0]);
  await h.w.saveMethod({ ...h.state.methods[0], name: 'New' });
  assert.equal(h.sent[2].ifMatch, tag);
  assert.equal(h.sent[2].method, 'PUT');
  assert.equal(h.sent[2].path, '/api/methods/a');
  await h.w.saveMethod({ ...wallet, id: 'b' });
  assert.equal(h.sent[3].ifMatch, '-');
  await h.w.reorderMethods(['b', 'a']);
  assert.deepEqual(
    h.sent.slice(4).map(({ method, path, body }) => [method, path, body]),
    [
      ['PATCH', '/api/methods/b', { order: 0 }],
      ['PATCH', '/api/methods/a', { order: 1 }],
    ],
  );
});

// Invoke the actual sheet handlers, retaining the same hook state when a new snapshot arrives.
function walletSheet(h: ReturnType<typeof harness>, m: AppState['methods'][number], today: string) {
  const source = extractUiFunction(new URL('../app/src/views/Wallet.tsx', import.meta.url), 'TopupSheet');
  const { code } = transformSync('Wallet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false });
  const values: unknown[] = [];
  let cursor = 0;
  const deps = {
    React,
    getState: () => h.state,
    useStore: () => ({ state: h.state }),
    saveMethod: h.w.saveMethod,
    withoutTopUp,
    runwayFor,
    liveExpiry,
    formatMethodAmount,
    toPoints,
    fromPoints,
    run: (fn: () => Promise<void>) => fn(),
    t: String,
    money: String,
    flow: String,
    cnDateFull: String,
    copyParts: String,
    toBaseAt: () => 1,
    calibrationNote: () => undefined,
    dueTodayOf: () => undefined,
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in values)) values[i] = initial;
      return [
        values[i],
        (value: unknown) => {
          values[i] = value;
        },
      ];
    },
    ...Object.fromEntries(
      'Sheet Seg Group Cell MoneyInput CurrencyTag DatePicker CurrencySelect NoteInput IconButton Icon'.split(' ').map((name) => [name, name]),
    ),
  };
  const render = new Function(...Object.keys(deps), code + ';return TopupSheet;')(...Object.values(deps));
  return () => {
    cursor = 0;
    const sheet = render({ m, today, current: m.balance, onClose() {} });
    const nodes: React.ReactElement[] = [];
    function walk(node: React.ReactNode) {
      if (!React.isValidElement(node)) return;
      nodes.push(node);
      React.Children.forEach(node.props.children, walk);
    }
    walk(sheet);
    walk(sheet.props.foot);
    return nodes;
  };
}

for (const scenario of ['clear', 'missing FX', 'clear negative', 'restore']) {
  test('live wallet draft after ' + scenario, async () => {
    const m = { id: 'w', name: 'Wallet', kind: 'prepaid', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
    const empty = { ...m, balance: undefined, balanceAsOf: undefined };
    const h = harness([]);
    h.state = { ...h.state, methods: [m] };
    const render = walletSheet(h, m, '2026-01-06');
    const mode = (nodes: React.ReactElement[]) => nodes.find((node) => node.type === 'Seg')!.props.value;
    const amount = (nodes: React.ReactElement[]) => nodes.find((node) => node.props.autoFocus)!.props;
    assert.equal(mode(render()), 'add');
    if (scenario === 'restore') {
      h.state = { ...h.state, methods: [empty] };
      assert.equal(mode(render()), 'set');
    }
    const value = scenario === 'clear negative' ? '-1' : '20';
    amount(render()).onChange({ target: { value } });
    assert.equal(amount(render()).value, value);
    const missing = scenario === 'missing FX';
    h.state = missing
      ? { ...h.state, subscriptions: [SUB({ currency: 'ZZZ', methodId: m.id, cycle: { unit: 'month', every: 1 } })] }
      : { ...h.state, methods: [scenario === 'restore' ? m : empty] };
    // Check the first render as well as the state kept for the following render.
    for (const nodes of [render(), render()]) {
      assert.equal(mode(nodes), missing ? 'add' : 'set');
      assert.equal(amount(nodes).value, missing ? value : '');
      const save = nodes.find((node) => node.props.children === 'wallet.topup.save')!;
      assert.equal(save.props.disabled, true);
      await save.props.onClick();
      assert.deepEqual(h.sent, []);
    }
  });
}

for (const mode of ['add', 'set']) {
  test('live wallet currency change clears the ' + mode + ' draft before save', async () => {
    const m = { id: 'w', name: 'Wallet', kind: 'prepaid', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
    const h = harness([]);
    h.state = { ...h.state, methods: [m] };
    const render = walletSheet(h, m, '2026-01-06');
    render()
      .find((node) => node.type === 'Seg')!
      .props.onChange(mode);
    render()
      .find((node) => node.props.autoFocus)!
      .props.onChange({ target: { value: '20' } });
    const save = (nodes: React.ReactElement[]) => nodes.find((node) => node.props.children === 'wallet.topup.save')!.props;
    assert.equal(save(render()).disabled, false);
    h.state = { ...h.state, methods: [{ ...m, currency: 'EUR' }] };
    for (const nodes of [render(), render()]) {
      const amount = nodes.find((node) => node.props.autoFocus)!.props;
      assert.equal(amount.ccy, 'EUR');
      assert.equal(amount.value, '');
      assert.equal(nodes.find((node) => node.type === 'Seg')!.props.value, mode);
      assert.equal(save(nodes).disabled, true);
      await save(nodes).onClick();
      assert.deepEqual(h.sent, []);
    }
  });
}

test('wallet calibration blocks whitespace and saves an explicit zero through the Worker', async () => {
  const api = await workerApi();
  const m = { id: 'w', name: 'Wallet', kind: 'prepaid', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
  await api('/api/methods/w', { method: 'PUT', body: JSON.stringify(m) });
  const h = harness([]);
  h.state = await api('/api/state');
  const render = walletSheet(h, m, '2026-01-06');
  render()
    .find((node) => node.type === 'Seg')!
    .props.onChange('set');
  for (const value of ['   ', '0']) {
    render()
      .find((node) => node.props.autoFocus)!
      .props.onChange({ target: { value } });
    const save = render().find((node) => node.props.children === 'wallet.topup.save')!.props;
    assert.equal(save.disabled, value !== '0');
    await save.onClick();
    if (value !== '0') assert.deepEqual(h.sent, []);
  }
  assert.equal(h.sent.length, 1);
  const [{ path, method, body }] = h.sent;
  assert.equal(path, '/api/methods/w/calibrate');
  await api(path, { method, body: JSON.stringify(body) });
  assert.equal((await api('/api/state')).methods.find((x: { id: string }) => x.id === 'w').balance, 0);
});

test('an open top-up sheet switches to calibration after a remote balance clear', async () => {
  const m = { id: 'w', name: 'Wallet', kind: 'prepaid', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
  for (const value of ['20', '0']) {
    const h = harness([]);
    h.state = { ...h.state, methods: [m] };
    const render = walletSheet(h, m, '2026-01-06');
    const input = () => render().find((node) => node.props.autoFocus)!;
    assert.equal(render().find((node) => node.type === 'Seg')!.props.value, 'add');
    h.state = { ...h.state, methods: [{ ...m, balance: undefined, balanceAsOf: undefined }] };
    input().props.onChange({ target: { value } });
    const nodes = render();
    assert.equal(nodes.find((node) => node.type === 'Seg')!.props.value, 'set');
    const save = nodes.find((node) => node.props.children === 'wallet.topup.save')!;
    assert.equal(save.props.disabled, false);
    await save.props.onClick();
    assert.equal(h.sent[0].path, '/api/methods/w/calibrate');
    assert.equal(h.sent[0].body.args.balance, Number(value));
    assert.equal(h.state.methods[0].balance, Number(value));
    assert.equal(h.state.methods[0].topUps, undefined);
  }
});

test('nonpositive top-ups cannot submit a calibration even if the handler is called directly', async () => {
  const h = harness([]);
  const m = { id: 'w', name: 'Wallet', kind: 'prepaid', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
  h.state = { ...h.state, methods: [m] };
  const render = walletSheet(h, m, '2026-01-06');
  for (const value of ['0', '-1']) {
    render()
      .find((node) => node.props.autoFocus)!
      .props.onChange({ target: { value } });
    const save = render().find((node) => node.props.children === 'wallet.topup.save')!;
    assert.equal(save.props.disabled, true);
    await save.props.onClick();
    assert.deepEqual(h.sent, []);
  }
});

test('wallet command binds both hashes to the preview even after a sync refresh', async () => {
  const { balanceAnchorHash, balanceBasisHash, contentHash } = await import('./sync-check.ts');
  const date = '2026-01-06';
  const m = { id: 'a', kind: 'prepaid', name: 'Original', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' } as const;
  const h = harness([SUB({ methodId: m.id, cycle: { unit: 'month', every: 1 } })]);
  const opening = { ...m, balance: 80 };
  h.state = { ...h.state, methods: [opening] };
  const render = walletSheet(h, opening, date);
  render()
    .find((node) => node.props.autoFocus)!
    .props.onChange({ target: { value: '20' } });
  const preview = { ...m, balanceExpires: '2026-05-05' };
  const basisState = { ...h.state, methods: [preview] };
  h.state = basisState;
  const nodes = render();
  assert.equal(nodes.find((node) => node.props.label === 'wallet.topup.estimate')!.props.children, '90');
  const latest = { ...m, name: 'Other device', balance: 50 };
  h.state = { ...basisState, methods: [latest], subscriptions: [] };
  assert.notEqual(await balanceBasisHash(basisState, m.id, date), await balanceBasisHash(h.state, m.id, date));
  await nodes.find((node) => node.props.children === 'wallet.topup.save')!.props.onClick();
  assert.equal(h.state.methods[0].balance, 110);
  assert.equal(h.sent[0].body.args.balanceExpires, preview.balanceExpires);
  assert.deepEqual(h.sent[0].body.expect, { anchorHash: await balanceAnchorHash(preview), basisHash: await balanceBasisHash(basisState, m.id, date) });
  h.state = { ...h.state, methods: [latest] };
  assert.equal(methodEditConflict(m, { ...m, name: 'Local' }, latest), true);
  assert.equal(methodEditConflict(m, { ...m, name: latest.name }, latest), false);
  assert.equal(methodEditConflict(m, { ...m, notes: 'Added' }, latest), false);
  await h.w.saveMethod({ ...m, name: 'Local' }, undefined, { base: m });
  assert.equal(h.sent[1].ifMatch, await contentHash(m));
  await h.w.saveMethod(m, undefined, { base: null });
  assert.equal(h.sent[2].ifMatch, '-');
});

test('two removals from one open sheet preserve concurrent changes and consume one occurrence at a time', async () => {
  const { contentHash } = await import('./sync-check.ts');
  const h = harness([]);
  const [a, b, c] = [1, 2, 3].map((amount) => ({ date: '2026-01-01', amount }));
  const m = { id: 'w', kind: 'prepaid', currency: 'USD', name: 'Renamed', balance: 80, topUps: structuredClone([a, b, c]) } as const;
  const opening = { ...m, name: 'Opened', topUps: [a, b] };
  h.state = { ...h.state, methods: [opening] };
  const remove = walletSheet(h, opening, a.date)().filter((node) => node.props['aria-label'] === 'wallet.topup.removeAria');
  assert.equal(remove.length, 2);
  h.state = { ...h.state, methods: [m] };
  for (const button of remove) {
    const latest = h.state.methods[0];
    await button.props.onClick();
    assert.equal(h.sent.at(-1)!.ifMatch, await contentHash(latest));
  }
  assert.deepEqual(h.state.methods[0], { ...m, topUps: [c] });
  assert.throws(() => withoutTopUp(h.state.methods[0], a));
  assert.throws(() => withoutTopUp(undefined, b));
  assert.deepEqual(withoutTopUp({ ...m, topUps: [a, a] }, a).topUps, [a]);
});

test('points input round-trips through wallet controls and Worker in fiat, stale ratios discard drafts', async () => {
  const api = await workerApi();
  const m = { id: 'pt', kind: 'prepaid', name: 'Wallet', currency: 'USD', points: { unit: 'pt', rate: 100 }, balance: 10, balanceAsOf: '2026-01-01' } as const;
  await api('/api/methods/pt', { method: 'PUT', body: JSON.stringify(m) });
  for (const mode of ['add', 'set']) {
    const h = harness([]);
    h.state = await api('/api/state');
    const render = walletSheet(h, m, '2026-01-06');
    const field = () => render().find((x) => x.props.autoFocus)!.props;
    const seg = () => {
      const segs = render().filter((x) => x.type === 'Seg');
      assert.equal(segs.length, 1);
      return segs[0].props;
    };
    const unitBtn = (u: string) => render().find((x) => x.props['data-unit'] === u)!.props;
    seg().onChange(mode);
    field().onChange({ target: { value: '5000' } });
    unitBtn('fiat').onClick();
    assert.equal(field().value, '50');
    unitBtn('points').onClick();
    assert.equal(field().value, '5000');
    if (mode === 'add') {
      render()
        .find((x) => x.props.className === 'cell topup-more')!
        .props.onClick();
      render()
        .find((x) => x.type === 'MoneyInput')!
        .props.onChange({ target: { value: '45' } });
    }
    await render()
      .find((x) => x.props.children === 'wallet.topup.save')!
      .props.onClick();
    const [{ path, method, body }] = h.sent;
    await api(path, { method, body: JSON.stringify(body) });
    const saved = (await api('/api/state')).methods.find((x) => x.id === m.id);
    assert.equal(saved.balance, mode === 'add' ? 60 : 50);
    assert.equal(saved.topUps[0].amount, 50);
    assert.equal(saved.topUps[0].cost, 45);
    h.state = { ...h.state, methods: [{ ...m, points: { ...m.points, rate: 20 } }] };
    assert.equal(field().value, '');
  }
});
