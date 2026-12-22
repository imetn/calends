import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function sw(root: string) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const deleted: string[] = [];
  const precached: string[][] = [];
  const pending: Promise<unknown>[] = [];
  let response: Promise<Response> | undefined;
  const keys = ['calends:/:shell-v6', 'calends:/:data-v6', 'calends:/claude/:shell-v5', 'calends:/claude/:data-v6', 'unrelated'];
  runInNewContext(readFileSync(new URL('../app/public/sw.js', import.meta.url), 'utf8'), {
    URL,
    Response,
    location: { origin: 'https://demo.example' },
    self: {
      registration: { scope: `https://demo.example${root}` },
      addEventListener: (key: string, handler: (event: unknown) => void) => {
        listeners[key] = handler;
      },
      skipWaiting() {},
      clients: { claim() {} },
    },
    caches: {
      keys: async () => keys,
      delete: async (key: string) => {
        deleted.push(key);
      },
      open: async () => ({
        addAll: async (urls: string[]) => {
          precached.push([...urls]);
        },
        match: async () => undefined,
        put: async () => {},
        delete: async () => {},
      }),
    },
    fetch: async () => new Response('online'),
  });
  const event = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
  };
  return {
    listeners,
    pending,
    deleted,
    precached,
    event,
    getResponse: () => response,
    request(path: string, mode = 'cors') {
      response = undefined;
      listeners.fetch({
        ...event,
        request: { url: `https://demo.example${path}`, method: 'GET', mode },
        respondWith(p: Promise<Response>) {
          response = p;
        },
      });
    },
  };
}

test('子路径 SW 的预缓存、旧缓存清理和 API 请求不跨安装作用域', async () => {
  const worker = sw('/claude/');
  worker.listeners.install(worker.event);
  worker.listeners.activate(worker.event);
  await Promise.all(worker.pending);
  assert.deepEqual(worker.precached[0], ['/claude/', '/claude/manifest.webmanifest', '/claude/icons/icon-192.png']);
  assert.deepEqual(worker.deleted, ['calends:/claude/:shell-v5']);
  worker.request('/api/state');
  assert.equal(worker.getResponse(), undefined);
  worker.request('/claude/api/assistant/chat');
  assert.equal(worker.getResponse(), undefined);
  worker.request('/claude/api/state');
  assert.equal((await worker.getResponse())?.status, 200);
  await Promise.all(worker.pending);
  const root = sw('/');
  root.request('/claude/api/state');
  assert.equal(root.getResponse(), undefined);
  root.request('/claude/list', 'navigate');
  assert.equal(root.getResponse(), undefined);
  for (const page of ['/', '/connect', '/cat/AI', '/login', '/settings/plugins', '/settings/public', '/plugins/demo']) {
    root.request(page, 'navigate');
    assert.ok(root.getResponse(), page);
  }
  worker.request('/claude/settings', 'navigate');
  assert.ok(worker.getResponse());
  worker.request('/claude/settings/plugins', 'navigate');
  assert.ok(worker.getResponse());
});

test('静态文件拿到首页 HTML 时不缓存，缓存里已有的坏内容也不用', async () => {
  const store = new Map<string, Response>();
  const listeners: Record<string, (event: unknown) => void> = {};
  let online: () => Response = () => new Response('');
  runInNewContext(readFileSync(new URL('../app/public/sw.js', import.meta.url), 'utf8'), {
    URL,
    Response,
    location: { origin: 'https://demo.example' },
    self: {
      registration: { scope: 'https://demo.example/' },
      addEventListener: (key: string, handler: (event: unknown) => void) => {
        listeners[key] = handler;
      },
    },
    caches: {
      open: async () => ({
        match: async (req: { url: string }) => store.get(req.url)?.clone(),
        put: async (req: { url: string }, res: Response) => void store.set(req.url, res),
      }),
    },
    fetch: async () => online(),
  });
  const url = 'https://demo.example/assets/index-fict.js';
  const get = async () => {
    const pending: Promise<unknown>[] = [];
    let out: Promise<Response> | undefined;
    listeners.fetch({
      request: { url, method: 'GET', mode: 'cors' },
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      respondWith: (p: Promise<Response>) => {
        out = p;
      },
    });
    const text = await (await out!).text();
    await Promise.all(pending);
    return text;
  };
  const page = () => new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const script = () => new Response('ok()', { headers: { 'content-type': 'text/javascript' } });
  online = page;
  await get();
  assert.equal(store.size, 0);
  store.set(url, page());
  online = script;
  assert.equal(await get(), 'ok()');
  // 好内容进了缓存，之后断网也能用
  online = () => {
    throw new Error('offline');
  };
  assert.equal(await get(), 'ok()');
});
