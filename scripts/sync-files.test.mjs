// 手机文件协议经自部署 HTTP 入口、真实 Worker 和一次性 SQLite/对象目录验证。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { createFront } from '../docker/front.mjs';
import { openR2 } from '../docker/r2.mjs';
import { FILE_MAX_BYTES } from '../shared/files.ts';
import { createToken } from '../worker/ai/mcp.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { upsert } from '../worker/store.ts';
import { createSyncToken, revokeSyncToken } from '../worker/sync-auth.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
hook.deregister();

const base = '/api/sync/v1/files';
const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n%%EOF\n');
const quota = (fileCount, usedBytes) => ({ fileCount, usedBytes, maxFiles: 10000, maxFileBytes: FILE_MAX_BYTES, limitBytes: 16 * 1024 * 1024 });

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'calends-sync-files-'));
  const env = { DB: openD1(':memory:'), FILES: openR2(dir), FILES_LIMIT_MB: '16', OWNER_PASSCODE: 'fictional-passcode' };
  const front = createFront({ handle: (req) => worker.fetch(req, env), healthy: () => true }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => front.close(resolve));
    env.DB.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(front, 'listening');
  await ensureMigrated(env);
  const sync = await createSyncToken(env, 'Fictional phone');
  const origin = `http://127.0.0.1:${front.address().port}`;
  const request = (suffix = '', init = {}) => fetch(origin + base + suffix, { ...init, headers: { authorization: `Bearer ${sync.token}`, ...init.headers } });
  return { origin, env, request, sync };
}

async function json(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test('sync files authenticates every route and subpath before dispatch, including after revocation', async (t) => {
  const { env, origin, request, sync } = await fixture(t);
  const { token } = await createToken(env, 'Fictional MCP', 'write');
  const login = await fetch(origin + '/api/login', { method: 'POST', body: JSON.stringify({ password: env.OWNER_PASSCODE }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(origin + '/api/rev', { headers: { cookie } })).status, 200);

  for (const headers of [{}, { cookie }, { authorization: 'Bearer ' + token }, { authorization: 'Bearer cal_sync_unknown' }]) {
    for (const [method, suffix] of [
      ['GET', ''],
      ['POST', ''],
      ['PATCH', '/id'],
      ['DELETE', '/id'],
      ['GET', '/id/content'],
      ['PUT', '/id/unknown'],
    ]) {
      const res = await fetch(origin + base + suffix, { method, headers });
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(await json(res, 401), { error: 'invalid_token', code: 'invalid_token' });
    }
  }
  for (const [method, suffix, allow] of [
    ['PATCH', '', 'GET, POST'],
    ['GET', '/id', 'PATCH, DELETE'],
    ['POST', '/id/content', 'GET'],
  ]) {
    const res = await request(suffix, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), allow);
  }
  assert.equal((await request('/id/unknown')).status, 404);
  await revokeSyncToken(env, sync.item.id);
  assert.equal((await request()).status, 401);
});

test('sync files uploads, lists, streams, relinks, unlinks and deletes with deduplicated quota', async (t) => {
  const { env, request } = await fixture(t);
  const subId = 'demo + 资料';
  const receiptId = 'receipt + 一';
  await upsert(env, 'subscriptions', subId, {
    id: subId,
    name: 'Fictional subscription',
    price: 8,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    status: 'active',
    proxy: { forName: 'Fictional owner', receipts: [{ id: receiptId, date: '2026-05-02', amount: 8 }] },
  });
  const empty = await request();
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await json(empty, 200), { files: [], storage: true, quota: quota(0, 0) });
  const name = '五月 + 账单.pdf';
  const date = '2026-05-02';
  const created = await json(
    await request('?sub=ignored', {
      method: 'POST',
      body: pdf,
      headers: {
        origin: 'https://fictional.example',
        'x-file-name': encodeURIComponent(name),
        'x-file-sub-id': encodeURIComponent(subId),
        'x-file-kind': 'receipt',
        'x-file-date': date,
        'x-file-receipt-id': encodeURIComponent(receiptId),
      },
    }),
    201,
  );
  const file = created.file;
  assert.deepEqual(file, {
    id: file.id,
    sha256: createHash('sha256').update(pdf).digest('hex'),
    createdAt: file.createdAt,
    name,
    size: pdf.length,
    mime: 'application/pdf',
    subId,
    kind: 'receipt',
    date,
    receiptId,
    pages: 2,
  });
  assert.deepEqual(created.quota, quota(1, pdf.length));
  assert.deepEqual(await json(await request(), 200), { files: [file], storage: true, quota: created.quota });

  const query = new URLSearchParams({ sub: subId, kind: 'charge', date });
  const duplicate = await json(await request('?' + query, { method: 'POST', body: pdf, headers: { 'x-file-name': 'copy.pdf' } }), 201);
  assert.equal(duplicate.file.kind, 'charge');
  assert.equal(duplicate.file.subId, subId);
  assert.equal(duplicate.file.date, date);
  assert.deepEqual(duplicate.quota, quota(2, pdf.length));

  const path = '/' + file.id;
  const content = await request(path + '/content?download=1');
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'application/pdf');
  assert.match(content.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), pdf);
  assert.equal((await request(path + '/content?thumb=1')).status, 404);

  const patch = async (body) => (await json(await request(path, { method: 'PATCH', body: JSON.stringify(body) }), 200)).file;
  const moved = await patch({ subId, kind: 'contract', date: '2026-02-01' });
  assert.equal(moved.sha256, file.sha256);
  assert.deepEqual([moved.subId, moved.kind, moved.date, moved.receiptId], [subId, 'contract', '2026-02-01', undefined]);
  const loose = await patch({ subId: null, kind: null, date: null });
  for (const key of ['subId', 'kind', 'date', 'receiptId']) assert.ok(!(key in loose));
  assert.deepEqual(
    (await json(await request(), 200)).files.find((f) => f.id === file.id),
    loose,
  );
  assert.deepEqual(await json(await request(path, { method: 'DELETE' }), 200), { deleted: true, quota: quota(1, pdf.length) });
  assert.equal((await request(path + '/content')).status, 404);
  assert.deepEqual(await json(await request('/' + duplicate.file.id, { method: 'DELETE' }), 200), { deleted: true, quota: quota(0, 0) });
});

test('sync files lists existing metadata and allows metadata deletion without a bucket', async (t) => {
  const { env, request } = await fixture(t);
  const { file } = await json(await request('', { method: 'POST', body: pdf }), 201);
  delete env.FILES;
  assert.deepEqual(await json(await request(), 200), { files: [file], storage: false, quota: null });
  for (const res of [await request('', { method: 'POST', body: pdf }), await request('/' + file.id + '/content')]) {
    const failure = await json(res, 503);
    assert.equal(failure.error, 'no_storage');
    assert.ok(failure.message);
  }
  assert.deepEqual(await json(await request('/' + file.id, { method: 'DELETE' }), 200), { deleted: true, quota: null });
});

test('sync files rejects spoofed types and distinguishes file size from storage quota at the Docker upload boundary', async (t) => {
  const { env, request } = await fixture(t);
  const upload = (body, headers = {}) => request('', { method: 'POST', body, duplex: 'half', headers });
  const spoofed = await json(await upload('<svg/>', { 'content-type': 'application/pdf', 'x-file-name': 'invoice.pdf', 'x-locale': 'zh-CN' }), 415);
  assert.equal(spoofed.error, 'unsupported_media_type');
  assert.match(spoofed.message, /文件/);
  const heic = await json(await upload(Buffer.from('00000018667479706865696300000000686569636d696631', 'hex')), 415);
  assert.equal(heic.error, 'unsupported_media_type');

  const max = Buffer.alloc(FILE_MAX_BYTES);
  pdf.copy(max);
  assert.equal((await upload(max)).status, 201);
  for (const body of [
    Buffer.alloc(FILE_MAX_BYTES + 2 * 1024 * 1024),
    (async function* () {
      yield max;
      yield Buffer.alloc(1);
    })(),
  ]) {
    const failure = await json(await upload(body), 413);
    assert.equal(failure.error, 'file_too_large');
    assert.ok(failure.message);
  }
  env.FILES_LIMIT_MB = '10';
  const full = await json(await upload(pdf), 413);
  assert.equal(full.error, 'quota_exceeded');
  assert.ok(full.message);
  assert.equal((await json(await request(), 200)).files.length, 1);
});

test('restore with the same ID and different content changes the mobile preview key', async (t) => {
  const { env, request } = await fixture(t);
  const { file } = await json(await request('', { method: 'POST', body: pdf }), 201);
  const next = createHash('sha256').update('fictional restored attachment').digest('hex');
  await env.DB.prepare('UPDATE files SET sha256 = ?1 WHERE id = ?2').bind(next, file.id).run();
  const { files } = await json(await request(), 200);
  assert.equal(files[0].id, file.id);
  assert.notEqual(files[0].sha256, file.sha256);
  assert.equal(files[0].sha256, next);
});
