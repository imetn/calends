import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { DEFAULT_SETTINGS, type AppState } from './types.ts';
import { FALLBACK_FX } from './billing.ts';

let instance = 0;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Exercise the real store with controlled events, time and network, without a browser. */
async function client(t: TestContext, broadcast = true, boot = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  const navigator = { onLine: true };
  const values = new Map<string, string>();
  const caches = new Set([
    'calends:/ledger/:data-v5',
    'calends:/ledger/:data-v6',
    'calends:/ledger/:shell-v6',
    'calends:/:data-v6',
    'calends:/ledger/sub/:data-v6',
  ]);
  const posted: number[] = [];
  const channels: FakeChannel[] = [];
  class FakeChannel {
    name: string;
    onmessage?: (e: { data: { rev: number } }) => void;
    constructor(name: string) {
      this.name = name;
      channels.push(this);
    }
    postMessage(data: { rev: number }) {
      posted.push(data.rev);
    }
  }
  const prefSnapshots: Array<{ value: unknown; unsubscribe: () => void }> = [];
  t.after(() => prefSnapshots.forEach((snapshot) => snapshot.unsubscribe()));
  const globals = {
    __calendsPrefSnapshots: prefSnapshots,
    document,
    window,
    navigator,
    caches: { keys: async () => [...caches], delete: async (key: string) => caches.delete(key) },
    BroadcastChannel: broadcast ? FakeChannel : undefined,
    localStorage: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v),
      removeItem: (k: string) => values.delete(k),
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const hook = registerHooks({
    resolve(specifier, ctx, next) {
      // Hooks are irrelevant to lifecycle tests; this also allows reading usePref's value.
      if (specifier === 'react')
        return {
          url: 'data:text/javascript,export const useState=()=>[0,()=>{}];export const useEffect=()=>{};export const useSyncExternalStore=(subscribe,get)=>{const row={value:get()};row.unsubscribe=subscribe(()=>{row.value=get()});globalThis.__calendsPrefSnapshots.push(row);return row.value};',
          shortCircuit: true,
        };
      if (specifier === 'sonner') return { url: 'data:text/javascript,export const toast={};', shortCircuit: true };
      return next(specifier, ctx);
    },
    load(url, ctx, next) {
      if (url.endsWith('/app/src/base.ts'))
        return {
          format: 'module',
          shortCircuit: true,
          source: "export const BASE_PATH='/ledger'; export const base=p=>'/ledger'+p; export const storageKey=k=>k+':/ledger';",
        };
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());
  const state: AppState = { rev: 0, subscriptions: [], methods: [], settings: DEFAULT_SETTINGS, fx: FALLBACK_FX, prefs: {} };
  const requests: string[] = [];
  let expired = false;
  let nextState: (() => Promise<Response>) | undefined;
  let nextWrite: (() => Promise<Response>) | undefined;
  let nextFxRefresh: (() => Promise<Response>) | undefined;
  let nextFxBackfill: ((init: RequestInit) => Promise<Response>) | undefined;
  const backfillBodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = url.replace('/ledger/api/', '');
    requests.push(path);
    if (expired) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (path === 'state') {
      if (nextState) {
        const fn = nextState;
        nextState = undefined;
        return fn();
      }
      return Response.json(state);
    }
    if (path === 'rev') return Response.json({ rev: state.rev });
    if (path === 'fx/refresh') {
      if (nextFxRefresh) {
        const fn = nextFxRefresh;
        nextFxRefresh = undefined;
        return fn();
      }
      const from = state.rev!;
      state.fx = { base: 'USD', fetchedAt: new Date(Date.now()).toISOString(), rates: { ...state.fx.rates, CNY: 7.25 } };
      state.rev!++;
      return Response.json(state.fx, { headers: { 'x-calends-rev-from': String(from), 'x-calends-rev': String(state.rev) } });
    }
    if (path === 'fx/backfill') {
      backfillBodies.push(typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined);
      if (nextFxBackfill) return nextFxBackfill(init);
      return Response.json({ filled: 0, remaining: 0 });
    }
    if (path === 'logout') return Response.json({ ok: true });
    if (nextWrite) {
      const fn = nextWrite;
      nextWrite = undefined;
      return fn();
    }
    const from = state.rev!;
    if (path === 'prefs') {
      const patch = JSON.parse(init.body as string);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete state.prefs![key];
        else state.prefs![key] = value as string;
      }
    }
    if (path.startsWith('methods/')) state.methods.push(JSON.parse(init.body as string));
    state.rev!++;
    return Response.json(path === 'prefs' ? state.prefs : {}, { headers: { 'x-calends-rev-from': String(from), 'x-calends-rev': String(state.rev) } });
  });
  const store = await import(`../app/src/store.ts?sync-test=${instance++}`);
  if (boot) {
    await store.boot();
    await store.syncFx();
  }
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return {
    store,
    prefSnapshots,
    state,
    requests,
    values,
    caches,
    posted,
    channels,
    document,
    window,
    navigator,
    tick,
    expire() {
      expired = true;
    },
    remote(prefs = state.prefs) {
      state.rev!++;
      state.prefs = prefs;
    },
    delayState(fn: () => Promise<Response>) {
      nextState = fn;
    },
    delayWrite(fn: () => Promise<Response>) {
      nextWrite = fn;
    },
    delayFxRefresh(fn: () => Promise<Response>) {
      nextFxRefresh = fn;
    },
    mockFxBackfill(fn: (init: RequestInit) => Promise<Response>) {
      nextFxBackfill = fn;
    },
    backfillBodies,
  };
}

test('store checks lightweight rev every 30s, stops hidden, resumes on foreground/focus/online, and follows preferences', async (t) => {
  const c = await client(t);
  c.requests.length = 0;
  await c.tick(30_000);
  assert.deepEqual(c.requests, ['rev']);
  c.remote({ 'list-view': 'table', 'list-sort': 'name' });
  await c.tick(30_000);
  assert.equal(c.store.usePref('list-view', 'grid')[0], 'table');
  assert.deepEqual(c.requests, ['rev', 'rev', 'state']);
  c.document.visibilityState = 'hidden';
  c.document.dispatchEvent(new Event('visibilitychange'));
  const count = c.requests.length;
  await c.tick(90_000);
  assert.equal(c.requests.length, count);
  c.remote({});
  c.document.visibilityState = 'visible';
  c.document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(c.store.usePref('list-view', 'grid')[0], 'grid');
  assert.equal(c.values.has('ledger:list-view:/ledger'), false);
  await c.tick(1000);
  c.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(c.requests.at(-1), 'rev');
  c.navigator.onLine = false;
  c.remote({ theme: 'dark' });
  const offlineCount = c.requests.length;
  await c.tick(30_000);
  assert.equal(c.requests.length, offlineCount);
  c.navigator.onLine = true;
  c.window.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(c.store.getState().prefs?.theme, 'dark');
  await c.store.logout();
});

test('store broadcasts exact own revisions without refetch; remote hints reload immediately; no BroadcastChannel still polls', async (t) => {
  const c = await client(t);
  c.requests.length = 0;
  await c.store.saveMethod({ id: 'm', name: 'Fictional card', currency: 'USD', kind: 'bank' });
  assert.equal(c.store.getState().rev, 1);
  assert.deepEqual(c.posted, [1]);
  assert.equal(c.channels[0].name, 'calends:sync:/ledger');
  await c.store.refresh();
  assert.deepEqual(c.requests, ['methods/m', 'rev']);
  c.remote({ theme: 'dark' });
  await c.tick(1000);
  c.channels[0].onmessage!({ data: { rev: c.state.rev! } });
  await settle();
  assert.equal(c.store.getState().prefs?.theme, 'dark');
  assert.equal(c.requests.at(-1), 'state');
  await c.store.logout();
});

test('store degrades to polling when BroadcastChannel is unavailable', async (t) => {
  const c = await client(t, false);
  c.remote({ theme: 'dark' });
  await c.tick(30_000);
  assert.equal(c.store.getState().prefs?.theme, 'dark');
  await c.store.logout();
});

test('store discards a response overlapping a local write and retries; recent preferences eventually follow remote values', async (t) => {
  const c = await client(t);
  c.remote({ theme: 'dark' });
  let complete!: (response: Response) => void;
  const stale = Response.json(c.state);
  c.delayState(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const refreshing = c.store.refresh();
  await settle();
  await c.store.saveMethod({ id: 'm', name: 'Local card', currency: 'USD', kind: 'bank' });
  complete(stale);
  await refreshing;
  assert.equal(c.store.getState().methods[0].name, 'Local card');
  await c.tick(1000);
  assert.equal(c.store.getState().prefs?.theme, 'dark');
  c.store.writePref('list-view', 'grid');
  await c.tick(400);
  c.remote({ 'list-view': 'table', theme: 'light' });
  await c.tick(1000);
  await c.store.refresh();
  assert.equal(c.store.usePref('list-view', 'grid')[0], 'grid');
  assert.equal(c.store.getState().prefs?.theme, 'light');
  await c.tick(5000);
  assert.equal(c.store.usePref('list-view', 'grid')[0], 'table');
  await c.store.logout();
});

test('401 clears private state/cache and failed optimistic writes cannot restore it', async (t) => {
  const c = await client(t);
  c.expire();
  await assert.rejects(() => c.store.saveMethod({ id: 'm', name: 'Local card', currency: 'USD', kind: 'bank' }));
  assert.equal(c.store.getState(), undefined);
  assert.equal(c.values.has('ledger:state:v1:/ledger'), false);
  const count = c.requests.length;
  await c.tick(90_000);
  assert.equal(c.requests.length, count);
});

test('#65: a rejected session at the root or login never publishes a cached account or starts polling', async (t) => {
  const c = await client(t, true, false);
  c.values.set('ledger:state:v1:/ledger', JSON.stringify(c.state));
  const phases: string[] = [];
  const unsubscribe = c.store.onStoreChange(() => phases.push(c.store.useStore().phase));
  c.expire();
  await c.store.boot({ waitForSession: true });
  unsubscribe();
  assert.deepEqual(phases, ['login']);
  assert.equal(c.store.currentState(), undefined);
  assert.equal(c.values.has('ledger:state:v1:/ledger'), false);
  await c.tick(90_000);
  assert.deepEqual(c.requests, ['state']);
});

test('a redirect waits for the signed-in ledger and uses the cached one only on network failure', async (t) => {
  const c = await client(t, true, false);
  const cached = { ...c.state, rev: 9 };
  c.values.set('ledger:state:v1:/ledger', JSON.stringify(cached));
  let complete!: (response: Response) => void;
  c.delayState(() => new Promise((resolve) => (complete = resolve)));
  const pending = c.store.boot({ waitForSession: true });
  await settle();
  assert.equal(c.store.currentState(), undefined);
  complete(Response.json(c.state));
  await pending;
  assert.equal(c.store.useStore().phase, 'ready');
  assert.equal(c.store.currentState()?.rev, c.state.rev);
  await c.store.logout();
  c.values.set('ledger:state:v1:/ledger', JSON.stringify(cached));
  c.store.set({ phase: 'loading' });
  c.delayState(async () => {
    throw new TypeError('offline');
  });
  await c.store.boot({ waitForSession: true });
  assert.equal(c.store.useStore().phase, 'offline');
  assert.equal(c.store.currentState()?.rev, cached.rev);
});

test('session expiry on a revision check and sign-out remove just the installed ledger data caches', async (t) => {
  const c = await client(t);
  c.expire();
  await c.store.refresh();
  assert.equal(c.store.useStore().phase, 'login');
  const keep = ['calends:/ledger/:shell-v6', 'calends:/:data-v6', 'calends:/ledger/sub/:data-v6'];
  assert.deepEqual([...c.caches], keep);
  c.caches.add('calends:/ledger/:data-v7');
  await c.store.logout();
  assert.deepEqual([...c.caches], keep);
});

test('公开页没有认证 state 时，主题偏好快照立即更新且不发送同步写入', async (t) => {
  const c = await client(t, true, false);
  assert.equal(c.store.usePref('theme', 'system')[0], 'system');
  const snapshot = c.prefSnapshots.at(-1)!;
  c.store.writePref('theme', 'dark');
  assert.equal(snapshot.value, 'dark');
  assert.equal(c.store.usePref('theme', 'system')[0], 'dark');
  c.store.writePref('theme', null);
  assert.equal(snapshot.value, null);
  assert.equal(c.store.usePref('theme', 'system')[0], 'system');
  await c.tick(1_000);
  assert.deepEqual(c.requests, []);
});

test('改界面偏好只换偏好，不换账本对象，依赖账本的派生计算不失效', async (t) => {
  const c = await client(t);
  const before = c.store.getState();
  const snapshot = (c.store.usePref('list-view', 'grid'), c.prefSnapshots.at(-1)!);
  c.store.writePref('list-view', 'table');
  assert.equal(c.store.getState(), before, '账本对象引用不变');
  assert.equal(snapshot.value, 'table', '偏好订阅者拿到新值');
  assert.equal(c.store.getState().prefs?.['list-view'], 'table');
  await c.tick(400);
  assert.ok(c.requests.includes('prefs'), '偏好照常同步到服务端');
  await c.store.logout();
});

test('成功响应却不是 JSON 时报错，不当作空结果；读不到账本时不进入空账本', async (t) => {
  const c = await client(t, true, false);
  // 坏缓存：不是账本形状，丢弃而不是显示成空账本
  c.values.set('ledger:state:v1:/ledger', JSON.stringify({ hello: 1 }));
  c.delayState(async () => new Response('<!doctype html><title>proxy</title>', { status: 200, headers: { 'content-type': 'text/html' } }));
  await c.store.boot();
  assert.equal(c.store.useStore().phase, 'offline');
  assert.equal(c.store.useStore().state, undefined);
  assert.equal(c.values.has('ledger:state:v1:/ledger'), false);
  // 200 但正文是 JSON 却不是账本（例如 {}）同样不能进入空账本
  c.delayState(async () => Response.json({}));
  await c.store.boot();
  assert.equal(c.store.useStore().state, undefined);
  // 空正文（204）仍然算成功
  c.delayWrite(async () => new Response(null, { status: 204 }));
  await c.store.boot();
  assert.equal(c.store.useStore().phase, 'ready');
  await assert.doesNotReject(() => c.store.api('/api/prefs', { method: 'PATCH', body: '{}' }));
  c.delayWrite(async () => new Response('<html>', { status: 200 }));
  await assert.rejects(() => c.store.api('/api/prefs', { method: 'PATCH', body: '{}' }));
  await c.store.logout();
});

test('一笔写入失败回滚后，强制拉取服务端快照，不丢掉期间另一笔已成功的写入', async (t) => {
  const c = await client(t);
  let fail!: (response: Response) => void;
  c.delayWrite(() => new Promise((resolve) => (fail = resolve)));
  const first = c.store.saveMethod({ id: 'a', name: 'Fails', currency: 'USD', kind: 'bank' });
  await settle();
  await c.store.saveMethod({ id: 'b', name: 'Succeeds', currency: 'USD', kind: 'bank' });
  fail(Response.json({ error: 'boom' }, { status: 500 }));
  await assert.rejects(first);
  await c.tick(1000);
  await c.tick(1000);
  assert.deepEqual(
    c.store.getState().methods.map((m: { id: string }) => m.id),
    ['b'],
  );
  await c.store.logout();
});

test('mergeEdits：表单打开期间那一项在别处被删，不把它写回来', async () => {
  const { mergeEdits } = await import('../app/src/store.ts');
  const a = { id: 'x', name: 'A' };
  assert.throws(() => mergeEdits(a, { ...a, name: 'B' }, undefined));
  assert.deepEqual(mergeEdits(a, { ...a, name: 'B' }, { id: 'x', name: 'A', extra: 1 } as typeof a), { id: 'x', name: 'B', extra: 1 });
});

test('登录失效与退出登录统一清掉本机私有数据：账本缓存、助手会话、编辑草稿', async (t) => {
  const c = await client(t);
  const keys = ['ledger:state:v1:/ledger', 'calends.assistant:/ledger', 'ledger:draft:new:/ledger', 'ledger:draft:abc:/ledger'];
  const others = ['ledger:draft:new', 'ledger:locale:/ledger', 'ledger:theme:/ledger'];
  for (const k of [...keys, ...others]) c.values.set(k, '{}');
  // 让假 localStorage 支持遍历
  Object.assign(globalThis.localStorage, {
    get length() {
      return c.values.size;
    },
    key: (i: number) => [...c.values.keys()][i] ?? null,
  });
  c.expire();
  await assert.rejects(() => c.store.saveMethod({ id: 'm', name: 'Local card', currency: 'USD', kind: 'bank' }));
  for (const k of keys) assert.equal(c.values.has(k), false, k);
  for (const k of others) assert.equal(c.values.has(k), true, k);
});

test('boot 后 syncFx 发现汇率过期（如 FALLBACK_FX）时先调 fx/refresh 再跑 fx/backfill，20 小时内不重复刷新', async (t) => {
  const c = await client(t, true, false);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  await c.store.boot();
  await c.store.syncFx();
  assert.deepEqual(c.requests, ['state', 'fx/refresh', 'fx/backfill', 'state']);
  assert.equal(c.store.getState().fx.rates.CNY, 7.25);
  assert.equal(c.store.getState().rev, c.state.rev);

  c.requests.length = 0;
  await c.store.syncFx();
  assert.deepEqual(c.requests, ['fx/backfill']);
  await c.store.logout();
});

test('syncFx 遇到 fx 缺失或 fx/refresh 502 失败时仍继续执行 fx/backfill 且不抛错', async (t) => {
  const c = await client(t, true, false);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  delete (c.state as Partial<AppState>).fx;
  c.delayFxRefresh(async () => Response.json({ error: 'fx error' }, { status: 502 }));
  await c.store.boot();
  await assert.doesNotReject(() => c.store.syncFx());
  assert.deepEqual(c.requests, ['state', 'fx/refresh', 'fx/backfill']);
  await c.store.logout();
});

test('后台 syncFx 延迟返回的旧汇率不会覆盖期间手动刷新写入的较新汇率', async (t) => {
  const c = await client(t, true, false);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  let resolveSlow!: (r: Response) => void;
  c.delayFxRefresh(() => new Promise((resolve) => (resolveSlow = resolve)));
  await c.store.boot();
  const pendingSync = c.store.syncFx();
  await settle();
  // 期间手动刷新获得更新的时间戳与汇率
  c.state.fx = { base: 'USD', fetchedAt: '2026-12-31T04:05:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.33 } };
  c.store.patchState((s) => ({ ...s, fx: c.state.fx }));
  // 后台旧请求此时才返回
  resolveSlow(Response.json({ base: 'USD', fetchedAt: '2026-12-31T03:59:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.11 } }));
  await pendingSync;
  assert.equal(c.store.getState().fx.rates.CNY, 7.33);
  assert.equal(c.store.getState().fx.fetchedAt, '2026-12-31T04:05:00.000Z');
  await c.store.logout();
});

test('手动 refreshFx 延迟返回的旧汇率不会覆盖 store 中已有的较新汇率', async (t) => {
  const c = await client(t, true, false);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  c.state.fx = { base: 'USD', fetchedAt: '2026-12-31T03:30:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.2 } };
  await c.store.boot();
  await c.store.syncFx();
  assert.equal(c.requests.includes('fx/refresh'), false);

  let delayCalled = false;
  let manualDone = false;
  let resolveSlow!: (r: Response) => void;
  c.delayFxRefresh(() => {
    delayCalled = true;
    return new Promise((resolve) => (resolveSlow = resolve));
  });
  const pendingManual = c.store.refreshFx().then(() => {
    manualDone = true;
  });
  await settle();
  assert.equal(delayCalled, true);
  assert.equal(manualDone, false);

  c.state.fx = { base: 'USD', fetchedAt: '2026-12-31T04:05:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.33 } };
  c.store.patchState((s) => ({ ...s, fx: c.state.fx }));
  resolveSlow(Response.json({ base: 'USD', fetchedAt: '2026-12-31T03:59:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.11 } }));
  await pendingManual;
  assert.equal(c.store.getState().fx.rates.CNY, 7.33);
  assert.equal(c.store.getState().fx.fetchedAt, '2026-12-31T04:05:00.000Z');
  await c.store.logout();
});

test('syncFx 多批回填携带 tried 越过无改善批次，untried 为 0 时停止', async (t) => {
  const c = await client(t, true, false);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  c.state.fx = { base: 'USD', fetchedAt: '2026-12-31T03:30:00.000Z', rates: { ...c.state.fx.rates, CNY: 7.2 } };
  await c.store.boot();
  await c.store.syncFx();
  c.backfillBodies.length = 0;
  let call = 0;
  c.mockFxBackfill(async () => {
    if (++call === 1) return Response.json({ filled: 0, remaining: 25, untried: 1, tried: ['2026-06-15'] });
    return Response.json({ filled: 1, remaining: 24, untried: 0, tried: ['2026-05-22'] });
  });
  await c.store.syncFx();
  assert.equal(call, 2);
  assert.deepEqual(c.backfillBodies, [undefined, { tried: ['2026-06-15'] }]);
  await c.store.logout();
});
