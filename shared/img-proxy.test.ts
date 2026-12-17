import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Env } from '../worker/env.ts';
import { proxyImage, sniffImageType } from '../worker/img.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
hook.deregister();

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const AVIF_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const ICO_BYTES = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
const SVG_BYTES = new TextEncoder().encode('\uFEFF<?xml version="1.0"?><!-- icon --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>');
const HTML_BYTES = new TextEncoder().encode('<!doctype html><html><body>not an image</body></html>');

function workerEnv(extra: Partial<Env> = {}): Env {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) {
    for (const sql of m.statements) db.exec(sql);
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  }
  const prepare = (sql: string) => {
    let args: Array<string | number | null> = [];
    const stmt = {
      sql,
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
  return { DB: { prepare }, ...extra } as unknown as Env;
}

test('sniffImageType：识别标准图片 MIME 与 octet-stream 魔数，拒绝非图片内容', () => {
  assert.equal(sniffImageType('image/png; charset=utf-8', PNG_BYTES), 'image/png');
  assert.equal(sniffImageType('IMAGE/JPG', JPEG_BYTES), 'image/jpeg');
  assert.equal(sniffImageType('image/svg+xml; charset=utf-8', SVG_BYTES), 'image/svg+xml');
  assert.equal(sniffImageType('application/octet-stream', PNG_BYTES), 'image/png');
  assert.equal(sniffImageType('application/octet-stream', JPEG_BYTES), 'image/jpeg');
  assert.equal(sniffImageType('application/octet-stream', WEBP_BYTES), 'image/webp');
  assert.equal(sniffImageType('application/octet-stream', AVIF_BYTES), 'image/avif');
  assert.equal(sniffImageType('application/octet-stream', GIF_BYTES), 'image/gif');
  assert.equal(sniffImageType('application/octet-stream', ICO_BYTES), 'image/x-icon');
  assert.equal(sniffImageType('', SVG_BYTES), 'image/svg+xml');
  assert.equal(sniffImageType('text/html', HTML_BYTES), undefined);
  assert.equal(sniffImageType('text/plain', SVG_BYTES), undefined);
  assert.equal(sniffImageType('application/octet-stream', HTML_BYTES), undefined);
  assert.equal(sniffImageType('application/octet-stream', new Uint8Array([1, 2])), undefined);
});

test('proxyImage：成功代理公网图片与 octet-stream，并附带防 XSS 安全响应头', async (t) => {
  const routes: Record<string, () => Response> = {
    'https://cdn.example/logo.svg': () => new Response(SVG_BYTES, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } }),
    'https://cdn.example/raw.bin': () => new Response(PNG_BYTES, { headers: { 'content-type': 'application/octet-stream' } }),
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => routes[url]());

  const svgRes = await proxyImage('https://cdn.example/logo.svg');
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(svgRes.headers.get('content-security-policy'), "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  assert.equal(svgRes.headers.get('cache-control'), 'private, max-age=86400');
  assert.deepEqual(new Uint8Array(await svgRes.arrayBuffer()), SVG_BYTES);

  const binRes = await proxyImage('https://cdn.example/raw.bin');
  assert.equal(binRes.status, 200);
  assert.equal(binRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), PNG_BYTES);
});

test('proxyImage：拦住私网与非 https 地址、非图片响应、超限体积（头与流式）及抓流超时', async (t) => {
  let cancelledOversize = false;
  let cancelledNonImage = false;
  let cancelledSlowBody = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://cdn.example/html') {
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(HTML_BYTES);
          ctrl.close();
        },
        cancel() {
          cancelledNonImage = true;
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/html' } });
    }
    if (url === 'https://cdn.example/bad-bin') {
      return new Response(HTML_BYTES, { headers: { 'content-type': 'application/octet-stream' } });
    }
    if (url === 'https://cdn.example/empty') {
      return new Response(new Uint8Array(), { headers: { 'content-type': 'image/png' } });
    }
    if (url === 'https://cdn.example/header-big') {
      return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png', 'content-length': '99999' } });
    }
    if (url === 'https://cdn.example/stream-big') {
      const body = new ReadableStream({
        pull(ctrl) {
          ctrl.enqueue(new Uint8Array(1024));
        },
        cancel() {
          cancelledOversize = true;
        },
      });
      return new Response(body, { headers: { 'content-type': 'image/png' } });
    }
    if (url === 'https://cdn.example/error') {
      throw new Error('connect ECONNREFUSED');
    }
    if (url === 'https://cdn.example/slow') {
      return await new Promise<Response>(() => {});
    }
    if (url === 'https://cdn.example/slow-body') {
      let sent = false;
      const body = new ReadableStream({
        pull(ctrl) {
          if (!sent) {
            sent = true;
            ctrl.enqueue(PNG_BYTES);
            return;
          }
          return new Promise(() => {});
        },
        cancel() {
          cancelledSlowBody = true;
        },
      });
      return new Response(body, { headers: { 'content-type': 'image/png' } });
    }
    if (url === 'https://cdn.example/redirect-private') {
      return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } });
    }
    throw new Error(`unexpected ${url}`);
  });

  assert.equal((await proxyImage('http://cdn.example/a.png')).status, 400);
  assert.equal((await proxyImage('https://192.168.1.1/a.png')).status, 400);
  assert.equal((await proxyImage('https://localhost./a.png')).status, 400);
  assert.equal((await proxyImage('https://cdn.example/redirect-private')).status, 400);
  assert.equal((await proxyImage('https://cdn.example/html')).status, 502);
  assert.equal(cancelledNonImage, true);
  assert.equal((await proxyImage('https://cdn.example/bad-bin')).status, 502);
  assert.equal((await proxyImage('https://cdn.example/empty')).status, 502);
  assert.equal((await proxyImage('https://cdn.example/header-big', { maxBytes: 2048 })).status, 413);
  assert.equal((await proxyImage('https://cdn.example/stream-big', { maxBytes: 2048 })).status, 413);
  assert.equal(cancelledOversize, true);
  assert.equal((await proxyImage('https://cdn.example/error')).status, 502);
  assert.equal((await proxyImage('https://cdn.example/slow', { timeoutMs: 25 })).status, 502);
  assert.equal((await proxyImage('https://cdn.example/slow-body', { timeoutMs: 25 })).status, 502);
  assert.equal(cancelledSlowBody, true);
});

test('Worker /api/img：未登录拒绝 401，登录后代理公网图并阻断内网地址', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://cdn.example/app.png');
    return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
  });

  const unauth = await worker.fetch(new Request('https://ledger.test/api/img?u=https%3A%2F%2Fcdn.example%2Fapp.png'), workerEnv());
  assert.equal(unauth.status, 401);

  const authedEnv = workerEnv({ DEV_BYPASS_AUTH: '1' });
  const ok = await worker.fetch(new Request('https://ledger.test/api/img?u=https%3A%2F%2Fcdn.example%2Fapp.png'), authedEnv);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), PNG_BYTES);

  const blocked = await worker.fetch(new Request('https://ledger.test/api/img?u=https%3A%2F%2F127.0.0.1%2Fx.png'), authedEnv);
  assert.equal(blocked.status, 400);
});
