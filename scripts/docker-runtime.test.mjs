// 自托管运行时：起打包后的真实入口，走 HTTP 验证 Worker 在 Node 上的行为（虚构数据、临时目录）。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { createServer as netServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createAssets } from '../docker/assets.mjs';
import { openD1 } from '../docker/d1.mjs';
import { clientIp, proxyTrust } from '../docker/client-ip.mjs';
import { createFront, maxBodyFor } from '../docker/front.mjs';
import { LiveHub } from '../worker/live.ts';

const DB_NAME = join('v3', 'd1', 'miniflare-D1DatabaseObject', '9ba2b04bf514d9facfd57ed57d849e77241a7adc99d1c1545d06688b43d84248.sqlite');
const root = mkdtempSync(join(tmpdir(), 'calends-runtime-'));
const bundle = join(root, 'entrypoint.mjs');
const updaterBundle = join(root, 'updater.mjs');
const dist = join(root, 'dist');

const freePort = () =>
  new Promise((resolve) => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** 原始请求：能带 Host、拿到重复的 Set-Cookie 和未解压的响应体 */
function send(port, { path = '/', method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks), text: () => Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const children = new Set();

async function start(data, env = {}, entry = bundle) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: data, ASSETS_DIR: dist, CALENDS_BOOT_FX_DELAY_MS: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    try {
      if ((await send(port, { path: '/healthz' })).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { port, child, exited, log: () => log };
}

async function stop(run) {
  run.child.kill('SIGTERM');
  return run.exited;
}

const json = (port, path, data, headers = {}) =>
  send(port, {
    path,
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, ...headers },
    body: JSON.stringify(data),
  });

before(() => {
  const built = spawnSync(
    'npx',
    [
      'esbuild',
      'docker/entrypoint.mjs',
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node24',
      `--outfile=${bundle}`,
      '--log-level=error',
      "--banner:js=import{createRequire}from'node:module';const require=createRequire(import.meta.url);",
    ],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, built.stderr);
  const builtUpdater = spawnSync(
    'npx',
    ['esbuild', 'docker/updater.mjs', '--bundle', '--platform=node', '--format=esm', '--target=node24', `--outfile=${updaterBundle}`, '--log-level=error'],
    { encoding: 'utf8' },
  );
  assert.equal(builtUpdater.status, 0, builtUpdater.stderr);
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), `<!doctype html><title>calends</title>${'<!-- x -->'.repeat(300)}`);
  writeFileSync(join(dist, 'assets', 'app-abc123.js'), `console.log(1);${' '.repeat(3000)}`);
  writeFileSync(join(dist, 'assets', 'sql-abc123.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  writeFileSync(join(dist, 'manifest.webmanifest'), '{"name":"calends"}');
});
after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

test('D1 垫片：与 D1 相同的返回形状、参数校验和整批回滚', async () => {
  const db = openD1(join(root, 'shape.sqlite'));
  await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE)').run();
  const inserted = await db.prepare('INSERT INTO t (v) VALUES (?1)').bind('a').run();
  assert.equal(inserted.meta.changes, 1);
  assert.equal(inserted.meta.last_row_id, 1);
  const returned = await db.prepare('INSERT INTO t (v) VALUES (?1) RETURNING id').bind('b').run();
  assert.deepEqual(returned.results, [{ id: 2 }]);
  assert.equal(returned.meta.changes, 1);
  const noop = await db.prepare('UPDATE t SET v = ?1 WHERE id = 99').bind('x').run();
  assert.equal(noop.meta.changes, 0);

  const row = await db.prepare('SELECT * FROM t WHERE id = ?1').bind(1).first();
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.equal(await db.prepare('SELECT v FROM t WHERE id = ?1').bind(1).first('v'), 'a');
  assert.equal(await db.prepare('SELECT v FROM t WHERE id = 99').first(), null);
  await assert.rejects(db.prepare('SELECT v FROM t').first('missing'), /no such column/);
  assert.throws(() => db.prepare('SELECT ?1').bind(undefined), /D1_TYPE_ERROR/);
  await assert.rejects(db.prepare('INSERT INTO t (id, v) VALUES (?1, ?2)').bind(9).run(), /Wrong number of parameter bindings/, '少传参数不能写成 NULL');
  await assert.rejects(db.prepare('SELECT ?').all(), /Wrong number/);
  assert.deepEqual((await db.prepare("SELECT '?' AS q").all()).results, [{ q: '?' }], '字面量里的问号不是参数');
  assert.deepEqual((await db.prepare("-- writer's rev?\nSELECT 1 AS n").all()).results, [{ n: 1 }], '注释里的问号也不是参数');
  assert.deepEqual((await db.prepare('SELECT ?1 AS b').bind(true).all()).results, [{ b: 1 }]);

  const stmt = db.prepare('INSERT INTO t (v) VALUES (?1)');
  await assert.rejects(db.batch([stmt.bind('c'), stmt.bind('a')]), /UNIQUE/);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM t').first()).n, 2, '失败的批次不能留下前面的写入');
  const [ins, sel] = await db.batch([stmt.bind('d'), db.prepare('SELECT count(*) AS n FROM t')]);
  assert.equal(ins.meta.changes, 1);
  assert.deepEqual(sel.results, [{ n: 3 }]);
  db.close();
});

test('HTTP 层：访客 IP 不能自报，超大请求被拒绝，重复 Set-Cookie 不合并', async (t) => {
  const seen = [];
  const front = createFront({
    handle: async (req) => {
      seen.push({ url: req.url, ip: req.headers.get('cf-connecting-ip'), body: await req.text() });
      const headers = new Headers({ 'content-type': 'text/plain' });
      headers.append('set-cookie', 'a=1');
      headers.append('set-cookie', 'b=2');
      return new Response('ok', { headers });
    },
    healthy: () => false,
    maxBody: () => 16,
  }).listen(0, '127.0.0.1');
  t.after(() => front.close());
  await new Promise((r) => front.once('listening', r));
  const { port } = front.address();

  const res = await send(port, {
    path: '//evil.example/x?y=1',
    method: 'POST',
    headers: { host: 'calends.example', 'cf-connecting-ip': '6.6.6.6' },
    body: 'hello',
  });
  assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(seen[0].url, 'http://calends.example//evil.example/x?y=1');
  assert.equal(seen[0].ip, '127.0.0.1');
  assert.equal(seen[0].body, 'hello');
  assert.equal((await send(port, { method: 'POST', body: 'x'.repeat(17), headers: { 'content-length': '17' } })).status, 413);
  for (const path of ['/api/login', '/calends/api/login', '/api/auth/setup', '/api/auth/passkey/login']) {
    assert.equal(maxBodyFor(path), 64 * 1024, `${path} 未鉴权就读请求体，上限必须小`);
  }
  assert.equal(maxBodyFor('/calends/api/backup'), 20 * 1024 * 1024);
  assert.equal(maxBodyFor('/api/assistant/chat'), 20 * 1024 * 1024, '带图的助手对话会超过默认上限');
  assert.equal(maxBodyFor('/api/sync/v1/assistant/chat'), 20 * 1024 * 1024, 'App 走自部署助手对话同样放宽到 20 MB');
  assert.equal(maxBodyFor('/calends/api/sync/v1/assistant/chat'), 20 * 1024 * 1024);
  assert.equal(maxBodyFor('/calends/api/files'), 11 * 1024 * 1024, '单个文件 10 MB 要能上传');
  assert.equal(maxBodyFor(`/api/files/blob/${'a'.repeat(64)}`), 11 * 1024 * 1024);
  assert.equal(maxBodyFor('/api/files/abc/thumb'), 4 * 1024 * 1024);
  assert.equal(maxBodyFor(`/api/files/in/${'b'.repeat(64)}`), 11 * 1024 * 1024, 'MCP 上传链接要能传 10 MB');
  assert.equal(maxBodyFor('/api/files/bundle-receipt'), 11 * 1024 * 1024, '打包收款一图多绑要能传 10 MB');
  assert.equal(maxBodyFor('/calends/api/files/bundle-receipt'), 11 * 1024 * 1024);
  assert.equal(maxBodyFor('/api/files/bundle-receipt/x'), 4 * 1024 * 1024);
  assert.equal(maxBodyFor('/calends/mcp'), 15 * 1024 * 1024, 'MCP 内联 base64 的 10 MB 文件要放得下');
  assert.equal((await send(port, { path: '/healthz' })).status, 503, '数据库不可用时健康检查要失败');
});

test('HTTP 层：不读请求体就响应，连接仍可复用；对方断开时通知 Worker', async (t) => {
  let aborted;
  const signalled = new Promise((resolve) => (aborted = resolve));
  const front = createFront({
    handle: async (req) => {
      if (new URL(req.url).pathname === '/slow') {
        req.signal.addEventListener('abort', () => aborted(true));
        return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('data: 1\n\n')) }), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('nope', { status: 401 });
    },
    healthy: () => true,
    maxBody: () => 8 * 1024 * 1024,
  }).listen(0, '127.0.0.1');
  t.after(() => {
    front.closeAllConnections();
    front.close();
  });
  await new Promise((r) => front.once('listening', r));
  const { port } = front.address();

  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const viaAgent = (options, body) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, agent, ...options }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.setTimeout(3000, () => req.destroy(new Error('连接被未读完的请求体卡住')));
      req.on('error', reject);
      req.end(body);
    });
  assert.equal(await viaAgent({ method: 'POST', path: '/', headers: { 'content-length': 900_000 } }, Buffer.alloc(900_000)), 401);
  assert.equal(await viaAgent({ path: '/' }), 401, '同一连接的下一个请求要有响应');

  const slow = request({ host: '127.0.0.1', port, path: '/slow' }, () => slow.destroy());
  slow.on('error', () => {});
  slow.end();
  assert.equal(await signalled, true);
});

/** 打开一条 SSE，逐帧读；返回 { frame, close } */
function openSse(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let buf = '';
      const waiters = [];
      let ended = false;
      const flush = () => {
        for (let i = buf.indexOf('\n\n'); i >= 0 && waiters.length; i = buf.indexOf('\n\n')) {
          waiters.shift().resolve(buf.slice(0, i + 2));
          buf = buf.slice(i + 2);
        }
        if (ended) waiters.splice(0).forEach((w) => w.resolve(null));
      };
      res.setEncoding('utf8');
      res.on('data', (c) => ((buf += c), flush()));
      res.on('end', () => ((ended = true), flush()));
      res.on('close', () => ((ended = true), flush()));
      resolve({
        status: res.statusCode,
        headers: res.headers,
        frame: (ms = 3000) =>
          new Promise((ok, fail) => {
            const t = setTimeout(() => fail(new Error('SSE 超时')), ms);
            waiters.push({ resolve: (v) => (clearTimeout(t), ok(v)) });
            flush();
          }),
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('HTTP 层：SSE 不压缩、逐条送达；客户端断开时订阅立即清理', async (t) => {
  const hub = new LiveHub({ heartbeatMs: 60_000, pollMs: 60_000 });
  const env = {
    DB: {
      prepare: () => ({ first: async () => ({ gen: 'fictional-gen', mode: 'tokens', seq: 7 }) }),
    },
  };
  const front = createFront({ handle: (req) => hub.subscribe(req, env, { tokenId: 't', installId: 'A' }), healthy: () => true }).listen(0, '127.0.0.1');
  t.after(() => {
    hub.closeAll();
    front.closeAllConnections();
    front.close();
  });
  await new Promise((r) => front.once('listening', r));
  const { port } = front.address();
  const s = await openSse(port, '/api/sync/v1/live', { 'accept-encoding': 'gzip' });
  assert.equal(s.status, 200);
  assert.equal(s.headers['content-encoding'], undefined, 'SSE 不能被压缩缓冲');
  assert.equal(s.headers['x-accel-buffering'], 'no');
  assert.equal(await s.frame(), 'event: hi\ndata: {"t":"hi","v":1,"gen":"fictional-gen","seq":7,"hb":25}\n\n');
  assert.equal(hub.size, 1);
  s.close();
  for (let i = 0; i < 50 && hub.size; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(hub.size, 0, '断开后不留订阅');
});

test('F22 端到端：同一卷恢复两次，旧设备作废，同序号旧游标仍全量拉取新账本', async () => {
  const snapshot = join(root, 'f22-snapshot');
  const env = { HOST: '127.0.0.1', SETUP_TOKEN: 'fictional-token', CALENDS_TELEMETRY: '0' };
  const original = await start(snapshot, env);
  const setup = await json(original.port, '/api/auth/setup', { setupToken: env.SETUP_TOKEN, password: 'fictional-password-1' });
  assert.equal(setup.status, 200);
  const cookie = setup.headers['set-cookie'][0].split(';')[0];
  const issued = await json(original.port, '/api/sync/tokens', { name: 'Fixture' }, { cookie });
  assert.equal(issued.status, 200);
  const auth = { authorization: `Bearer ${JSON.parse(issued.text()).token}` };
  let n = 0;
  const pull = async (port, installId, extra) => {
    const res = await json(
      port,
      '/api/sync/v1/sync',
      { protocol: 1, reqId: 'f22-' + ++n, installId, ledgerId: null, cookie: null, register: true, ...extra },
      auth,
    );
    assert.equal(res.status, 200, res.text());
    return JSON.parse(res.text());
  };
  const first = await pull(original.port, 'old');
  assert.equal(await stop(original), 0);

  // Only copy the stopped fictional volume. Both branches must start at exactly the same head.
  let previous;
  for (const id of ['branch-a', 'branch-b']) {
    const data = join(root, id);
    cpSync(snapshot, data, { recursive: true });
    const recovery = spawnSync(process.execPath, [bundle, '--after-volume-restore'], {
      env: { PATH: process.env.PATH, DATA_DIR: data },
      timeout: 15000,
      encoding: 'utf8',
    });
    assert.equal(recovery.status, 0, recovery.stderr);
    const run = await start(data, env);
    try {
      const retired = await pull(run.port, 'old', { register: false, drEpoch: first.drEpoch, ledgerId: first.ledgerId, cookie: first.cookie });
      assert.ok(retired.gone);
      assert.notEqual(retired.drEpoch, first.drEpoch);
      const sub = {
        id,
        name: id,
        price: 9,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        category: 'Test',
        start: '2026-01-01',
        tags: [],
        status: 'active',
      };
      const write = await json(run.port, '/api/subscriptions/batch', { subscriptions: [sub] }, { cookie });
      assert.equal(write.status, 200, write.text());
      const current = await pull(run.port, id, { cookie: previous ?? null });
      assert.equal(current.full, true);
      assert.notEqual(current.cookie.gen, first.cookie.gen);
      assert.deepEqual(
        current.objects.filter(([key]) => key.startsWith('sub/')).map(([key]) => key),
        ['sub/' + id],
      );
      if (previous) {
        assert.equal(current.cookie.seq, previous.seq);
        assert.notEqual(current.cookie.gen, previous.gen);
      }
      previous = current.cookie;
    } finally {
      await stop(run);
    }
  }
});

test('运行时：Docker 的 hello 声明 SSE 实时提醒，网页写入推送 changed，停止时关掉长连接干净退出', async () => {
  const data = join(root, 'live');
  const run = await start(data, { SETUP_TOKEN: 'fictional-token' });
  const setup = await json(run.port, '/api/auth/setup', { setupToken: 'fictional-token', password: 'fictional-password-1' });
  assert.equal(setup.status, 200, setup.text());
  const cookie = setup.headers['set-cookie'][0].split(';')[0];
  const issued = await json(run.port, '/api/sync/tokens', { name: 'Fictional App' }, { cookie });
  assert.equal(issued.status, 200, issued.text());
  const { token } = JSON.parse(issued.text());
  const auth = { authorization: `Bearer ${token}` };
  const hello = JSON.parse((await send(run.port, { path: '/api/sync/v1/hello', headers: auth })).text());
  assert.deepEqual(hello.live, { v: 1, transport: 'sse', path: '/api/sync/v1/live' });

  const s = await openSse(run.port, '/api/sync/v1/live?installId=fictional-install', { ...auth, 'accept-encoding': 'gzip' });
  assert.equal(s.status, 200);
  assert.equal(s.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(s.headers['content-encoding'], undefined);
  const hi = JSON.parse((await s.frame()).match(/^data: (.+)$/m)[1]);
  assert.equal(hi.t, 'hi');
  assert.equal(hi.hb, 25);

  const put = await send(run.port, {
    path: '/api/settings',
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${run.port}`, host: `127.0.0.1:${run.port}`, cookie },
    body: JSON.stringify({ weekStart: 1 }),
  });
  assert.equal(put.status, 200, put.text());
  const changed = JSON.parse((await s.frame()).match(/^data: (.+)$/m)[1]);
  assert.equal(changed.t, 'changed');
  assert.equal(changed.gen, hi.gen);
  assert.ok(changed.seq > hi.seq);

  const began = Date.now();
  assert.equal(await stop(run), 0, run.log());
  assert.ok(Date.now() - began < 4000, '长连接不能拖住停止');
  assert.equal(await s.frame(), null, '停止时服务器结束 SSE');
});

test('运行时：设置密码、登录、读写账本，重启后数据还在，停止时干净退出', async () => {
  const data = join(root, 'ledger');
  let run = await start(data, { SETUP_TOKEN: 'fictional-token', TZ: 'Asia/Shanghai' });
  assert.match(run.log(), /fictional-token/);
  const status = JSON.parse((await send(run.port, { path: '/api/auth/status' })).text());
  assert.equal(status.needsSetup, true);

  const setup = await json(run.port, '/api/auth/setup', { setupToken: 'fictional-token', password: 'fictional-password-1' });
  assert.equal(setup.status, 200, setup.text());
  const cookie = setup.headers['set-cookie'][0].split(';')[0];
  assert.match(cookie, /^sid=/);
  assert.equal((await send(run.port, { path: '/api/state' })).status, 401, '没有登录不能读账本');

  // 运行方式只给登录后看；没有标记的 Node 安装报 node，设置页只给文档不给命令
  assert.equal((await send(run.port, { path: '/api/runtime' })).status, 401);
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.deepEqual(JSON.parse((await send(run.port, { path: '/api/runtime', headers: { cookie } })).text()), { runtime: 'node', version: pkgVersion });

  const state = await send(run.port, { path: '/api/state', headers: { cookie } });
  assert.equal(state.status, 200, state.text());
  const { rev } = JSON.parse(state.text());
  const backup = JSON.parse((await send(run.port, { path: '/api/backup', headers: { cookie } })).text());
  backup.subscriptions = [
    {
      id: 'fictional-sub',
      name: '虚构订阅',
      category: '虚构',
      tags: [],
      price: 10,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-31',
      status: 'active',
      icon: '📅',
      payments: [],
    },
  ];
  const restored = await json(run.port, '/api/backup', backup, { cookie });
  assert.equal(restored.status, 200, restored.text());
  assert.ok(JSON.parse(restored.text()).state.rev > rev);

  const code = await stop(run);
  assert.equal(code, 0, run.log());
  assert.ok(existsSync(join(data, DB_NAME)), '数据文件要留在与旧版相同的位置');
  run = await start(data, { SETUP_TOKEN: 'fictional-token' });
  const after = JSON.parse((await send(run.port, { path: '/api/state', headers: { cookie } })).text());
  assert.deepEqual(
    after.subscriptions.map((s) => s.name),
    ['虚构订阅'],
  );
  assert.equal(await stop(run), 0);
});

test('运行时：静态资源的缓存、压缩与单页回退', async () => {
  const run = await start(join(root, 'assets-data'), { SETUP_TOKEN: 'fictional-token' });
  const asset = await send(run.port, { path: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(asset.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(asset.raw).toString(), /^console\.log\(1\);/);
  assert.equal((await send(run.port, { path: '/assets/app-abc123.js' })).headers['content-encoding'], undefined);

  const page = await send(run.port, { path: '/overview' });
  assert.equal(page.status, 200);
  assert.match(page.text(), /<title>calends/);
  assert.equal(page.headers['cache-control'], 'public, max-age=0, must-revalidate');
  assert.equal((await send(run.port, { path: '/overview', headers: { 'if-none-match': page.headers.etag } })).status, 304);
  assert.match((await send(run.port, { path: '/../../etc/passwd' })).text(), /<title>calends/, '路径穿越只能落到单页回退');
  const head = await send(run.port, { path: '/manifest.webmanifest', method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.raw.length, 0);
  const cdn = await send(run.port, { path: '/cdn-cgi/local/scheduled?cron=x', headers: { host: 'localhost' } });
  assert.match(cdn.text(), /<title>calends/, '没有 Miniflare 之后，外部不存在触发定时任务的入口');
  assert.equal(await stop(run), 0);
});

test('运行时：WASM 资源使用正确类型，可直接流式实例化', async () => {
  const run = await start(join(root, 'wasm-data'), { SETUP_TOKEN: 'fictional-token' });
  try {
    const response = await fetch(`http://127.0.0.1:${run.port}/assets/sql-abc123.wasm`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/wasm');
    const { instance } = await WebAssembly.instantiateStreaming(response);
    assert.ok(instance instanceof WebAssembly.Instance);
  } finally {
    await stop(run);
  }
});

test('运行时：BASE_PATH 的写法不规范也能启动', async () => {
  for (const base of ['calends', '/calends/']) {
    const run = await start(join(root, `base-${base.replaceAll('/', '')}`), { SETUP_TOKEN: 'fictional-token', BASE_PATH: base });
    assert.equal(run.child.exitCode, null, run.log());
    assert.equal((await send(run.port, { path: '/calends/api/auth/status' })).status, 200);
    assert.match(run.log(), /open \/calends\/ in/);
    await stop(run);
  }
});

test('运行时：令牌文件还在而数据库不见了，拒绝启动', async () => {
  const data = join(root, 'moved');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'setup-token'), 'fictional-token\n');
  const run = await start(data, { SETUP_TOKEN: 'fictional-token' });
  assert.equal(await run.exited, 1);
  assert.match(run.log(), /refusing to start/);
  assert.equal(existsSync(join(data, DB_NAME)), false);
});

test('运行时：目录里有别的账本时拒绝启动，不新建空账本', async () => {
  const data = join(root, 'stray');
  const dir = join(data, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  mkdirSync(dir, { recursive: true });
  new DatabaseSync(join(dir, 'other.sqlite')).close();
  const run = await start(data, { SETUP_TOKEN: 'fictional-token' });
  assert.equal(await run.exited, 1);
  assert.match(run.log(), /refusing to start/);
  assert.equal(existsSync(join(data, DB_NAME)), false);
});

test('镜像：不再依赖 wrangler，探活不新起 Node，堆有上限', () => {
  const file = readFileSync(new URL('../docker/Dockerfile', import.meta.url), 'utf8');
  assert.doesNotMatch(file, /wrangler|npm install/);
  assert.match(file, /--max-old-space-size=/);
  assert.doesNotMatch(file, /CALENDS_RUNTIME/, 'Docker 的升级方式不止一种，只给文档不给命令');
  assert.match(file, /HEALTHCHECK .*CMD bash -c .*\/healthz/);
  assert.match(file, /docker\/updater\.mjs/);
  assert.match(file, /docker\/supervisor\.sh/);
  assert.match(file, /CMD \["bash", "\/app\/docker\/supervisor\.sh"\]/);
  assert.match(readFileSync(new URL('../docker/docker-compose.yml', import.meta.url), 'utf8'), /mem_limit:/);
});

test('镜像：构建阶段只跑一次，运行阶段没有 RUN，多架构不依赖 QEMU', () => {
  const [build, runtime] = readFileSync(new URL('../docker/Dockerfile', import.meta.url), 'utf8').split(/^FROM node:/m);
  assert.match(build, /^FROM --platform=\$BUILDPLATFORM /m);
  assert.doesNotMatch(runtime, /^RUN /m);
});

test('压缩包：目录与镜像相同，解压后不靠环境变量就能找到前端', async () => {
  const repo = join(root, 'tarball-repo');
  mkdirSync(join(repo, 'build', 'docker'), { recursive: true });
  mkdirSync(join(repo, 'docker'));
  cpSync(dist, join(repo, 'dist'), { recursive: true });
  cpSync(bundle, join(repo, 'build', 'docker', 'entrypoint.mjs'));
  cpSync(updaterBundle, join(repo, 'build', 'docker', 'updater.mjs'));
  for (const f of [
    'docker/calends.service',
    'docker/calends-update.path',
    'docker/calends-update.service',
    'docker/calends-update.timer',
    'docker/calends-auto-update.service',
    'LICENSE',
  ])
    cpSync(new URL(`../${f}`, import.meta.url), join(repo, f));
  writeFileSync(join(repo, 'package.json'), '{"version":"9.8.0"}');

  const packer = fileURLToPath(new URL('./package-tarball.mjs', import.meta.url));
  const pack = (env = {}) => spawnSync(process.execPath, [packer, repo], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  mkdirSync(join(repo, 'local'));
  assert.notEqual(pack().status, 0, '有个人配置的目录不能打包');
  rmSync(join(repo, 'local'), { recursive: true });
  assert.notEqual(pack({ BASE_PATH: '/calends' }).status, 0, '子路径构建不能打包');
  assert.notEqual(pack({ CALENDS_LOCAL: '../personal' }).status, 0, '个人部署不能打包');
  const packed = pack();
  assert.equal(packed.status, 0, packed.stderr);

  const out = join(repo, 'build', 'release');
  assert.match(readFileSync(join(out, 'calends-9.8.0.tar.gz.sha256'), 'utf8'), /^[0-9a-f]{64} {2}calends-9\.8\.0\.tar\.gz\n$/);
  const extracted = join(root, 'tarball-out');
  mkdirSync(extracted);
  assert.equal(spawnSync('tar', ['-xzf', join(out, 'calends-9.8.0.tar.gz'), '-C', extracted, '--strip-components=1']).status, 0);
  assert.deepEqual(readdirSync(extracted).sort(), [
    'LICENSE',
    'calends-auto-update.service',
    'calends-update.path',
    'calends-update.service',
    'calends-update.timer',
    'calends.service',
    'dist',
    'docker',
  ]);
  assert.deepEqual(readdirSync(join(extracted, 'docker')).sort(), ['entrypoint.mjs', 'updater.mjs']);

  const data = join(root, 'tarball-data');
  const run = await start(data, { ASSETS_DIR: undefined, SETUP_TOKEN: 'fictional-token' }, join(extracted, 'docker', 'entrypoint.mjs'));
  assert.equal((await send(run.port, { path: '/manifest.webmanifest' })).text(), '{"name":"calends"}');
  assert.ok(existsSync(join(data, DB_NAME)));
  assert.equal(await stop(run), 0);
});

test('systemd 配置：数据目录、堆上限与内存上限和镜像一致', () => {
  const unit = readFileSync(new URL('../docker/calends.service', import.meta.url), 'utf8');
  const heap = /--max-old-space-size=\d+/.exec(readFileSync(new URL('../docker/Dockerfile', import.meta.url), 'utf8'))[0];
  assert.match(unit, new RegExp(`${heap} `));
  assert.match(unit, /^ExecStart=\/usr\/bin\/env node \/opt\/calends\/docker\/entrypoint\.mjs$/m);
  assert.match(unit, /^DynamicUser=yes$/m);
  const limit = /mem_limit: (\d+)m/.exec(readFileSync(new URL('../docker/docker-compose.yml', import.meta.url), 'utf8'))[1];
  assert.match(unit, new RegExp(`^MemoryMax=${limit}M$`, 'm'));
  const prebuilt = readFileSync(new URL('../docker/compose.prebuilt.yml', import.meta.url), 'utf8');
  assert.match(prebuilt, new RegExp(`mem_limit: ${limit}m`));
  assert.match(prebuilt, /image: xizozhe\/calends:latest/);
  assert.match(unit, /^StateDirectory=calends$/m);
  assert.match(unit, /^Environment=DATA_DIR=\/var\/lib\/calends$/m);
  assert.match(unit, /^EnvironmentFile=-\/etc\/calends\.env$/m);
});

test('HOST：反向代理后可以只监听本机', async (t) => {
  const outside = Object.values(networkInterfaces())
    .flat()
    .find((n) => n.family === 'IPv4' && !n.internal)?.address;
  if (!outside) return t.skip('本机没有外部网卡');
  const data = join(root, 'host-data');
  const run = await start(data, { HOST: '127.0.0.1', SETUP_TOKEN: 'fictional-token' });
  assert.equal((await send(run.port, { path: '/healthz' })).status, 200);
  await assert.rejects(
    new Promise((resolve, reject) => request({ host: outside, port: run.port, path: '/healthz' }, resolve).on('error', reject).end()),
    /ECONNREFUSED/,
  );
  await stop(run);
});

test('访客 IP：不用配置，按连接方和 X-Forwarded-For 判断', () => {
  const auto = proxyTrust(undefined);
  const ip = (peer, forwarded, headers = {}, trust = auto) =>
    clientIp({ headers: { 'x-forwarded-for': forwarded, ...headers }, socket: { remoteAddress: peer } }, trust);
  // 公网直连：头不算数
  assert.equal(ip('198.51.100.7', '6.6.6.6'), '198.51.100.7');
  assert.equal(ip('::ffff:198.51.100.7', '6.6.6.6'), '198.51.100.7');
  // 本机或内网的代理（Nginx、Caddy、Traefik、cloudflared）：真实地址在最右边，左边是客户端写的
  assert.equal(ip('127.0.0.1', '203.0.113.9'), '203.0.113.9');
  assert.equal(ip('::ffff:172.18.0.1', '6.6.6.6, 203.0.113.9'), '203.0.113.9');
  assert.equal(ip('::1', '6.6.6.6, 2001:db8::1'), '2001:db8::1');
  // 两层本地代理：cloudflared → Nginx → Calends
  assert.equal(ip('127.0.0.1', '6.6.6.6, 203.0.113.9, 127.0.0.1'), '203.0.113.9');
  // Cloudflare CDN → Nginx，或 CDN 直连
  assert.equal(ip('127.0.0.1', '6.6.6.6, 203.0.113.9, 104.16.0.1'), '203.0.113.9');
  assert.equal(ip('162.158.0.1', '6.6.6.6, 203.0.113.9'), '203.0.113.9');
  assert.equal(ip('127.0.0.1', '2001:db8::1, 2606:4700::1'), '2001:db8::1');
  // Cloudflare Worker 发来的请求，头是写脚本的人定的，停在边缘地址
  assert.equal(ip('162.158.0.1', '6.6.6.6', { 'cf-worker': 'evil.example' }), '162.158.0.1');
  assert.equal(ip('127.0.0.1', '6.6.6.6, 162.158.0.1', { 'cf-worker': 'evil.example' }), '162.158.0.1');
  // 没有头、全是内网、夹着不是 IP 的项
  assert.equal(ip('127.0.0.1', undefined), '127.0.0.1');
  assert.equal(ip('127.0.0.1', '192.168.1.5'), '192.168.1.5');
  assert.equal(ip('127.0.0.1', '6.6.6.6, 192.168.1.5, 10.0.0.2'), '6.6.6.6', '跳过内网地址后的第一个公网地址');
  assert.equal(ip('127.0.0.1', '<b>not-ip</b>'), '127.0.0.1');
  assert.equal(ip('127.0.0.1', '6.6.6.6, 1.2.3.4:999'), '127.0.0.1');
  assert.equal(ip('127.0.0.1', '6.6.6.6,'), '127.0.0.1');
  assert.equal(ip('10.0.0.1', '6.6.6.6, <b>x</b>, 192.168.1.5'), '192.168.1.5');
  assert.equal(ip('fe80::1%eth0', '203.0.113.9'), '203.0.113.9');
});

test('TRUST_PROXY：留空和旧的层数都是自动，可以关闭或追加其他 CDN', () => {
  const ip = (trust, peer, forwarded) => clientIp({ headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: peer } }, trust);
  for (const v of [undefined, '', '1', '2', 'auto', 'true']) {
    assert.equal(ip(proxyTrust(v), '127.0.0.1', '6.6.6.6, 203.0.113.9'), '203.0.113.9', String(v));
    assert.equal(ip(proxyTrust(v), '198.51.100.7', '6.6.6.6'), '198.51.100.7', String(v));
  }
  for (const v of ['off', 'false', 'OFF', '0']) assert.equal(proxyTrust(v), null, v);
  assert.equal(ip(null, '127.0.0.1', '203.0.113.9'), '127.0.0.1');
  const custom = proxyTrust('198.18.0.0/15, 2001:db8:aa::1');
  assert.equal(ip(custom, '127.0.0.1', '203.0.113.9, 198.18.0.1'), '203.0.113.9');
  assert.equal(ip(custom, '2001:db8:aa::1', '203.0.113.9'), '203.0.113.9');
  assert.equal(ip(custom, '127.0.0.1', '203.0.113.9, 198.20.0.1'), '198.20.0.1');
  const bad = [];
  const partial = proxyTrust('nonsense, 198.18.0.0/99, 198.18.0.1/x, 198.18.0.1/1/1, 192.0.2.0/24', (item) => bad.push(item));
  assert.deepEqual(bad, ['nonsense', '198.18.0.0/99', '198.18.0.1/x', '198.18.0.1/1/1']);
  assert.equal(ip(partial, '127.0.0.1', '203.0.113.9, 192.0.2.1'), '203.0.113.9');
});

test('运行时：换着伪造 X-Forwarded-For 绕不过登录限速，别的访客不受影响', async () => {
  const run = await start(join(root, 'spoof-data'), { SETUP_TOKEN: 'fictional-token' });
  assert.equal((await json(run.port, '/api/auth/setup', { setupToken: 'fictional-token', password: 'fictional-password-1' })).status, 200);
  const statuses = [];
  for (let i = 0; i < 7; i++) {
    const res = await json(run.port, '/api/login', { password: `wrong-${i}` }, { 'x-forwarded-for': `6.6.6.${i}, 203.0.113.9` });
    statuses.push(res.status);
  }
  assert.equal(statuses.at(-1), 429, statuses.join());
  assert.equal((await json(run.port, '/api/login', { password: 'fictional-password-1' }, { 'x-forwarded-for': '203.0.113.10' })).status, 200);
  await stop(run);
});

test('访客 IP：Caddy 把 XFF 换成 Cloudflare 边缘地址时，用边缘写的访客地址；非边缘的同名头不可信', () => {
  const trust = proxyTrust('', () => {});
  const peer = (ip, headers) => ({ socket: { remoteAddress: ip }, headers });
  const viaCaddy = { 'x-forwarded-for': '104.16.0.1', 'cf-connecting-ip': '203.0.113.9' };
  assert.equal(clientIp(peer('127.0.0.1', viaCaddy), trust), '203.0.113.9');
  assert.equal(clientIp(peer('127.0.0.1', { 'x-forwarded-for': '203.0.113.5', 'cf-connecting-ip': '198.51.100.1' }), trust), '203.0.113.5');
  assert.equal(clientIp(peer('203.0.113.5', { 'cf-connecting-ip': '198.51.100.1' }), trust), '203.0.113.5');
  assert.equal(clientIp(peer('127.0.0.1', { ...viaCaddy, 'cf-worker': 'evil.example' }), trust), '104.16.0.1');
});

test('安装脚本：下载中断不会执行半截，随版本发布，只信任校验过的包', () => {
  const script = readFileSync(new URL('../install.sh', import.meta.url), 'utf8');
  assert.equal(spawnSync('bash', ['-n', fileURLToPath(new URL('../install.sh', import.meta.url))]).status, 0);
  assert.equal(script.trimEnd().split('\n').at(-1), 'main "$@"');
  // 函数外只允许赋值和 set，防止顶层命令在截断时跑掉
  const top = script.replace(/^[a-z_]+\(\) \{ .* \}$/gm, '').replace(/^[a-z_]+\(\) \{\n[\s\S]*?^\}$/gm, '');
  for (const line of top.split('\n').filter((x) => x && !x.startsWith('#'))) assert.match(line, /^(set -euo pipefail|[A-Z_]+=.*|main "\$@")$/);
  assert.match(script, /sha256sum -c --quiet "\$file\.sha256"/);
  assert.match(script, /Environment=CALENDS_RUNTIME=installer/, '设置页据此给出重跑安装脚本的升级命令');
  assert.match(script, /cp -a "\$entry" "\$target\/" \|\| exit 1/, '备份循环必须把 cp 失败传出子 shell');
  assert.match(script, /cp -a "\$entry" "\$DATA\/" \|\| exit 1/, '恢复循环必须把 cp 失败传出子 shell');
  assert.match(script, /flock -n 9/, '安装脚本与后台更新器共用互斥锁');
  assert.match(script, /stop_service_strict/, '停服失败必须中止，不能继续拷贝数据库');
  assert.doesNotMatch(readFileSync(new URL('../docker/calends.service', import.meta.url), 'utf8'), /CALENDS_RUNTIME/, '自己解压的压缩包不标记，不推安装脚本');
  const releaseWf = readFileSync(new URL('../.github/workflows/release-tarball.yml', import.meta.url), 'utf8');
  assert.match(releaseWf, /gh release upload[\s\S]*install\.sh/);
  assert.match(releaseWf, /release-manifest\.json/);
  assert.match(releaseWf, /cf-release-manifest\.json/);
  assert.doesNotMatch(releaseWf, /gh release upload[^\n]*--clobber/, '已发布资产不允许静默覆盖');
});

test('运行时：打包后的单文件入口支持原生 SMTP 发信（含 CID 内联图标）与配置有误时的降级诊断', async () => {
  // 放一张真实品牌 PNG 进测试 ASSETS_DIR，验证打包后的入口通过原生 SMTP 发送 CID 附件
  const logoBytes = readFileSync(new URL('../app/public/icons/icon-192.png', import.meta.url));
  mkdirSync(join(dist, 'icons'), { recursive: true });
  writeFileSync(join(dist, 'icons', 'icon-192.png'), logoBytes);

  const received = [];
  const smtpSrv = netServer((sock) => {
    let buf = '';
    let inData = false;
    let raw = '';
    sock.write('220 local.mock ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(raw);
            sock.write('250 OK\r\n');
          } else {
            raw += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO ')) sock.write('250 local.mock\r\n');
        else if (up.startsWith('MAIL FROM:') || up.startsWith('RCPT TO:')) sock.write('250 OK\r\n');
        else if (up === 'DATA') {
          inData = true;
          sock.write('354 Go ahead\r\n');
        } else if (up === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else sock.write('500 Unknown\r\n');
      }
    });
  });
  await new Promise((r) => smtpSrv.listen(0, '127.0.0.1', r));
  const smtpPort = smtpSrv.address().port;

  try {
    const run = await start(join(root, 'smtp-ok-data'), {
      SETUP_TOKEN: 'fictional-smtp-token',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SMTP_TLS: 'plain',
      MAIL_FROM: 'calends@example.test',
      MAIL_FROM_NAME: 'Calends Test',
    });
    try {
      const setup = await json(run.port, '/api/auth/setup', { setupToken: 'fictional-smtp-token', password: 'fictional-password-1' });
      assert.equal(setup.status, 200);
      const cookie = String(setup.headers['set-cookie']).split(';')[0];

      // 未登录不能读邮件状态；登录后通过轻量 /api/notify/mail-status 与 /api/notify/preview 一致返回状态
      assert.equal((await send(run.port, { path: '/api/notify/mail-status' })).status, 401);
      const statusRes = await send(run.port, { path: '/api/notify/mail-status', headers: { cookie } });
      assert.equal(statusRes.status, 200);
      assert.deepEqual(JSON.parse(statusRes.text()), { status: 'configured', via: 'smtp', from: 'calends@example.test' });

      const prev = await send(run.port, { path: '/api/notify/preview', headers: { cookie } });
      assert.equal(prev.status, 200);
      const prevBody = JSON.parse(prev.text());
      assert.deepEqual(prevBody.mail, { status: 'configured', via: 'smtp', from: 'calends@example.test' });

      const sent = await json(
        run.port,
        '/api/notify/test',
        { channel: { id: 'e1', name: 'Email', kind: 'email', enabled: true, config: { to: 'owner@example.test' } } },
        { cookie },
      );
      assert.equal(sent.status, 200);
      assert.equal(JSON.parse(sent.text()).sent, true);
      assert.equal(received.length, 1);
      assert.ok(received[0].includes('Content-Type: multipart/related;'));
      assert.ok(received[0].includes('Content-ID: <calends-logo@calends>'));
      assert.ok(received[0].includes(logoBytes.toString('base64').slice(0, 76)));
    } finally {
      await stop(run);
    }

    // 配置有误时容器仍正常通过 /healthz，状态接口返回 invalid，日志与接口均不泄露密码
    const badRun = await start(join(root, 'smtp-bad-data'), {
      SETUP_TOKEN: 'fictional-bad-token',
      SMTP_HOST: 'smtp://bad.example',
      SMTP_PASS: 'never-leak-this-pass',
    });
    try {
      assert.equal((await send(badRun.port, { path: '/healthz' })).status, 200);
      const setup = await json(badRun.port, '/api/auth/setup', { setupToken: 'fictional-bad-token', password: 'fictional-password-1' });
      const cookie = String(setup.headers['set-cookie']).split(';')[0];
      const statusRes = await send(badRun.port, { path: '/api/notify/mail-status', headers: { cookie } });
      assert.equal(statusRes.status, 200);
      const statusBody = JSON.parse(statusRes.text());
      assert.equal(statusBody.status, 'invalid');
      assert.match(statusBody.error, /SMTP_HOST/);
      assert.ok(!badRun.log().includes('never-leak-this-pass'));
      assert.ok(!statusRes.text().includes('never-leak-this-pass'));

      const prev = await send(badRun.port, { path: '/api/notify/preview', headers: { cookie } });
      const body = JSON.parse(prev.text());
      assert.equal(body.mail.status, 'invalid');
      assert.match(body.mail.error, /SMTP_HOST/);
      assert.ok(!prev.text().includes('never-leak-this-pass'));
    } finally {
      await stop(badRun);
    }
  } finally {
    await new Promise((r) => smtpSrv.close(r));
  }
});

test('运行时：/healthz 返回版本号，/api/update 校验鉴权、同源、防降级并安全写入更新收件箱', async () => {
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const updateDir = join(root, 'updater-state');
  const updateInbox = join(root, 'updater-inbox');
  mkdirSync(updateDir, { recursive: true });
  mkdirSync(updateInbox, { recursive: true });
  writeFileSync(join(updateDir, 'policy.json'), JSON.stringify({ schema: 1, autoUpdate: false }));
  writeFileSync(join(updateDir, 'state.json'), JSON.stringify({ schema: 1, phase: 'idle', updatedAt: '2026-12-12T00:00:00Z' }));

  const run = await start(join(root, 'updater-api-data'), {
    SETUP_TOKEN: 'fictional-upd-token',
    CALENDS_RUNTIME: 'installer',
    CALENDS_UPDATE_DIR: updateDir,
    CALENDS_UPDATE_INBOX: updateInbox,
    CALENDS_POLICY_WAIT_MS: '250',
  });
  try {
    // 1. /healthz 返回 JSON 含精确版本号
    const hz = await send(run.port, { path: '/healthz' });
    assert.equal(hz.status, 200);
    assert.deepEqual(JSON.parse(hz.text()), { ok: true, version: pkgVersion });

    // 2. 未登录拒绝访问全部更新接口
    assert.equal((await send(run.port, { path: '/api/update' })).status, 401);
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: '9.9.9' })).status, 401);
    assert.equal((await json(run.port, '/api/update/policy', { autoUpdate: true })).status, 401);

    // 3. 登录并核对 /api/runtime 与 /api/update
    const setup = await json(run.port, '/api/auth/setup', { setupToken: 'fictional-upd-token', password: 'fictional-password-1' });
    assert.equal(setup.status, 200);
    const cookie = String(setup.headers['set-cookie']).split(';')[0];

    const rt = JSON.parse((await send(run.port, { path: '/api/runtime', headers: { cookie } })).text());
    assert.deepEqual(rt, { runtime: 'installer', version: pkgVersion });

    const st = JSON.parse((await send(run.port, { path: '/api/update', headers: { cookie } })).text());
    assert.equal(st.supported, true);
    assert.equal(st.version, pkgVersion);
    assert.equal(st.autoUpdate, false);

    // 4. 跨站 POST 被 sameOrigin 拒绝；降级/同版本被拒绝
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: '9.9.9' }, { cookie, origin: 'https://evil.example' })).status, 403);
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: pkgVersion }, { cookie })).status, 400);
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: '0.1.0' }, { cookie })).status, 400);
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: '9.9.9-rc.1' }, { cookie })).status, 400);

    // 5. 合法升级请求写入收件箱并返回 202
    const startRes = await json(run.port, '/api/update/start', { targetVersion: '9.9.9' }, { cookie });
    assert.equal(startRes.status, 202);
    const started = JSON.parse(startRes.text());
    assert.equal(started.ok, true);
    assert.equal(started.state.phase, 'queued');
    const inboxReq = JSON.parse(readFileSync(join(updateInbox, 'request.json'), 'utf8'));
    assert.equal(inboxReq.action, 'upgrade');
    assert.equal(inboxReq.targetVersion, '9.9.9');
    assert.equal(inboxReq.requestId, started.requestId);

    // 6. 更新进行中时重复点击返回 409
    writeFileSync(
      join(updateDir, 'state.json'),
      JSON.stringify({ schema: 1, phase: 'downloading', targetVersion: '9.9.9', updatedAt: '2026-12-12T00:01:00Z' }),
    );
    assert.equal((await json(run.port, '/api/update/start', { targetVersion: '9.9.9' }, { cookie })).status, 409);

    // 7. 策略切换请求写入收件箱
    setTimeout(() => {
      writeFileSync(join(updateDir, 'policy.json'), JSON.stringify({ schema: 1, autoUpdate: true }));
    }, 100);
    const polRes = await json(run.port, '/api/update/policy', { autoUpdate: true }, { cookie });
    assert.equal(polRes.status, 200);
    assert.deepEqual(JSON.parse(polRes.text()), { ok: true, autoUpdate: true });
    const polReq = JSON.parse(readFileSync(join(updateInbox, 'request.json'), 'utf8'));
    assert.equal(polReq.action, 'policy');
    assert.equal(polReq.autoUpdate, true);

    // 8. 宿主机更新器未在超时前落盘 policy.json 时必须返回 504，不能假报成功
    const timeoutRes = await json(run.port, '/api/update/policy', { autoUpdate: false }, { cookie });
    assert.equal(timeoutRes.status, 504);
    assert.equal(JSON.parse(readFileSync(join(updateDir, 'policy.json'), 'utf8')).autoUpdate, true);
  } finally {
    await stop(run);
  }
});

test('运行时（Docker supervisor 模式）：直接持久化自动更新策略并立即写入 queued 状态', async () => {
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const dataDir = join(root, 'docker-supervised-data');
  const updateDir = join(dataDir, 'updater');
  const updateInbox = join(updateDir, 'inbox');
  mkdirSync(updateInbox, { recursive: true });
  writeFileSync(join(updateDir, 'policy.json'), JSON.stringify({ schema: 1, autoUpdate: false }));
  writeFileSync(join(updateDir, 'state.json'), JSON.stringify({ schema: 1, phase: 'idle', updatedAt: '2026-12-17T00:00:00Z' }));

  const run = await start(dataDir, {
    SETUP_TOKEN: 'fictional-docker-upd-token',
    CALENDS_SUPERVISED: '1',
    CALENDS_SUPERVISOR_PID: '0',
    CALENDS_UPDATE_DIR: updateDir,
    CALENDS_UPDATE_INBOX: updateInbox,
  });
  try {
    const setup = await json(run.port, '/api/auth/setup', { setupToken: 'fictional-docker-upd-token', password: 'fictional-password-1' });
    assert.equal(setup.status, 200);
    const cookie = String(setup.headers['set-cookie']).split(';')[0];

    const st = JSON.parse((await send(run.port, { path: '/api/update', headers: { cookie } })).text());
    assert.equal(st.supported, true);
    assert.equal(st.runtime, 'node');
    assert.equal(st.version, pkgVersion);

    // 容器模式切换自动更新立刻写 policy.json，无需等待宿主机服务
    const polRes = await json(run.port, '/api/update/policy', { autoUpdate: true }, { cookie });
    assert.equal(polRes.status, 200);
    assert.equal(JSON.parse(readFileSync(join(updateDir, 'policy.json'), 'utf8')).autoUpdate, true);

    // 容器模式发起升级同时写入 queued state 与 inbox
    const startRes = await json(run.port, '/api/update/start', { targetVersion: '9.9.9' }, { cookie });
    assert.equal(startRes.status, 202);
    assert.equal(JSON.parse(readFileSync(join(updateDir, 'state.json'), 'utf8')).phase, 'queued');
    assert.equal(JSON.parse(readFileSync(join(updateInbox, 'request.json'), 'utf8')).targetVersion, '9.9.9');

    // 回归：verifying_health 阶段（尚未确认成功、仍可能回滚）必须以 503 拦住账本与 MCP 写入，只放行读与探活
    writeFileSync(
      join(updateDir, 'state.json'),
      JSON.stringify({ schema: 1, phase: 'verifying_health', targetVersion: '9.9.9', updatedAt: '2026-12-17T00:02:00Z' }),
    );
    assert.equal((await send(run.port, { path: '/healthz' })).status, 200);
    assert.equal((await send(run.port, { path: '/api/auth/status' })).status, 200);
    assert.equal((await send(run.port, { path: '/api/update', headers: { cookie } })).status, 200);
    const blockedSub = await send(run.port, {
      method: 'PUT',
      path: '/api/subscriptions/blocked-1',
      headers: { cookie, 'content-type': 'application/json', origin: `http://127.0.0.1:${run.port}` },
      body: JSON.stringify({
        id: 'blocked-1',
        name: 'Blocked',
        category: 'ai',
        price: 10,
        currency: 'USD',
        start: '2026-01-01',
        cycle: { unit: 'month', every: 1 },
        status: 'active',
      }),
    });
    assert.equal(blockedSub.status, 503);
    const blockedMcp = await json(run.port, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(blockedMcp.status, 503);

    // 验证完成后立刻放开写入
    writeFileSync(join(updateDir, 'state.json'), JSON.stringify({ schema: 1, phase: 'succeeded', targetVersion: '9.9.9', updatedAt: '2026-12-17T00:02:05Z' }));
    const allowedSub = await send(run.port, {
      method: 'PUT',
      path: '/api/subscriptions/allowed-1',
      headers: { cookie, 'content-type': 'application/json', origin: `http://127.0.0.1:${run.port}` },
      body: JSON.stringify({
        id: 'allowed-1',
        name: 'Allowed',
        category: 'ai',
        price: 10,
        currency: 'USD',
        start: '2026-01-01',
        cycle: { unit: 'month', every: 1 },
        status: 'active',
      }),
    });
    assert.equal(allowedSub.status, 200);
  } finally {
    await stop(run);
  }
});

test('静态资源缓存策略：/assets immutable、图标字体缓存 1 天、SPA 回退回源校验', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'calends-assets-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'fonts'), { recursive: true });
  mkdirSync(join(dir, 'banks'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Calends</title>');
  writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log(1);');
  writeFileSync(join(dir, 'fonts', 'misans-latin.css'), '@font-face{}');
  writeFileSync(join(dir, 'banks', 'cmb.svg'), '<svg/>');
  const assets = createAssets(dir);
  const cc = async (path) => (await assets.fetch(new Request(`http://127.0.0.1${path}`))).headers.get('cache-control');
  assert.equal(await cc('/assets/app-abc123.js'), 'public, max-age=31536000, immutable');
  assert.equal(await cc('/fonts/misans-latin.css'), 'public, max-age=86400, stale-while-revalidate=604800');
  assert.equal(await cc('/banks/cmb.svg'), 'public, max-age=86400, stale-while-revalidate=604800');
  assert.equal(await cc('/fonts/missing.woff2'), 'public, max-age=0, must-revalidate');
  assert.equal(await cc('/settings'), 'public, max-age=0, must-revalidate');
});
