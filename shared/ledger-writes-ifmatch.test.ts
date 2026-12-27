// 网页写入的版本绑定（审查 R3 P1-2 / P1-3）：If-Match 用草稿打开时冻结的版本，设置只发改动字段。只用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { moveBalanceToPocket } from './pocket-balance.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';
import { FALLBACK_FX } from './billing.ts';

registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === './base.ts' && ctx.parentURL?.includes('/app/src/'))
      return { url: 'data:text/javascript,export const storageKey=(k)=>k;', shortCircuit: true };
    return next(specifier, ctx);
  },
});
const { createLedgerWrites } = await import('../app/src/ledger-writes.ts');

const SUB = (extra: Partial<Subscription> = {}): Subscription =>
  ({ id: 's1', name: 'Fictional Svc', price: 10, currency: 'USD', cycle: { unit: 'month' }, start: '2026-01-05', status: 'active', ...extra }) as Subscription;

/** 模拟 store：乐观写本地，请求成功后按 apply 换上服务器结果；api 记下每次请求 */
function harness(initial: Subscription[]) {
  let state: AppState = { subscriptions: initial, methods: [], settings: { ...DEFAULT_SETTINGS }, fx: FALLBACK_FX };
  const sent: Array<{ path: string; ifMatch?: string; body: Record<string, unknown> }> = [];
  let stamp = 0;
  const gates: Array<() => void> = [];
  let hold = false;
  const api = async (path: string, init: RequestInit) => {
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const h = init.headers as Record<string, string> | undefined;
    sent.push({ path, ifMatch: h?.['if-match'] ? JSON.parse(h['if-match']) : undefined, body });
    if (hold) await new Promise<void>((r) => gates.push(r));
    if (path.startsWith('/api/subscriptions/')) return { ...body, updatedAt: `S${++stamp}` };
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

test('R3 收口 P1 端到端：编辑器调用链 mergeEditorSave → saveSub → 真实 Worker；同字段冲突 409 且同步备注保留，无冲突 200', async () => {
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

test('reordering accounts is one atomic request, so its own writes cannot conflict with each other', async () => {
  const h = harness([]);
  const pm = (id: string) => ({ id, name: id, kind: 'debit' as const, currency: 'USD' });
  h.state = { ...h.state, methods: [pm('a'), pm('b'), pm('c')] };
  await h.w.reorderMethods(['c', 'a', 'b']);
  assert.deepEqual(
    h.state.methods.map((m) => [m.id, m.order]),
    [
      ['c', 0],
      ['a', 1],
      ['b', 2],
    ],
  );
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].path, '/api/subscriptions/batch');
  assert.deepEqual(h.sent[0].body, { subscriptions: [], methods: h.state.methods });
});

test('只有账户、没有订阅要改时也真的发出保存：给没有订阅在扣的钱包新建零钱，余额要一起搬过去', async () => {
  const wallet: PaymentMethod = { id: 'W', name: '虚构钱包', kind: 'wechat', currency: 'CNY', balance: 100, balanceAsOf: '2026-01-01' };
  const h = harness([]);
  h.state = { ...h.state, methods: [wallet] };
  const pocket: PaymentMethod = { ...wallet, id: 'P', name: '零钱', parentId: 'W', poolRole: 'stored' };
  const edit = moveBalanceToPocket(h.state, pocket, '2026-02-01');
  assert.deepEqual(edit.subscriptions, []);
  await h.w.saveSubsBatch(edit.subscriptions, { methods: edit.methods });
  assert.deepEqual(
    h.sent.map((x) => [x.path, (x.body.methods as PaymentMethod[]).map((m) => [m.id, m.balance ?? null])]),
    [['/api/subscriptions/batch', edit.methods.map((m) => [m.id, m.balance ?? null])]],
  );
  assert.deepEqual(Object.fromEntries(h.state.methods.map((m) => [m.id, m.balance])), { W: undefined, P: 100 });
  // 两样都没有时仍然什么都不发
  await h.w.saveSubsBatch([], {});
  assert.equal(h.sent.length, 1);
});
