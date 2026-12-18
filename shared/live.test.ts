// 实时提醒（worker/live.ts）：readHead、LiveHub 的 SSE 订阅、广播、排除发起方、bye、取消与断开清理，
// 以及 Worker 路由（Docker 声明 live 并挂 /api/sync/v1/live，Cloudflare 都不提供）。只用内存库与虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import type { Env } from '../worker/env.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState } from '../worker/store.ts';
import { createSyncToken, listSyncTokens, revokeSyncToken } from '../worker/sync-auth.ts';
import { LiveHub, dockerLiveHub, readHead } from '../worker/live.ts';
import { parseLiveServerMessage } from './live-protocol.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const hosting = await import('../worker/hosting.ts');
const { runSync, parseSyncRequest } = await import('../worker/sync.ts');
hook.deregister();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hubs: LiveHub[] = [];
afterEach(() => {
  for (const h of hubs.splice(0)) h.closeAll();
  dockerLiveHub.closeAll();
});

async function fresh(extra: Partial<Env> = {}) {
  const env = { DB: openD1(':memory:'), DEV_BYPASS_AUTH: '1', ...extra } as unknown as Env;
  await ensureMigrated(env);
  await loadState(env);
  return env;
}

const putSettings = (env: Env, fields: Record<string, unknown>) =>
  worker.fetch(
    new Request('https://example.test/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) }),
    env,
  );

/** 逐帧读 SSE；读取挂起时不丢数据（超时后下一次接着等同一个 read） */
function reader(res: Response) {
  const r = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ended = false;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const frame = async (ms = 1000): Promise<string | null> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const f = buf.slice(0, i + 2);
        buf = buf.slice(i + 2);
        return f;
      }
      if (ended) return null;
      pending ??= r.read();
      const left = deadline - Date.now();
      const got = await Promise.race([pending, sleep(Math.max(0, left)).then(() => 'timeout' as const)]);
      if (got === 'timeout') throw new Error('timeout');
      pending = null;
      if (got.done) ended = true;
      else buf += dec.decode(got.value, { stream: true });
    }
  };
  const event = async (ms?: number) => {
    const f = await frame(ms);
    if (f === null) return null;
    const ev = f.match(/^event: (.+)$/m)?.[1];
    const data = f.match(/^data: (.+)$/m)?.[1];
    return { raw: f, event: ev, msg: data ? parseLiveServerMessage(JSON.parse(data)) : null };
  };
  /** ms 内没有新帧 */
  const quiet = async (ms = 80) => {
    try {
      const f = await frame(ms);
      return f === null ? 'ended' : f;
    } catch {
      return true;
    }
  };
  return { frame, event, quiet, cancel: () => r.cancel() };
}

/** 绕过所有接口直接写库（触发器照常记账） */
const rawWrite = (env: Env) =>
  env.DB.prepare(`INSERT INTO kv (key, value) VALUES ('people', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(JSON.stringify([{ id: `p${Math.random()}`, name: 'Fictional Person' }]))
    .run();

const subReq = (signal?: AbortSignal) => new Request('https://example.test/api/sync/v1/live', signal ? { signal } : {});

test('readHead：休眠为 null，启用后与 sync cookie 同口径，写入后序号前进，停用后又为 null', async () => {
  const env = await fresh();
  assert.equal(await readHead(env), null);
  const { item } = await createSyncToken(env, 'Fictional App');
  const h1 = await readHead(env);
  assert.ok(h1 && /^[0-9a-f]+$/.test(h1.gen) && Number.isInteger(h1.seq));
  assert.equal((await putSettings(env, { weekStart: 1 })).status, 200);
  const h2 = (await readHead(env))!;
  assert.equal(h2.gen, h1!.gen);
  assert.ok(h2.seq > h1!.seq);
  // 与 POST sync 返回的 cookie 一致
  const reg = await runSync(env, parseSyncRequest({ protocol: 1, reqId: 'r', installId: 'fictional-install', register: true }));
  assert.deepEqual(reg.body.cookie, h2);
  await revokeSyncToken(env, item.id);
  assert.equal(await readHead(env), null);
  // 没迁移出同步表的库
  assert.equal(await readHead({ DB: openD1(':memory:') } as unknown as Env), null);
  // 托管侧经 hosting.ts 拿到同一个函数
  assert.equal(hosting.readHead, readHead);
});

test('LiveHub：SSE 头、hi 原样字节、写入后 changed、未变化不重复、心跳注释', async () => {
  const env = await fresh();
  await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ heartbeatMs: 40, pollMs: 10_000 });
  hubs.push(hub);
  const res = await hub.subscribe(subReq(), env, { tokenId: 't1', installId: 'i1' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.equal(res.headers.get('connection'), 'keep-alive');
  const s = reader(res);
  const head = (await readHead(env))!;
  assert.equal(await s.frame(), `event: hi\ndata: {"t":"hi","v":1,"gen":"${head.gen}","seq":${head.seq},"hb":25}\n\n`);
  assert.equal(hub.size, 1);

  await hub.notifyIfChanged(env);
  assert.equal(await s.frame(), ': ping\n\n', '没变化不发 changed，只有心跳');

  assert.equal((await putSettings(env, { weekStart: 1 })).status, 200);
  await hub.notifyIfChanged(env);
  const next = (await readHead(env))!;
  let f = await s.frame();
  while (f === ': ping\n\n') f = await s.frame();
  assert.equal(f, `event: changed\ndata: {"t":"changed","gen":"${next.gen}","seq":${next.seq}}\n\n`);
  // 再查一次不重复广播
  await Promise.all([hub.notifyIfChanged(env), hub.notifyIfChanged(env)]);
  for (let i = 0; i < 2; i++) assert.equal(await s.frame(), ': ping\n\n');
});

test('LiveHub：excludeInstallId 只跳过发起方；新头超出它拿到的 cookie 时仍提醒它', async () => {
  const env = await fresh();
  await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ heartbeatMs: 60_000, pollMs: 60_000 });
  hubs.push(hub);
  const a = reader(await hub.subscribe(subReq(), env, { tokenId: 't', installId: 'A' }));
  const b = reader(await hub.subscribe(subReq(), env, { tokenId: 't', installId: 'B' }));
  const web = reader(await hub.subscribe(subReq(), env, { tokenId: 't' }));
  for (const s of [a, b, web]) assert.equal((await s.event())!.event, 'hi');

  await putSettings(env, { weekStart: 1 });
  const h1 = (await readHead(env))!;
  await hub.notifyIfChanged(env, { excludeInstallId: 'A', upTo: h1 });
  assert.equal(await a.quiet(), true, '发起方已从 sync 响应拿到新数据');
  assert.deepEqual((await b.event())!.msg, { t: 'changed', ...h1 });
  assert.deepEqual((await web.event())!.msg, { t: 'changed', ...h1 });

  // 发起方的响应只交付到 h1，之后别处又写了一次：不跳过它
  await putSettings(env, { weekStart: 0 });
  const h2 = (await readHead(env))!;
  await hub.notifyIfChanged(env, { excludeInstallId: 'A', upTo: h1 });
  for (const s of [a, b, web]) assert.deepEqual((await s.event())!.msg, { t: 'changed', ...h2 });

  // 没有排除时全部提醒（网页 REST、MCP、导入、恢复、定时任务）
  await putSettings(env, { weekStart: 1 });
  await hub.notifyIfChanged(env);
  for (const s of [a, b, web]) assert.equal((await s.event())!.event, 'changed');
});

test('LiveHub：取消读取或 signal 中止立即清理，最后一个断开时停掉兜底检查', async () => {
  const env = await fresh();
  await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ heartbeatMs: 60_000, pollMs: 10 });
  hubs.push(hub);
  const s1 = reader(await hub.subscribe(subReq(), env, { tokenId: 't', installId: 'A' }));
  const ac = new AbortController();
  const s2 = reader(await hub.subscribe(subReq(ac.signal), env, { tokenId: 't', installId: 'B' }));
  const ac2 = new AbortController();
  const s3 = reader(await hub.subscribe(subReq(), env, { tokenId: 't', installId: 'C', signal: ac2.signal }));
  assert.equal(hub.size, 3);
  assert.ok((hub as unknown as { poll: unknown }).poll, '有订阅时兜底检查在跑');
  await s1.cancel();
  assert.equal(hub.size, 2);
  ac.abort();
  assert.equal(hub.size, 1);
  await s2.event(); // hi
  assert.equal(await s2.event(), null, '中止后流结束');
  ac2.abort();
  assert.equal(hub.size, 0);
  await s3.event();
  assert.equal(await s3.event(), null);
  assert.equal((hub as unknown as { poll: unknown }).poll, null, '没有订阅时不再查库');
  // 已中止的请求不建立订阅
  const dead = new AbortController();
  dead.abort();
  assert.notEqual((await hub.subscribe(subReq(dead.signal), env)).status, 200);
  assert.equal(hub.size, 0);
});

test('LiveHub：1 秒兜底检查发现不经 notify 的写入；同步停用时全部 bye sync_disabled', async () => {
  const env = await fresh();
  const { item } = await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ heartbeatMs: 60_000, pollMs: 15 });
  hubs.push(hub);
  const s = reader(await hub.subscribe(subReq(), env, { tokenId: item.id, installId: 'A' }));
  await s.event();
  // 直接写库，不调用 notifyIfChanged（模拟以后新增、忘了挂钩的写入路径）
  await rawWrite(env);
  const ev = (await s.event(500))!;
  assert.equal(ev.event, 'changed');
  assert.deepEqual(ev.msg, { t: 'changed', ...(await readHead(env))! });
  await revokeSyncToken(env, item.id);
  assert.deepEqual((await s.event(500))!.raw, 'event: bye\ndata: {"t":"bye","reason":"sync_disabled"}\n\n');
  assert.equal(await s.event(), null);
  assert.equal(hub.size, 0);
  // 休眠时不能订阅
  const r = await hub.subscribe(subReq(), env);
  assert.equal(r.status, 409);
  assert.equal(((await r.json()) as { code: string }).code, 'sync_disabled');
});

test('LiveHub：上限 429；同令牌同安装重连顶替旧连接（bye replaced）；closeByToken 与 closeAll', async () => {
  const env = await fresh();
  await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ max: 2, heartbeatMs: 60_000, pollMs: 60_000 });
  hubs.push(hub);
  const a = reader(await hub.subscribe(subReq(), env, { tokenId: 't1', installId: 'A' }));
  const b = reader(await hub.subscribe(subReq(), env, { tokenId: 't2', installId: 'B' }));
  await a.event();
  await b.event();
  const over = await hub.subscribe(subReq(), env, { tokenId: 't3', installId: 'C' });
  assert.equal(over.status, 429);
  assert.equal(over.headers.get('retry-after'), '30');
  // 别的令牌冒用同一个 installId 不能踢掉别人
  assert.equal((await hub.subscribe(subReq(), env, { tokenId: 't3', installId: 'A' })).status, 429);
  const a2 = reader(await hub.subscribe(subReq(), env, { tokenId: 't1', installId: 'A' }));
  assert.equal((await a.event())!.raw, 'event: bye\ndata: {"t":"bye","reason":"replaced"}\n\n');
  assert.equal(await a.event(), null);
  assert.equal((await a2.event())!.event, 'hi');
  assert.equal(hub.size, 2);

  hub.closeByToken('t1', 'revoked');
  assert.deepEqual((await a2.event())!.msg, { t: 'bye', reason: 'revoked' });
  assert.equal(await a2.event(), null);
  assert.equal(hub.size, 1);
  assert.equal(await b.quiet(), true, '别的令牌不受影响');

  hub.closeAll('gone');
  assert.deepEqual((await b.event())!.msg, { t: 'bye', reason: 'gone' });
  assert.equal(await b.event(), null);
  assert.equal(hub.size, 0);
});

test('LiveHub：鉴权通过后、登记前令牌被吊销，登记后立即 bye revoked，不留长连接', { timeout: 5000 }, async () => {
  const env = await fresh();
  await createSyncToken(env, 'Fictional App');
  const hub = new LiveHub({ heartbeatMs: 60_000, pollMs: 60_000 });
  hubs.push(hub);
  hub.closeByToken('t-race', 'revoked');
  const r = reader(await hub.subscribe(subReq(), env, { tokenId: 't-race', installId: 'A' }));
  assert.equal((await r.event())!.event, 'hi');
  assert.deepEqual((await r.event())!.msg, { t: 'bye', reason: 'revoked' });
  assert.equal(await r.event(), null);
  assert.equal(hub.size, 0);
});

const call = (env: Env, path: string, init: RequestInit & { token?: string } = {}) =>
  worker.fetch(
    new Request(`https://example.test/api/sync/v1/${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    }),
    env,
  );

test('hello：Docker 鉴权且启用时声明 sse live；匿名、休眠与 Cloudflare 都不声明', async () => {
  const docker = await fresh({ RUNTIME: 'node' });
  const anonOff = (await (await call(docker, 'hello')).json()) as Record<string, unknown>;
  assert.equal('live' in anonOff, false);
  const { token } = await createSyncToken(docker, 'Fictional App');
  const authed = (await (await call(docker, 'hello', { token })).json()) as Record<string, unknown>;
  assert.deepEqual(authed.live, { v: 1, transport: 'sse', path: '/api/sync/v1/live' });
  assert.equal(authed.runtime, 'node');
  assert.equal('live' in ((await (await call(docker, 'hello')).json()) as object), false, '匿名 hello 不透露运行方式');
  // 自托管脚本安装同样是 Node
  const installer = await fresh({ RUNTIME: 'installer' });
  const { token: t2 } = await createSyncToken(installer, 'Fictional App');
  assert.equal(((await (await call(installer, 'hello', { token: t2 })).json()) as { live?: { transport: string } }).live?.transport, 'sse');

  const cf = await fresh();
  const { token: t3 } = await createSyncToken(cf, 'Fictional App');
  const cfHello = (await (await call(cf, 'hello', { token: t3 })).json()) as Record<string, unknown>;
  assert.equal(cfHello.runtime, 'cloudflare');
  assert.equal('live' in cfHello, false);
  assert.equal((await call(cf, 'live', { token: t3 })).status, 404, 'Cloudflare Workers 不挂 SSE');

  // 托管接缝：syncHello 传入 live 时鉴权且启用才带上，休眠不带
  const ws = { v: 1 as const, transport: 'ws' as const, path: '/live' };
  assert.deepEqual(((await hosting.syncHello(cf, true, { live: ws })) as { live?: unknown }).live, ws);
  assert.equal('live' in (await hosting.syncHello(cf, false, { live: ws })), false);
  const dormant = await fresh();
  assert.equal('live' in (await hosting.syncHello(dormant, true, { live: ws })), false);
});

test('Docker 路由：/live 鉴权与校验；网页写入提醒所有设备；POST sync 跳过发起方；吊销 bye revoked；停用后 409', async () => {
  const env = await fresh({ RUNTIME: 'node' });
  const { token, item } = await createSyncToken(env, 'Fictional App A');
  const { token: tokenB, item: itemB } = await createSyncToken(env, 'Fictional App B');
  assert.equal((await call(env, 'live')).status, 401);
  assert.equal((await call(env, 'live', { token: 'cal_sync_fictional' })).status, 401);
  assert.equal((await call(env, 'live', { method: 'POST', token })).status, 405);
  assert.equal((await call(env, `live?installId=${'x'.repeat(201)}`, { token })).status, 400);

  const a = reader(await call(env, 'live?installId=install-a', { token }));
  const b = reader(await call(env, 'live?installId=install-b', { token: tokenB }));
  assert.equal((await a.event())!.event, 'hi');
  assert.equal((await b.event())!.event, 'hi');
  assert.equal(dockerLiveHub.size, 2);

  // 网页 REST 写入：两台设备都收到
  assert.equal((await putSettings(env, { weekStart: 1 })).status, 200);
  const h1 = (await readHead(env))!;
  assert.deepEqual((await a.event())!.msg, { t: 'changed', ...h1 });
  assert.deepEqual((await b.event())!.msg, { t: 'changed', ...h1 });

  // 设备 A 经 POST sync 推送：A 不再被提醒，B 收到
  const sync = (body: Record<string, unknown>, t = token) =>
    call(env, 'sync', { method: 'POST', token: t, body: JSON.stringify({ protocol: 1, reqId: 'r', ...body }) });
  const reg = (await (await sync({ installId: 'install-a', register: true })).json()) as { ledgerId: string; drEpoch: string; cookie: unknown };
  const pushed = await sync({
    installId: 'install-a',
    ledgerId: reg.ledgerId,
    drEpoch: reg.drEpoch,
    cookie: reg.cookie,
    mutations: [
      {
        mid: 1,
        op: {
          name: 'create_subscription@1',
          at: { date: '2026-03-10' },
          args: { id: 's1', name: 'Fictional Svc', price: 9.99, currency: 'USD', cycle: { unit: 'month' }, start: '2026-03-10', force: true },
        },
      },
    ],
  });
  assert.equal(pushed.status, 200);
  const h2 = (await readHead(env))!;
  assert.ok(h2.seq > h1.seq);
  assert.deepEqual(((await pushed.json()) as { cookie: unknown }).cookie, h2);
  assert.deepEqual((await b.event())!.msg, { t: 'changed', ...h2 });
  assert.equal(await a.quiet(), true, '发起方不收 changed');

  // 吊销 A 的令牌：A 收到 bye revoked，B 照常
  const del = await worker.fetch(new Request(`https://example.test/api/sync/tokens/${item.id}`, { method: 'DELETE' }), env);
  assert.equal(del.status, 200);
  assert.deepEqual((await a.event())!.msg, { t: 'bye', reason: 'revoked' });
  assert.equal(await a.event(), null);
  assert.equal(dockerLiveHub.size, 1);
  assert.equal(await b.quiet(), true);

  // 吊销最后一个令牌停用同步：其余连接 bye sync_disabled
  await worker.fetch(new Request(`https://example.test/api/sync/tokens/${itemB.id}`, { method: 'DELETE' }), env);
  const bye = (await b.event())!.msg;
  assert.ok(bye?.t === 'bye' && (bye.reason === 'revoked' || bye.reason === 'sync_disabled'));
  assert.equal(await b.event(), null);
  assert.equal(dockerLiveHub.size, 0);
  assert.deepEqual(await listSyncTokens(env), []);

  // 停用后重新签发令牌之前不能订阅；签发后可以（休眠时 409）
  const { token: again } = await createSyncToken(env, 'Fictional App C');
  await env.DB.prepare("UPDATE sync_meta SET value = 'off' WHERE key = 'mode'").run();
  const off = await call(env, 'live', { token: again });
  assert.equal(off.status, 409);
});

test('Docker：定时任务之后也做写后检查', async () => {
  const env = await fresh({ RUNTIME: 'node' });
  const { token } = await createSyncToken(env, 'Fictional App');
  const s = reader(await call(env, 'live', { token }));
  await s.event();
  // 定时任务本身的写入由引擎决定；这里在 scheduled 之前直接改库，验证 scheduled 收尾会检查并广播
  await rawWrite(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.parse('2026-03-10T00:30:00Z'), noRetry() {} } as ScheduledController, env, ctx);
  assert.equal((await s.event(200))!.event, 'changed');
});
