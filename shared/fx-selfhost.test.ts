import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { liveRates } from '../scripts/fx-fixtures.ts';
import { addDays, FALLBACK_FX, todayIn } from './billing.ts';
import { CURRENCIES } from './format.ts';
import { DEFAULT_SETTINGS, type Subscription } from './types.ts';
import { isHttpsRequest, sameOrigin, sha256 } from '../worker/auth.ts';
import type { Env } from '../worker/env.ts';
import { backfill, fxStatus, refreshFx, staleRow, warmFxOnBoot } from '../worker/fx.ts';
import { LIVE_FX_ADAPTERS } from '../worker/integrations/fx.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { getKv, getRev, loadState, putKv, upsert } from '../worker/store.ts';
import { changesSince } from '../worker/sync.ts';
import { enableSql } from '../worker/sync-mode.ts';
import { implicitSettingsPatch } from './prefs.ts';
import { toBaseOrNaN } from './fx.ts';

registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');

function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) for (const sql of m.statements) db.exec(sql);
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  const prepare = (sql: string) => {
    let args: Array<string | number | null> = [];
    const runSync = () => {
      const query = db.prepare(sql);
      if (query.columns().length) return { results: query.all(...args) };
      return { results: [], meta: { changes: Number(query.run(...args).changes) } };
    };
    const stmt = {
      sql,
      runSync,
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
        return runSync();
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
          const out = stmts.map((s) => s.runSync());
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
  } as unknown as Env;
  return { db, env };
}

const fullCurrencyApiUsd = (cny: number): Record<string, number> => {
  const usd = Object.fromEntries(Object.entries(liveRates({ CNY: cny })).map(([code, rate]) => [code.toLowerCase(), rate]));
  return { ...usd, btc: 0.00001, '1inch': 2.5, usdt: 1.0 };
};

const sub = (id: string, start: string): Subscription => ({
  id,
  name: 'Fictional Plan',
  category: 'Tools',
  tags: [],
  price: 20,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start,
  status: 'active',
  remindDays: 0,
});

const isFxUrl = (url: string) => /er-api\.com|currency-api|frankfurter/.test(url);

test('LIVE_FX_ADAPTERS 按序注册 open.er-api.com 与 currency-api 双镜像，降级时过滤代币并记录实际来源', async (t) => {
  assert.deepEqual(
    LIVE_FX_ADAPTERS.map((a) => a.id),
    ['er-api', 'currency-api-jsdelivr', 'currency-api-pages'],
  );
  const f = fixture();
  t.after(() => f.db.close());
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(f.env, 'fx', { base: 'USD', fetchedAt: '2026-10-19', rates: { USD: 1, CNY: 7.12, EUR: 0.92, GBP: 0.77 } });

  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url === 'https://open.er-api.com/v6/latest/USD') {
      throw new TypeError('network unreachable');
    }
    if (url === 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json') {
      return Response.json({ usd: { cny: 7.25 } });
    }
    if (url === 'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json') {
      return Response.json({ usd: fullCurrencyApiUsd(7.28) });
    }
    throw new Error(`unexpected url: ${url}`);
  });

  const fx = await refreshFx(f.env);
  assert.deepEqual(seen, [
    'https://open.er-api.com/v6/latest/USD',
    'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json',
    'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json',
  ]);
  assert.equal(fx.rates.CNY, 7.28);
  assert.equal(fx.rates.USD, 1);
  assert.equal(fx.rates.BTC, undefined);
  assert.equal(fx.rates['1INCH'], undefined);
  assert.equal(fx.rates.USDT, undefined);
  assert.deepEqual(await getKv(f.env, 'fx'), fx);
  const row = f.db.prepare('SELECT source, rates FROM fx_daily WHERE date = ?').get(todayIn('UTC')) as { source: string; rates: string };
  assert.equal(row.source, 'currency-api');
  assert.equal(JSON.parse(row.rates).CNY, 7.28);
});

test('实时汇率主源成功返回四币种残表时改用完整镜像，日元仍可折算', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await putKv(f.env, 'fx', { base: 'USD', fetchedAt: '2026-10-19', rates: liveRates({ JPY: 150 }) });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('er-api.com')) {
      return Response.json({ result: 'success', base_code: 'USD', rates: { USD: 1, EUR: 0.9, CNY: 6.82, GBP: 0.78 } });
    }
    return Response.json({ usd: fullCurrencyApiUsd(7.28) });
  });
  const fx = await refreshFx(f.env);
  assert.equal(toBaseOrNaN(await loadState(f.env, false), 155, 'JPY', undefined, 'USD'), 1);
  assert.equal(fx.rates.CNY, 7.28);
});

test('实时汇率三个来源都返回残表时保留原表、更新时间和历史记录', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const before = { base: 'USD', fetchedAt: '2026-10-19', rates: liveRates() };
  await putKv(f.env, 'fx', before);
  const rev = await getRev(f.env);
  const missingJpy = fullCurrencyApiUsd(6.82);
  delete missingJpy.jpy;
  const small = { USD: 1, EUR: 0.9, CNY: 6.82, GBP: 0.78, JPY: 155 };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('er-api.com')) return Response.json({ result: 'success', base_code: 'USD', rates: small });
    return Response.json({ usd: missingJpy });
  });
  await assert.rejects(refreshFx(f.env));
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(await getKv(f.env, 'fx'), before);
  assert.equal(await getRev(f.env), rev);
  assert.equal(f.db.prepare('SELECT 1 FROM fx_daily').get(), undefined);
});

test('er-api 正常时不请求后备镜像并记录 er-api；三个实时源均失败时抛错且原表不变', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(f.env, 'fx', { base: 'USD', fetchedAt: '2026-10-19', rates: { USD: 1, CNY: 7.12, EUR: 0.92, GBP: 0.77 } });

  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    return Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ CNY: 7.31 }) });
  });
  const okFx = await refreshFx(f.env);
  assert.deepEqual(seen, ['https://open.er-api.com/v6/latest/USD']);
  assert.equal(okFx.rates.CNY, 7.31);
  const row = f.db.prepare('SELECT source FROM fx_daily WHERE date = ?').get(todayIn('UTC')) as { source: string };
  assert.equal(row.source, 'er-api');

  seen.length = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return new Response('unavailable', { status: 503 });
  });
  await assert.rejects(() => refreshFx(f.env));
  assert.equal(seen.length, 3);
  assert.deepEqual(await getKv(f.env, 'fx'), okFx);
});

test('er-api 缺少核心币种、USD 基准非 1 或掺入非 ISO 代币时触发降级，currency-api 缺 usd.usd 同样降级', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url === 'https://open.er-api.com/v6/latest/USD') {
      const rates = liveRates();
      delete rates.CNY;
      return Response.json({ result: 'success', base_code: 'USD', rates });
    }
    if (url === 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json') {
      return Response.json({ usd: fullCurrencyApiUsd(7.29) });
    }
    throw new Error(`unexpected url: ${url}`);
  });
  const fx = await refreshFx(f.env);
  assert.deepEqual(seen, ['https://open.er-api.com/v6/latest/USD', 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json']);
  assert.equal(fx.rates.CNY, 7.29);

  await putKv(f.env, 'fx', { base: 'USD', fetchedAt: '2026-10-19', rates: { USD: 1, CNY: 7.12 } });
  seen.length = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url === 'https://open.er-api.com/v6/latest/USD') {
      return Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ USD: 2, BTC: 0.00001 }) });
    }
    if (url === 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json') {
      const bad = fullCurrencyApiUsd(7.24);
      delete bad.usd;
      return Response.json({ usd: bad });
    }
    if (url === 'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json') {
      return Response.json({ usd: fullCurrencyApiUsd(7.32) });
    }
    throw new Error(`unexpected url: ${url}`);
  });
  const fx2 = await refreshFx(f.env);
  assert.equal(seen.length, 3);
  assert.equal(fx2.rates.USD, 1);
  assert.equal(fx2.rates.CNY, 7.32);
  assert.equal(fx2.rates.BTC, undefined);
});

test('纯 App / MCP 场景：UTC 整点定时维护按需刷新过期汇率并回填历史 fx_daily，齐全后零外部请求', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T04:15:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC', channels: [], monthlyDigest: false });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-01-01T00:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', sub('s1', '2026-04-10'));

  const fxCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (isFxUrl(url)) fxCalls.push(url);
    if (url === 'https://open.er-api.com/v6/latest/USD') {
      return Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ CNY: 7.24 }) });
    }
    if (url.includes('currency-api@') && url.endsWith('/v1/currencies/usd.min.json')) {
      return Response.json({ usd: fullCurrencyApiUsd(7.22) });
    }
    return new Response('not found', { status: 404 });
  });

  const runCron = async (iso: string) => {
    const time = Date.parse(iso);
    t.mock.timers.setTime(time);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: time, noRetry() {} } as ScheduledController, f.env, ctx);
    await Promise.all(pending);
  };

  await runCron('2026-06-15T04:15:00Z');
  assert.deepEqual(fxCalls, []);
  assert.ok((await fxStatus(f.env, await loadState(f.env, false))).missing.length > 0);

  await runCron('2026-06-15T05:00:00Z');
  assert.ok(fxCalls.length > 0);
  const refreshed = await getKv<{ rates: Record<string, number> }>(f.env, 'fx');
  assert.equal(refreshed?.rates.CNY, 7.24);
  const after = await fxStatus(f.env, await loadState(f.env, false));
  assert.equal(after.missing.length, 0);
  assert.equal(after.covered, after.needed);
  assert.ok((f.db.prepare('SELECT 1 FROM fx_daily WHERE date = ?').get('2026-04-10') as unknown) !== undefined);
  assert.ok((f.db.prepare('SELECT 1 FROM fx_daily WHERE date = ?').get('2026-06-15') as unknown) !== undefined);

  fxCalls.length = 0;
  await runCron('2026-06-15T06:00:00Z');
  assert.deepEqual(fxCalls, []);
});

test('空账本即使汇率已过期（>20h），整点维护与启动预热也均零出站请求', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC', channels: [], monthlyDigest: false });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2025-01-01T00:00:00.000Z' });
  const fxCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (isFxUrl(url)) fxCalls.push(url);
    return new Response('not found', { status: 404 });
  });
  assert.deepEqual(await fxStatus(f.env, await loadState(f.env, false)), { needed: 0, covered: 0, missing: [], sources: {}, first: undefined });
  assert.equal(await warmFxOnBoot(f.env), false);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.parse('2026-06-15T05:00:00Z'), noRetry() {} } as ScheduledController, f.env, ctx);
  await Promise.all(pending);
  assert.deepEqual(fxCalls, []);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM fx_daily').get() as { n: number }).n, 0);
});

test('实时与历史汇率请求均携带 AbortSignal，首源超时立即降级，启动预热齐全后零请求', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:23:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-01-01T00:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', sub('s1', '2026-04-10'));

  const signals: Array<AbortSignal | null | undefined> = [];
  const fxCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (isFxUrl(url)) fxCalls.push(url);
    signals.push(init?.signal);
    if (url === 'https://open.er-api.com/v6/latest/USD') {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    }
    return Response.json({ usd: fullCurrencyApiUsd(7.27) });
  });
  assert.equal(await warmFxOnBoot(f.env), true);
  assert.ok(fxCalls.length > 0);
  assert.equal((await getKv<{ rates: Record<string, number> }>(f.env, 'fx'))?.rates.CNY, 7.27);
  assert.equal((await fxStatus(f.env, await loadState(f.env, false))).missing.length, 0);
  for (const signal of signals) assert.ok(signal instanceof AbortSignal);

  fxCalls.length = 0;
  assert.equal(await warmFxOnBoot(f.env), false);
  assert.deepEqual(fxCalls, []);
});

test('isHttpsRequest 与 sameOrigin：兼容多层 X-Forwarded-Proto 与 SITE_URL，仍拦截跨站与降级 Origin', () => {
  assert.equal(isHttpsRequest(new Request('http://127.0.0.1:8787/api/login', { headers: { 'x-forwarded-proto': 'https, http' } })), true);
  assert.equal(isHttpsRequest(new Request('https://calends.example.com/api/login')), true);
  assert.equal(isHttpsRequest(new Request('http://192.168.1.20:8787/api/login', { headers: { 'x-forwarded-proto': 'http, https' } })), false);
  assert.equal(isHttpsRequest(new Request('http://192.168.1.20:8787/api/login')), false);

  const req = new Request('http://127.0.0.1:8787/api/auth/setup', { method: 'POST', headers: { origin: 'https://calends.example.com' } });
  assert.equal(sameOrigin(req), false);
  assert.equal(sameOrigin(req, 'https://calends.example.com'), true);
  assert.equal(sameOrigin(req, 'https://calends.example.com/subpath'), true);
  assert.equal(
    sameOrigin(
      new Request('http://127.0.0.1:8787/api/auth/setup', { method: 'POST', headers: { origin: 'http://calends.example.com' } }),
      'https://calends.example.com',
    ),
    false,
  );
  assert.equal(
    sameOrigin(
      new Request('https://subs.example.test/api/auth/setup', { method: 'POST', headers: { origin: 'http://subs.example.test' } }),
      'http://subs.example.test',
    ),
    false,
  );
  assert.equal(
    sameOrigin(
      new Request('http://127.0.0.1:443/api/auth/setup', {
        method: 'POST',
        headers: { origin: 'https://127.0.0.1', 'x-forwarded-proto': 'https, http' },
      }),
    ),
    false,
  );
  assert.equal(
    sameOrigin(
      new Request('http://127.0.0.1:8787/api/auth/setup', { method: 'POST', headers: { origin: 'https://evil.example' } }),
      'https://calends.example.com',
    ),
    false,
  );
  assert.equal(
    sameOrigin(new Request('http://127.0.0.1:8787/api/login', { method: 'POST', headers: { origin: 'null' } }), 'https://calends.example.com'),
    false,
  );
});

test('插件来源与截图夹具汇率不被 staleRow 或 backfill 覆盖；并发回填同一新日期不互相覆写', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T04:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', sub('s1', '2026-06-10'));
  f.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run('2026-06-10', JSON.stringify({ USD: 1, CNY: 7.25 }), 'plugin:dev.example.fx');
  assert.equal(
    staleRow({ date: '2026-06-10', source: 'plugin:dev.example.fx', rates: JSON.stringify({ USD: 1, CNY: 7.25 }) }, new Set(['USD', 'CNY', 'EUR'])),
    false,
  );
  assert.equal(
    staleRow({ date: '2026-06-10', source: 'fictional-detail-fixtures', rates: JSON.stringify({ USD: 1, CNY: 7.25 }) }, new Set(['USD', 'CNY', 'XCD'])),
    false,
  );
  assert.equal(staleRow({ date: '2023-06-12', source: 'ecb', rates: JSON.stringify({ USD: 1, CNY: 7.25 }) }, new Set(['USD', 'CNY', 'AED'])), false);

  t.mock.method(globalThis, 'fetch', async () => Response.json({ usd: fullCurrencyApiUsd(7.99) }));
  const r1 = await backfill(f.env, await loadState(f.env, false));
  const pluginRow = f.db.prepare('SELECT source, rates FROM fx_daily WHERE date = ?').get('2026-06-10') as { source: string; rates: string };
  assert.equal(pluginRow.source, 'plugin:dev.example.fx');
  assert.equal(JSON.parse(pluginRow.rates).CNY, 7.25);
  assert.ok(r1.filled >= 1);

  f.db.prepare('DELETE FROM fx_daily WHERE date = ?').run('2026-06-15');
  const st = await loadState(f.env, false);
  let seq = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ usd: fullCurrencyApiUsd(++seq === 1 ? 7.18 : 7.88) }));
  const [a, b] = await Promise.all([backfill(f.env, st), backfill(f.env, st)]);
  assert.deepEqual([a.filled, b.filled].sort(), [0, 1]);
  const winner = f.db.prepare('SELECT rates FROM fx_daily WHERE date = ?').get('2026-06-15') as { rates: string };
  assert.ok(JSON.parse(winner.rates).CNY === 7.18 || JSON.parse(winner.rates).CNY === 7.88);
});

test('历史回填合并保留已有汇率与来源，修复 2024-03-02 起缺币种的大表及同步来源行', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, baseCurrency: 'USD', timezone: 'UTC' });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T04:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', { ...sub('s1', '2026-06-10'), currency: 'AED' });

  const partial: Record<string, number> = { USD: 1, CNY: 7.2, EUR: 0.92, GBP: 0.78, JPY: 155, NGN: 1500 };
  for (const code of CURRENCIES) if (code !== 'AED') partial[code] ??= 1.5;
  f.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run('2026-06-10', JSON.stringify(partial), 'currency-api');
  const completeDay = { ...Object.fromEntries(Object.entries(fullCurrencyApiUsd(7.2)).map(([k, v]) => [k.toUpperCase(), v])), AED: 3.67 };
  f.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run('2026-06-15', JSON.stringify(completeDay), 'currency-api');

  const revBefore = await getRev(f.env);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('currency-api')) return new Response('unavailable', { status: 503 });
    if (url.includes('frankfurter.dev')) return Response.json({ rates: { USD: 1, CNY: 7.2, EUR: 0.92, GBP: 0.78 } });
    return new Response('not found', { status: 404 });
  });
  assert.equal((await backfill(f.env, await loadState(f.env, false))).filled, 0);
  assert.equal(await getRev(f.env), revBefore);

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('currency-api')) return new Response('unavailable', { status: 503 });
    if (url.includes('frankfurter.dev')) return Response.json({ rates: { USD: 1, CNY: 7.2, EUR: 0.92, GBP: 0.78, ISK: 138 } });
    return new Response('not found', { status: 404 });
  });
  assert.equal((await backfill(f.env, await loadState(f.env, false))).filled, 1);
  const afterMerge = f.db.prepare('SELECT source, rates FROM fx_daily WHERE date = ?').get('2026-06-10') as { source: string; rates: string };
  assert.equal(afterMerge.source, 'currency-api');
  assert.equal(JSON.parse(afterMerge.rates).NGN, 1500);
  assert.equal(JSON.parse(afterMerge.rates).ISK, 138);

  // 2024-03-02 起哪怕来源为 app / import 且已有 >=100 个币种，只要缺账本实需的 AED 就应补抓修复
  const bigNoAed: Record<string, number> = { USD: 1, CNY: 7.2, EUR: 0.92, GBP: 0.78, JPY: 155 };
  for (const c of Intl.supportedValuesOf('currency')) if (c !== 'AED') bigNoAed[c] ??= 1.5;
  assert.ok(Object.keys(bigNoAed).length >= 100);
  for (const src of ['app', 'import', 'currency-api']) {
    assert.equal(staleRow({ date: '2026-06-10', source: src, rates: JSON.stringify(bigNoAed) }, new Set(['USD', 'AED'])), true, src);
  }
  f.db.prepare('UPDATE fx_daily SET rates = ?, source = ? WHERE date = ?').run(JSON.stringify(bigNoAed), 'app', '2026-06-10');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ usd: { ...fullCurrencyApiUsd(7.2), aed: 3.67 } }));
  assert.equal((await backfill(f.env, await loadState(f.env, false))).filled, 1);
  assert.equal(toBaseOrNaN(await loadState(f.env, false), 367, 'AED', '2026-06-10', 'USD'), 100);
});

test('并发 refreshFx 发生 CAS 重试时较旧 fetchedAt 不会覆写较新 kv.fx，并返回最终生效汇率表', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T04:21:45.143Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T03:00:00.000Z' });

  let batchStarted!: () => void;
  let releaseBatch!: () => void;
  const started = new Promise<void>((r) => (batchStarted = r));
  const release = new Promise<void>((r) => (releaseBatch = r));
  let paused = false;
  const envA = {
    ...f.env,
    DB: {
      prepare: f.env.DB.prepare.bind(f.env.DB),
      async batch(stmts: Parameters<Env['DB']['batch']>[0]) {
        if (!paused) {
          paused = true;
          batchStarted();
          await release;
        }
        return f.env.DB.batch(stmts);
      },
    },
  } as unknown as Env;

  let call = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ CNY: ++call === 1 ? 7.11 : 7.33 }) }));

  const pA = refreshFx(envA);
  await started;
  t.mock.timers.setTime(Date.parse('2026-06-15T04:21:45.163Z'));
  const resB = await refreshFx(f.env);
  releaseBatch();
  const resA = await pA;

  assert.equal(resB.rates.CNY, 7.33);
  assert.equal(resA.rates.CNY, 7.33);
  const storedFx = await getKv<{ rates: Record<string, number>; fetchedAt: string }>(f.env, 'fx');
  assert.equal(storedFx?.rates.CNY, 7.33);
  assert.equal(storedFx?.fetchedAt, '2026-06-15T04:21:45.163Z');
});

test('历史回填完全缺失日期优先于不完整行，25 天不完整行可经 HTTP /api/fx/backfill 传 tried 翻页', async (t) => {
  const partialNoAed: Record<string, number> = { USD: 1, CNY: 7.2, EUR: 0.92, GBP: 0.78, JPY: 155 };
  for (const code of CURRENCIES) if (code !== 'AED') partialNoAed[code] ??= 1.5;
  const partialApiNoAed = Object.fromEntries(Object.entries(partialNoAed).map(([k, v]) => [k.toLowerCase(), v]));
  const partialApiWithAed = { ...partialApiNoAed, aed: 3.67 };

  const fA = fixture();
  t.after(() => fA.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(fA.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(fA.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T04:00:00.000Z' });
  await upsert(fA.env, 'subscriptions', 's1', { ...sub('s1', '2026-05-22'), currency: 'AED', cycle: { unit: 'day', every: 1 } });
  for (let i = 1; i < 25; i++) {
    fA.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run(addDays('2026-05-22', i), JSON.stringify(partialNoAed), 'currency-api');
  }
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
    Response.json({ usd: String(input).includes('2026-05-22') ? partialApiWithAed : partialApiNoAed }),
  );
  assert.equal((await backfill(fA.env, await loadState(fA.env, false))).filled, 1);
  assert.equal(JSON.parse((fA.db.prepare('SELECT rates FROM fx_daily WHERE date = ?').get('2026-05-22') as { rates: string }).rates).AED, 3.67);

  const fB = fixture();
  t.after(() => fB.db.close());
  await putKv(fB.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  await putKv(fB.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T04:00:00.000Z' });
  await upsert(fB.env, 'subscriptions', 's1', { ...sub('s1', '2026-05-22'), currency: 'AED', cycle: { unit: 'day', every: 1 } });
  for (let i = 0; i < 25; i++) {
    fB.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run(addDays('2026-05-22', i), JSON.stringify(partialNoAed), 'currency-api');
  }
  const token = 'backfill-session-token';
  fB.db.prepare('INSERT INTO sessions (token_hash, expires_at, last_seen_at) VALUES (?, ?, ?)').run(await sha256(token), Date.now() + 86_400_000, Date.now());
  const postBackfill = (body?: unknown) =>
    worker.fetch(
      new Request('https://subs.example.test/api/fx/backfill', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `sid=${token}`, origin: 'https://subs.example.test' },
        body: body ? JSON.stringify(body) : '',
      }),
      fB.env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
  const b1 = (await (await postBackfill()).json()) as { filled: number; untried: number; tried: string[] };
  assert.equal(b1.filled, 0);
  assert.equal(b1.untried, 1);
  assert.equal(b1.tried.length, 24);
  const b2 = (await (await postBackfill({ tried: b1.tried })).json()) as { filled: number; untried: number };
  assert.equal(b2.filled, 1);
  assert.equal(b2.untried, 0);
  assert.equal(JSON.parse((fB.db.prepare('SELECT rates FROM fx_daily WHERE date = ?').get('2026-05-22') as { rates: string }).rates).AED, 3.67);
});

test('settings 校验非法类型、多端 _implicit 补记防降级防互写，历史脏值不阻断定时维护且可自愈', async (t) => {
  assert.doesNotThrow(() =>
    implicitSettingsPatch(
      { settings: { siteUrl: 42 as unknown as string, languageSeen: 99 as unknown as string } },
      'ready',
      'zh-CN',
      'https://subs.example.test',
    ),
  );

  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC', channels: [], monthlyDigest: false, siteUrl: 42, languageSeen: 99 });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-01-01T00:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', sub('s1', '2026-06-10'));
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (String(input) === 'https://open.er-api.com/v6/latest/USD') {
      return Response.json({ result: 'success', base_code: 'USD', rates: liveRates({ CNY: 7.24 }) });
    }
    return Response.json({ usd: fullCurrencyApiUsd(7.24) });
  });
  const pending: Promise<unknown>[] = [];
  await assert.doesNotReject(() =>
    worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.parse('2026-06-15T05:00:00Z'), noRetry() {} } as ScheduledController, f.env, {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext),
  );
  await Promise.all(pending);
  assert.equal((await getKv<{ rates: Record<string, number> }>(f.env, 'fx'))?.rates.CNY, 7.24);

  const token = 'test-session-token';
  f.db.prepare('INSERT INTO sessions (token_hash, expires_at, last_seen_at) VALUES (?, ?, ?)').run(await sha256(token), Date.now() + 86_400_000, Date.now());
  const putSettings = (body: unknown) =>
    worker.fetch(
      new Request('https://subs.example.test/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `sid=${token}`, origin: 'https://subs.example.test' },
        body: JSON.stringify(body),
      }),
      f.env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );

  assert.equal((await putSettings({ siteUrl: 123 })).status, 400);
  assert.equal((await putSettings({ languageSeen: 'bad' })).status, 400);
  for (const badUrl of ['https://?x', 'https://foo bar', 'ftp://example.com']) {
    assert.equal((await putSettings({ siteUrl: badUrl })).status, 400, badUrl);
  }

  // 自愈脏值后，后续 HTTP 或另一语言不会降级或覆写
  assert.equal((await putSettings({ _implicit: true, siteUrl: 'https://subs.example.test', languageSeen: 'zh-CN' })).status, 200);
  const revAfterHeal = await getRev(f.env);
  assert.equal((await putSettings({ _implicit: true, siteUrl: 'http://192.168.1.2:8787', languageSeen: 'en' })).status, 200);
  assert.equal(await getRev(f.env), revAfterHeal);
  const s1 = await getKv<{ siteUrl?: string; languageSeen?: string; _implicit?: boolean }>(f.env, 'settings');
  assert.equal(s1?.siteUrl, 'https://subs.example.test');
  assert.equal(s1?.languageSeen, 'zh-CN');
  assert.equal('_implicit' in (s1 ?? {}), false);

  // 允许从 http:// 升级到 https://，但保留先到的 languageSeen
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC' });
  assert.equal((await putSettings({ _implicit: true, siteUrl: 'HTTP://192.168.1.2:8787/', languageSeen: 'en' })).status, 200);
  assert.equal((await putSettings({ _implicit: true, siteUrl: 'https://subs.example.test', languageSeen: 'zh-CN' })).status, 200);
  const s2 = await getKv<{ siteUrl?: string; languageSeen?: string }>(f.env, 'settings');
  assert.equal(s2?.siteUrl, 'https://subs.example.test');
  assert.equal(s2?.languageSeen, 'en');

  assert.equal((await putSettings({ siteUrl: null })).status, 200);
  assert.equal('siteUrl' in ((await getKv<Record<string, unknown>>(f.env, 'settings')) ?? {}), false);
});

test('损坏的历史汇率 JSON 不阻断状态、备份、定时维护与移动端同步，且保留插件行', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T05:00:00Z') });
  await putKv(f.env, 'settings', { ...DEFAULT_SETTINGS, timezone: 'UTC', channels: [], monthlyDigest: false });
  await putKv(f.env, 'fx', { ...FALLBACK_FX, fetchedAt: '2026-06-15T04:00:00.000Z' });
  await upsert(f.env, 'subscriptions', 's1', { ...sub('s1', '2026-06-10'), currency: 'USD', cycle: { unit: 'day', every: 1 } });
  for (const sql of enableSql('tokens')) f.db.exec(sql);
  f.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run('2026-06-10', '{', 'currency-api');
  f.db.prepare('INSERT INTO fx_daily (date, rates, source) VALUES (?, ?, ?)').run('2026-06-11', '{', 'plugin:dev.fx');
  assert.equal(staleRow({ date: '2026-06-10', source: 'currency-api', rates: '{' }, new Set(['USD'])), true);
  assert.equal(staleRow({ date: '2026-06-11', source: 'plugin:dev.fx', rates: '{' }, new Set(['USD'])), false);

  const token = 'corrupt-fx-token';
  f.db.prepare('INSERT INTO sessions (token_hash, expires_at, last_seen_at) VALUES (?, ?, ?)').run(await sha256(token), Date.now() + 86_400_000, Date.now());
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const authedGet = (path: string) => worker.fetch(new Request(`https://subs.example.test${path}`, { headers: { cookie: `sid=${token}` } }), f.env, ctx);
  assert.equal((await authedGet('/api/state')).status, 200);
  assert.equal((await authedGet('/api/fx/status')).status, 200);
  assert.equal((await authedGet('/api/backup')).status, 200);

  const pull1 = await changesSince(f.env, undefined);
  assert.ok(pull1.objects.some(([k]) => k === 'sub/s1'));
  assert.equal(
    pull1.objects.some(([k]) => k === 'fx/2026-06-11'),
    false,
  );

  t.mock.method(globalThis, 'fetch', async () => Response.json({ usd: fullCurrencyApiUsd(7.24) }));
  await assert.doesNotReject(() => warmFxOnBoot(f.env));
  const fixedRow = f.db.prepare('SELECT rates FROM fx_daily WHERE date = ?').get('2026-06-10') as { rates: string };
  assert.equal(JSON.parse(fixedRow.rates).CNY, 7.24);
  const pluginRow = f.db.prepare('SELECT source, rates FROM fx_daily WHERE date = ?').get('2026-06-11') as { source: string; rates: string };
  assert.equal(pluginRow.source, 'plugin:dev.fx');
  assert.equal(pluginRow.rates, '{');

  f.db.prepare('UPDATE fx_daily SET rates = ? WHERE date = ?').run(JSON.stringify({ USD: 1, CNY: 7.25 }), '2026-06-11');
  const pull2 = await changesSince(f.env, pull1.cookie);
  assert.ok(pull2.objects.some(([k, v]) => k === 'fx/2026-06-11' && (v as { source?: string })?.source === 'plugin:dev.fx'));
});
