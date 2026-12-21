import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EgressCircuitBreaker, EgressError, assertSafeHeaders, egressFirstParty, egressPlugin } from '../worker/egress.ts';

interface Call {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: unknown;
  redirect?: string;
}

/** 按地址返回预设响应的 mock fetch，记录每一跳 */
function mockFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), method: init.method, headers: { ...(init.headers as Record<string, string>) }, body: init.body, redirect: init.redirect });
    const route = routes[String(input)];
    if (!route) throw new TypeError(`unexpected fetch ${String(input)}`);
    return route();
  }) as typeof fetch;
  return { fn, calls };
}

const redirect = (status: number, location: string) => () => new Response(null, { status, headers: { location } });
const ok =
  (body = 'ok') =>
  () =>
    new Response(body, { status: 200 });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof EgressError, String(e));
    return e.code;
  }
  return 'resolved';
};

const allowedHosts = ['https://api.example.com', 'cdn.example.com'];

test('插件出站：拒绝私网 IPv4 / IPv6、localhost、云元数据与非 https', async () => {
  const { fn, calls } = mockFetch({});
  for (const url of [
    'http://api.example.com/x',
    'https://127.0.0.1/x',
    'https://10.0.0.8/x',
    'https://192.168.31.1/x',
    'https://172.20.0.1/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://localhost/x',
    'https://nas.local/x',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://[fe80::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://2130706433/x',
    'file:///etc/passwd',
  ])
    assert.equal(
      await code(egressPlugin(url, { allowedHosts: [...allowedHosts, new URL(url.replace('file:', 'https:')).hostname], fetch: fn })),
      'blocked-url',
      url,
    );
  assert.equal(calls.length, 0, '被拦下的地址一次都不发出');
});

test('插件出站：主机精确匹配白名单，自定义端口与地址里的账号密码不放行', async () => {
  const { fn } = mockFetch({ 'https://api.example.com/v1': ok('fine') });
  const res = await egressPlugin('https://api.example.com/v1', { allowedHosts, fetch: fn });
  assert.equal(res.text(), 'fine');
  assert.equal(await code(egressPlugin('https://evil.example.com/v1', { allowedHosts, fetch: fn })), 'host-not-allowed');
  assert.equal(await code(egressPlugin('https://api.example.com.evil.net/v1', { allowedHosts, fetch: fn })), 'host-not-allowed');
  assert.equal(await code(egressPlugin('https://sub.api.example.com/v1', { allowedHosts, fetch: fn })), 'host-not-allowed');
  assert.equal(await code(egressPlugin('https://api.example.com:8443/v1', { allowedHosts, fetch: fn })), 'blocked-url');
  assert.equal(await code(egressPlugin('https://u:p@api.example.com/v1', { allowedHosts, fetch: fn })), 'blocked-url');
});

test('插件出站：请求头名或值带 CR / LF 一律拒绝', async () => {
  const { fn, calls } = mockFetch({ 'https://api.example.com/v1': ok() });
  for (const headers of [{ 'x-a': 'v\r\nHost: evil' }, { 'x-a\r\nx-b': 'v' }, { 'x-a': 'v\nx' }, { 'x-a': 'v\u0000' }])
    assert.equal(await code(egressPlugin('https://api.example.com/v1', { allowedHosts, headers, fetch: fn })), 'bad-header');
  assert.equal(calls.length, 0);
  assert.throws(() => assertSafeHeaders([['x', 'a\rb']]), EgressError);
  assert.doesNotThrow(() => assertSafeHeaders(new Headers({ 'x-a': 'v' })));
});

test('插件出站：公网跳私网、跳白名单外主机与默认的跨主机跳转都拒绝', async () => {
  const { fn } = mockFetch({
    'https://api.example.com/a': redirect(302, 'https://169.254.169.254/latest'),
    'https://api.example.com/b': redirect(301, 'http://api.example.com/plain'),
    'https://api.example.com/c': redirect(302, 'https://evil.example.net/x'),
    'https://api.example.com/d': redirect(302, 'https://cdn.example.com/x'),
    'https://cdn.example.com/x': ok('cdn'),
  });
  assert.equal(await code(egressPlugin('https://api.example.com/a', { allowedHosts, fetch: fn })), 'redirect-blocked');
  assert.equal(await code(egressPlugin('https://api.example.com/b', { allowedHosts, fetch: fn })), 'redirect-blocked');
  assert.equal(await code(egressPlugin('https://api.example.com/c', { allowedHosts, fetch: fn, allowCrossHostRedirect: true })), 'redirect-blocked');
  assert.equal(await code(egressPlugin('https://api.example.com/d', { allowedHosts, fetch: fn })), 'redirect-blocked');
  const res = await egressPlugin('https://api.example.com/d', { allowedHosts, fetch: fn, allowCrossHostRedirect: true });
  assert.equal(res.text(), 'cdn');
  assert.equal(res.redirected, true);
  assert.equal(res.url, 'https://cdn.example.com/x');
});

test('插件出站：跳转超过上限时拒绝', async () => {
  const { fn, calls } = mockFetch({
    'https://api.example.com/1': redirect(302, '/2'),
    'https://api.example.com/2': redirect(302, '/3'),
    'https://api.example.com/3': redirect(302, '/4'),
    'https://api.example.com/4': redirect(302, '/5'),
    'https://api.example.com/5': ok(),
  });
  assert.equal(await code(egressPlugin('https://api.example.com/1', { allowedHosts, fetch: fn })), 'too-many-redirects');
  assert.equal(calls.length, 4, '首跳加 3 次跳转');
  assert.ok(calls.every((c) => c.redirect === 'manual'));
});

test('插件出站：302 把 POST 改成 GET 并丢弃请求体与凭据头，307 保留方法与请求体', async () => {
  const { fn, calls } = mockFetch({
    'https://api.example.com/p302': redirect(302, '/landing'),
    'https://api.example.com/p303': redirect(303, '/landing'),
    'https://api.example.com/p307': redirect(307, '/target'),
    'https://api.example.com/p308': redirect(308, '/target'),
    'https://api.example.com/landing': ok('landing'),
    'https://api.example.com/target': ok('target'),
  });
  const headers = { 'content-type': 'application/json', authorization: 'Bearer fictional', 'x-trace': '1' };
  await egressPlugin('https://api.example.com/p302', { allowedHosts, fetch: fn, method: 'POST', headers, body: '{"a":1}' });
  assert.deepEqual(calls[1], { url: 'https://api.example.com/landing', method: 'GET', headers: { 'x-trace': '1' }, body: null, redirect: 'manual' });
  calls.length = 0;
  await egressPlugin('https://api.example.com/p303', { allowedHosts, fetch: fn, method: 'PUT', headers, body: 'x' });
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].body, null);
  for (const path of ['p307', 'p308']) {
    calls.length = 0;
    const res = await egressPlugin(`https://api.example.com/${path}`, { allowedHosts, fetch: fn, method: 'POST', headers, body: '{"a":1}' });
    assert.equal(res.text(), 'target');
    assert.deepEqual(calls[1], { url: 'https://api.example.com/target', method: 'POST', headers, body: '{"a":1}', redirect: 'manual' });
  }
});

test('插件出站：307 跨主机跳转（已允许）保留方法但只留安全请求头白名单，剥离自定义凭据头', async () => {
  const { fn, calls } = mockFetch({ 'https://api.example.com/x': redirect(307, 'https://cdn.example.com/y'), 'https://cdn.example.com/y': ok() });
  await egressPlugin('https://api.example.com/x', {
    allowedHosts,
    fetch: fn,
    allowCrossHostRedirect: true,
    method: 'POST',
    headers: { authorization: 'Bearer fictional', cookie: 'a=b', 'x-api-key': 'secret', 'x-auth-token': 'tok', accept: 'application/json' },
    body: 'x',
  });
  assert.deepEqual(calls[1].headers, { accept: 'application/json' });
  assert.equal(calls[1].method, 'POST');
});

test('插件出站：拒绝 .lan/.home/.arpa 内网主机与非法 HTTP 方法，熔断器按时间窗过期', async () => {
  const { fn } = mockFetch({});
  for (const u of ['https://router.lan/api', 'https://nas.home/api', 'https://box.home.arpa/api']) {
    assert.equal(await code(egressPlugin(u, { allowedHosts: ['router.lan', 'nas.home', 'box.home.arpa'], fetch: fn })), 'blocked-url', u);
  }
  const b = new EgressCircuitBreaker({ threshold: 2, cooldownMs: 1_000, windowMs: 5_000, now: () => now });
  let now = 0;
  assert.equal(await code(egressPlugin('https://api.example.com/v1', { allowedHosts, method: 'TRACE', fetch: fn, breaker: b })), 'bad-method');
  assert.equal(b.state('api.example.com'), 'closed', '非法方法不计入熔断');
  b.failure('api.example.com');
  now += 10_000; // 超过滑动窗口后旧失败清零，单次新失败不会打开熔断
  b.failure('api.example.com');
  assert.equal(b.state('api.example.com'), 'closed');
});

test('插件出站：响应体超过上限时边读边拒，并取消剩余的流', async () => {
  let pulled = 0;
  let cancelled = false;
  const { fn } = mockFetch({
    'https://api.example.com/stream': () =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled++;
            c.enqueue(new Uint8Array(16 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    'https://api.example.com/declared': () => new Response('x'.repeat(10), { headers: { 'content-length': String(10 * 1024 * 1024) } }),
    'https://api.example.com/small': ok('x'.repeat(100)),
  });
  assert.equal(await code(egressPlugin('https://api.example.com/stream', { allowedHosts, fetch: fn, maxBytes: 64 * 1024 })), 'too-large');
  assert.ok(pulled <= 6, `读到上限就停：${pulled}`);
  assert.equal(cancelled, true);
  assert.equal(await code(egressPlugin('https://api.example.com/declared', { allowedHosts, fetch: fn })), 'too-large');
  assert.equal((await egressPlugin('https://api.example.com/small', { allowedHosts, fetch: fn, maxBytes: 100 })).bytes.length, 100);
});

test('插件出站：超时中止请求', async () => {
  const fn = ((_: string, init: RequestInit) =>
    new Promise((_resolve, reject) =>
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
    )) as unknown as typeof fetch;
  assert.equal(await code(egressPlugin('https://api.example.com/slow', { allowedHosts, fetch: fn, timeoutMs: 20 })), 'timeout');
});

test('熔断器：连续失败达到阈值后打开，冷却后半开放行一次试探，成功即恢复', async () => {
  let now = 1_000;
  const breaker = new EgressCircuitBreaker({ threshold: 2, cooldownMs: 1_000, now: () => now });
  let healthy = false;
  const fn = (async () => {
    if (!healthy) throw new TypeError('connection reset');
    return new Response('ok');
  }) as unknown as typeof fetch;
  const call = () => egressPlugin('https://api.example.com/v1', { allowedHosts, fetch: fn, breaker });
  assert.equal(await code(call()), 'network');
  assert.equal(breaker.state('api.example.com'), 'closed');
  assert.equal(await code(call()), 'network');
  assert.equal(breaker.state('api.example.com'), 'open');
  assert.equal(await code(call()), 'circuit-open', '冷却期内直接拒绝，不发请求');
  now += 1_000;
  assert.equal(breaker.state('api.example.com'), 'half-open');
  // 半开时试探失败：重新打开并重新计时
  assert.equal(await code(call()), 'network');
  assert.equal(breaker.state('api.example.com'), 'open');
  now += 1_000;
  healthy = true;
  assert.equal((await call()).text(), 'ok');
  assert.equal(breaker.state('api.example.com'), 'closed');
  // 5xx 也计入失败；策略拦截不计入
  const five = mockFetch({ 'https://api.example.com/v1': () => new Response('down', { status: 503 }) });
  const b2 = new EgressCircuitBreaker({ threshold: 1, cooldownMs: 1_000, now: () => now });
  assert.equal((await egressPlugin('https://api.example.com/v1', { allowedHosts, fetch: five.fn, breaker: b2 })).status, 503);
  assert.equal(b2.state('api.example.com'), 'open');
  const b3 = new EgressCircuitBreaker({ threshold: 1, now: () => now });
  await code(egressPlugin('https://api.example.com/v1', { allowedHosts, headers: { a: '\n' }, fetch: fn, breaker: b3 }));
  assert.equal(b3.state('api.example.com'), 'closed');
});

test('熔断器：半开时只放行一个试探请求，策略拦截会释放名额', () => {
  let now = 0;
  const b = new EgressCircuitBreaker({ threshold: 1, cooldownMs: 10, now: () => now });
  b.failure('h');
  now = 10;
  assert.equal(b.acquire('h'), true);
  assert.equal(b.acquire('h'), false);
  b.release('h');
  assert.equal(b.acquire('h'), true);
  b.success('h');
  assert.equal(b.state('h'), 'closed');
});

test('一方出站：用户配置的 http、局域网地址与非标端口照常放行，init 原样交给 fetch', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit) => (seen.push({ url: String(url), init }), new Response('ok'))) as typeof fetch;
  try {
    const signal = AbortSignal.timeout(60_000);
    const headers = { authorization: 'Basic eDp5', 'content-type': 'application/json' };
    await egressFirstParty('http://192.168.31.10:5005/webdav/x', { method: 'PUT', headers, body: 'x', signal });
    assert.equal(seen[0].url, 'http://192.168.31.10:5005/webdav/x');
    assert.equal(seen[0].init.headers, headers, '请求头保持调用方给的对象');
    assert.equal(seen[0].init.signal, signal, '调用方的超时不被替换');
    await egressFirstParty('http://ntfy.lan:81', { method: 'POST' });
    assert.ok(seen[1].init.signal instanceof AbortSignal, '没带 signal 时补默认超时');
    await assert.rejects(egressFirstParty('https://hooks.example.test', { headers: { 'x-a': 'v\r\nx-b: c' } }), /invalid header/);
    assert.equal(seen.length, 2, '换行注入的请求不发出');
  } finally {
    globalThis.fetch = real;
  }
});
