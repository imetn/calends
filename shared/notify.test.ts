import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { buildDaily, runScheduled, sendDigest, type Digest } from '../worker/notify.ts';
import { sendTo } from '../worker/channels.ts';
import { renderEmail } from '../worker/email.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import type { Env } from '../worker/env.ts';
import { DEFAULT_SETTINGS, type AppState } from './types.ts';
import { FALLBACK_FX } from './billing.ts';
import { flatten, setLocale } from './i18n.ts';

const messages = {};
for (const ns of ['core', 'common', 'notify']) flatten(ns, JSON.parse(readFileSync(new URL(`./locales/en/${ns}.json`, import.meta.url), 'utf8')), messages);
setLocale('en', [messages]);
const channel = (id = 'email') => ({ id, name: id, kind: 'email' as const, enabled: true, config: { to: `${id}@example.test` } });
const state = (): AppState => ({
  subscriptions: [],
  methods: [],
  settings: { ...DEFAULT_SETTINGS, channels: [channel()], monthlyDigest: false },
  fx: FALLBACK_FX,
});
const digest: Digest = { key: 'daily:2026-01-01', date: '2026-01-01', kind: 'daily', subject: 'Original reminder', intro: 'Saved snapshot', sections: [] };

/** 真 SQLite 执行迁移、去重和重试 SQL；邮件绑定只收集调用，不进行网络访问。 */
function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) for (const sql of m.statements) db.exec(sql);
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  let fxReads = 0;
  const countFxRead = (sql: string, args: Array<string | number | null>) => {
    if ((sql.includes('SELECT value FROM kv') && args[0] === 'fx') || sql.includes("SELECT key, value FROM kv WHERE key IN ('settings', 'fx'")) fxReads++;
  };
  const prepare = (sql: string) => {
    let args: Array<string | number | null> = [];
    const stmt = {
      bind(...values: typeof args) {
        args = values;
        return stmt;
      },
      async first() {
        countFxRead(sql, args);
        return db.prepare(sql).get(...args) ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...args) };
      },
      async run() {
        countFxRead(sql, args);
        const query = db.prepare(sql);
        if (query.columns().length) return { results: query.all(...args) };
        return { results: [], meta: { changes: Number(query.run(...args).changes) } };
      },
    };
    return stmt;
  };
  const sent: Array<{ to: string; subject: string }> = [];
  let fails = true;
  let failTo = '';
  let hang = false;
  const env = {
    DB: {
      prepare,
      async batch(stmts: Array<ReturnType<typeof prepare>>) {
        return Promise.all(stmts.map((s) => s.run()));
      },
    },
    MAIL_FROM: 'calends@example.test',
    SITE_URL: 'https://example.test',
    EMAIL: {
      async send(msg: { to: string; subject: string }) {
        sent.push(msg);
        // 模拟发送途中 Worker 被中止：这次调用永远不会返回
        if (hang) return new Promise(() => {});
        if (fails || msg.to === failTo) throw new Error('fixture failure');
      },
    },
  } as unknown as Env;
  return {
    db,
    env,
    sent,
    get fxReads() {
      return fxReads;
    },
    success() {
      fails = false;
      hang = false;
    },
    hang() {
      hang = true;
    },
    failOnly(to: string) {
      fails = false;
      failTo = to;
    },
  };
}

test('11. 全渠道失败后在后续整点补发最多三次，跨日使用原快照，重复任务不多发', async () => {
  const f = fixture();
  try {
    const st = state();
    const now = Date.parse('2026-01-01T23:45Z');
    await Promise.all([sendDigest(f.env, st, digest, { now }), sendDigest(f.env, st, digest, { now })]);
    assert.equal(f.sent.length, 1);
    await runScheduled(f.env, st, now + 1);
    assert.equal(f.sent.length, 1);
    for (let i = 0; i < 3; i++) {
      const tick = Date.parse('2026-01-02T00:00Z') + i * 3_600_000;
      await Promise.all([runScheduled(f.env, st, tick), runScheduled(f.env, st, tick)]);
      assert.equal(f.sent.length, i + 2);
      await runScheduled(f.env, st, tick + 900_000);
      assert.equal(f.sent.length, i + 2);
    }
    f.success();
    await runScheduled(f.env, st, Date.parse('2026-01-02T05:00Z'));
    assert.equal(f.sent.length, 4);
    const row = f.db.prepare('SELECT * FROM notify_log').get()!;
    assert.equal(row.attempts, 4);
    assert.equal(row.status, 'failed');
    assert.equal(JSON.parse(String(row.digest)).date, '2026-01-01');
    assert.ok(f.sent.every((s) => s.subject === digest.subject));
  } finally {
    f.db.close();
  }
});

test('11. 重试成功即停止，任一渠道成功也不重发给成功渠道', async () => {
  const f = fixture();
  try {
    const st = state();
    const now = Date.parse('2026-01-01T23:45Z');
    await sendDigest(f.env, st, digest, { now });
    f.success();
    await runScheduled(f.env, st, Date.parse('2026-01-02T00:00Z'));
    await runScheduled(f.env, st, Date.parse('2026-01-02T01:00Z'));
    assert.equal(f.sent.length, 2);
    assert.equal(f.db.prepare('SELECT status FROM notify_log').get()!.status, 'sent');
    st.settings.channels!.push(channel('broken'));
    f.failOnly('broken@example.test');
    await sendDigest(f.env, st, { ...digest, key: 'partial' }, { now });
    await runScheduled(f.env, st, Date.parse('2026-01-02T02:00Z'));
    assert.equal(f.sent.length, 4);
    assert.equal(f.db.prepare("SELECT status FROM notify_log WHERE dedupe_key='partial'").get()!.status, 'partial 1/2');
  } finally {
    f.db.close();
  }
});

test('发送途中崩溃留下的 sending 在租约过后会被重新发送，租约内不重复发送', async () => {
  const f = fixture();
  try {
    const st = state();
    const now = Date.parse('2026-01-01T09:00Z');
    f.hang();
    void sendDigest(f.env, st, digest, { now });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.db.prepare('SELECT status FROM notify_log').get()!.status, 'sending');
    f.success();
    await runScheduled(f.env, st, now + 5 * 60_000);
    assert.equal(f.sent.length, 1);
    await runScheduled(f.env, st, now + 11 * 60_000);
    assert.equal(f.sent.length, 2);
    const row = f.db.prepare('SELECT status, attempts FROM notify_log').get()!;
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 2);
  } finally {
    f.db.close();
  }
});

test('12. 半小时/45 分钟/负偏移时区在本地 09:00 首轮发送，一天只发送一次', async () => {
  for (const [tz, first] of [
    ['Asia/Kolkata', '2026-01-02T03:30Z'],
    ['Asia/Kathmandu', '2026-01-02T03:15Z'],
    ['Australia/Adelaide', '2026-01-01T22:30Z'],
    ['America/St_Johns', '2026-01-02T12:30Z'],
  ]) {
    const f = fixture();
    try {
      f.success();
      const st = state();
      st.settings.timezone = tz;
      st.subscriptions = [
        {
          id: 's',
          name: 'Renewal',
          price: 10,
          currency: 'USD',
          cycle: { unit: 'day', every: 1 },
          start: '2026-01-01',
          status: 'active',
          category: 'Tools',
          tags: [],
          remindDays: 0,
        },
      ];
      const at = Date.parse(first);
      await runScheduled(f.env, st, at - 900_000);
      assert.equal(f.sent.length, 0, tz);
      await runScheduled(f.env, st, at);
      assert.equal(f.sent.length, 1, tz);
      for (let i = 1; i < 4; i++) await runScheduled(f.env, st, at + i * 900_000);
      assert.equal(f.sent.length, 1, tz);
      await runScheduled(f.env, st, at + 86_400_000);
      assert.equal(f.sent.length, 2, tz);
    } finally {
      f.db.close();
    }
  }
});

test('12. Cloudflare 与 Docker 都为每刻钟；维护任务每小时只执行一次', async () => {
  const config = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.ok(config('../wrangler.jsonc').includes('"*/15 * * * *"'));
  assert.ok(config('../docker/entrypoint.mjs').includes("const CRON = '*/15 * * * *'"));
  registerHooks({
    load(url, ctx, next) {
      if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
      return next(url, ctx);
    },
  });
  const { default: worker } = await import('../worker/index.ts');
  const f = fixture();
  try {
    f.db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run('fx', JSON.stringify({ ...FALLBACK_FX, fetchedAt: new Date().toISOString() }));
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        tasks.push(p);
      },
    } as ExecutionContext;
    const at = Date.parse('2026-01-02T04:00Z');
    for (let i = 0; i < 4; i++) await worker.scheduled({ scheduledTime: at + i * 900_000 } as ScheduledController, f.env, ctx);
    await Promise.all(tasks);
    // 每轮 loadState 读一次汇率，只有整点维护额外读一次。
    assert.equal(f.fxReads, 5);
    assert.equal(tasks.length, 0);
  } finally {
    f.db.close();
  }
});

test('13. 合租收款提醒仅包含已加入且未退出的成员', () => {
  const st = state();
  st.subscriptions = [
    {
      id: 's',
      name: 'Plan',
      category: 'Tools',
      tags: [],
      price: 30,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-01',
      status: 'active',
      remindDays: 0,
      share: {
        role: 'owner',
        seats: 5,
        since: '2026-01-02',
        members: [
          { id: 'live', name: 'Live', share: 10, joined: '2026-01-02', left: '2026-01-03' },
          { id: 'future', name: 'Future', share: 10, joined: '2026-01-03' },
          { id: 'left', name: 'Left', share: 10, left: '2026-01-02' },
          { id: 'free', name: 'Free', share: 10, exempt: true },
        ],
      },
    },
  ];
  const text = JSON.stringify(buildDaily(st, '2026-01-02'));
  assert.ok(text.includes('Live'));
  for (const name of ['Future', 'Left', 'Free']) assert.ok(!text.includes(name), text);
});

test('合租提醒与首期应收一致，免费首期跳至统一收款日', () => {
  const st = state();
  st.settings.collectCurrency = 'CNY';
  st.subscriptions = [
    {
      id: 'collection',
      name: 'Fictional sharing',
      category: 'Tools',
      tags: [],
      price: 200,
      currency: 'CNY',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-17',
      status: 'active',
      share: {
        role: 'owner',
        seats: 3,
        since: '2026-01-17',
        members: [{ id: 'jj', name: 'Test JJ', share: 10, fee: 40.67, feeCurrency: 'CNY', billEvery: 6, joined: '2026-10-20' }],
      },
    },
  ];
  const m = st.subscriptions[0].share!.members[0];
  const first = JSON.stringify(buildDaily(st, '2026-10-20'));
  assert.ok(first.includes('19.67'), first);
  m.firstPeriod = 'free';
  assert.ok(!JSON.stringify(buildDaily(st, '2026-10-20') ?? null).includes('Test JJ'));
  assert.ok(JSON.stringify(buildDaily(st, '2027-01-17')).includes('40.67'));
  m.firstPeriod = 'prorate';
  m.receipts = [{ id: 'r1', date: '2026-10-20', amount: 19.67, currency: 'CNY', periods: ['2026-10-20'] }];
  assert.ok(JSON.stringify(buildDaily(st, '2027-01-14')).includes('Test JJ'));
  assert.ok(!JSON.stringify(buildDaily(st, '2027-01-20') ?? null).includes('Test JJ'));
});

test('余额到期作废：提前天数当天提醒，写明到期日与作废金额', () => {
  const st = state();
  st.methods = [{ id: 'sim', name: 'Fictional SIM', kind: 'phone', currency: 'PHP', balance: 300, balanceAsOf: '2026-01-01', balanceExpires: '2026-01-31' }];
  const due = JSON.stringify(buildDaily(st, '2026-01-01'));
  assert.ok(due.includes('Fictional SIM balance expiring'), due);
  assert.match(due, /about ₱300\.00 will be forfeited/);
  // 30/14/7/3/1/0 天档提醒，其余日子与到期后不提醒
  const on = (d: string) => JSON.stringify(buildDaily(st, d) ?? '').includes('balance expiring');
  assert.deepEqual(['2026-01-02', '2026-01-17', '2026-01-24', '2026-01-28', '2026-01-30', '2026-01-31', '2026-02-01'].map(on), [
    false,
    true,
    true,
    true,
    true,
    true,
    false,
  ]);

  // 到期后的余额不足提醒：写明作废的钱，不把它说成已扣
  st.subscriptions = [
    {
      id: 'plan',
      name: 'Fictional data plan',
      category: 'Tools',
      tags: [],
      price: 100,
      currency: 'PHP',
      cycle: { unit: 'month', every: 1 },
      start: '2025-12-05',
      status: 'active',
      methodId: 'sim',
    },
  ];
  const short = JSON.stringify(buildDaily(st, '2026-02-02'));
  assert.match(short, /₱200\.00 expired on Jan 31/, short);
  assert.doesNotMatch(short, /charged since/);

  // 到期日还没到、断供在到期之后：不足提醒不说「已作废」，也不说「已扣」
  st.methods[0] = { ...st.methods[0], balanceExpires: '2026-02-10' };
  const ahead = JSON.stringify(buildDaily(st, '2026-02-03'));
  assert.match(ahead, /left by Mar 5/, ahead);
  assert.doesNotMatch(ahead, /expired on|charged since/);
});

test('默认提醒设为关闭：跟随默认的订阅不提醒，单独设了天数的照常提醒；设置页与订阅提醒共用同一组天数并可关闭', () => {
  const st = state();
  st.settings = { ...st.settings, remindDays: -1 };
  const trial = (id: string, name: string, remindDays?: number) => ({
    id,
    name,
    category: 'Tools',
    tags: [],
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month' as const, every: 1 },
    start: '2025-12-01',
    status: 'trial' as const,
    trialEnd: '2026-01-02',
    ...(remindDays == null ? {} : { remindDays }),
  });
  st.subscriptions = [trial('a', 'FollowsDefault'), trial('b', 'OwnReminder', 0)];
  const text = JSON.stringify(buildDaily(st, '2026-01-02'));
  assert.ok(text.includes('OwnReminder'), text);
  assert.ok(!text.includes('FollowsDefault'), text);
  const settings = readFileSync(new URL('../app/src/views/Settings.tsx', import.meta.url), 'utf8');
  const editor = readFileSync(new URL('../app/src/views/editor/Sections.tsx', import.meta.url), 'utf8');
  assert.match(settings, /REMIND_DAYS\.map[\s\S]{0,200}\{ value: -1, label: t\('settings\.remind\.never'\) \}/);
  assert.match(editor, /REMIND_DAYS\.map[\s\S]{0,200}\{ value: '-1', label: t\('editor\.remind\.never'\) \}/);
  assert.match(editor, /remindDays < 0[\s\S]{0,80}editor\.remind\.defaultNever/);
});

test('合同续约提醒按合同期自己的提前天数，扣款提醒关掉也照发；ICS 单独成事件', async () => {
  const st = state();
  st.settings.remindDays = 3;
  const insurance = {
    id: 'ins',
    name: 'Fictional Insurance',
    category: 'Insurance',
    tags: [],
    price: 120,
    currency: 'USD',
    cycle: { unit: 'month' as const, every: 1 },
    start: '2026-01-17',
    status: 'active' as const,
    remindDays: -1,
    contract: { start: '2026-01-17', term: { unit: 'year' as const, every: 1 }, noticeDays: 30 },
  };
  st.subscriptions = [insurance];
  const daily = buildDaily(st, '2026-12-18');
  assert.equal(daily?.sections.length, 1);
  assert.equal(daily!.sections[0].heading, 'Contract renewals');
  assert.match(daily!.sections[0].rows[0].sub, /Contract renews in 30 days/);
  assert.match(daily!.title, /Fictional Insurance contract renews in 30 days/);
  // 提前多天时前一天再提醒一次，其余日子不提醒
  assert.ok(buildDaily(st, '2027-01-16'));
  assert.equal(buildDaily(st, '2026-12-19'), undefined);
  // 不续约：到期提醒按合同最后一天（1-16）倒数，括号里的日期与天数一致
  st.subscriptions = [{ ...insurance, contract: { ...insurance.contract, renew: 'none' as const } }];
  assert.equal(buildDaily(st, '2026-12-18'), undefined);
  assert.match(buildDaily(st, '2026-12-17')!.sections[0].rows[0].sub, /Contract ends in 30 days \(.*16/);
  // 暂停中续约当天也不提醒
  st.subscriptions = [{ ...insurance, contract: { ...insurance.contract, noticeDays: 0 }, status: 'paused' as const, pausedAt: '2026-11-01' }];
  assert.equal(buildDaily(st, '2027-01-17'), undefined);
  // 没设提前天数不提醒
  st.subscriptions = [{ ...insurance, contract: { start: '2026-01-17', term: { unit: 'year' as const, every: 1 } } }];
  assert.equal(buildDaily(st, '2027-01-17'), undefined);
  const { buildIcs } = await import('../worker/ics.ts');
  st.subscriptions = [{ ...insurance, start: addMonthsBack(), contract: { ...insurance.contract, start: addMonthsBack() } }];
  const ics = buildIcs(st, 'https://fictional.example');
  assert.match(ics, /UID:ins-contract-\d{8}@fictional\.example/);
  assert.ok(ics.includes('TRIGGER:-P29DT15H'));
});
const addMonthsBack = () => {
  const d = new Date();
  return `${d.getUTCFullYear() - 1}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-15`;
};

test('自定义 Webhook 负载附带与邮件渠道一致的 html 正文，并保留 text 与 markdown', async () => {
  const st = state();
  st.subscriptions = [
    {
      id: 'sub-1',
      name: 'Fictional Stream',
      category: 'Tools',
      tags: [],
      price: 12.99,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-04',
      status: 'active',
      icon: '/ai/claude.svg',
    },
  ];
  const d = buildDaily(st, '2026-11-01')!;
  assert.ok(d);
  const site = 'https://calends.example.test';
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  try {
    await sendTo(
      { SITE_URL: site } as Env,
      { id: 'wh', name: 'SMTP relay', kind: 'webhook', enabled: true, config: { url: 'https://relay.example.test/hook', header: 'Authorization: Bearer tok' } },
      d,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://relay.example.test/hook');
  assert.equal(calls[0].headers.Authorization, 'Bearer tok');
  const payload = calls[0].body;
  assert.equal(payload.subject, d.subject);
  assert.equal(payload.intro, d.intro);
  assert.equal(payload.kind, 'daily');
  assert.equal(payload.url, `${site}/`);
  assert.equal(typeof payload.text, 'string');
  assert.equal(typeof payload.markdown, 'string');
  assert.equal(payload.html, renderEmail(d, site).html);
  assert.equal(payload.inlineHtml, payload.html);
  assert.deepEqual(payload.attachments, []);
  assert.match(String(payload.html), /<!DOCTYPE html>/);
  assert.ok(String(payload.html).includes(`${site}/icons/icon-192.png`));
  assert.ok(String(payload.html).includes(`${site}/mail/ai/claude.png`));
  assert.match(String(payload.html), /\$12\.99/);
});

test('自定义 Webhook 有静态资源绑定时同时提供 inlineHtml 与 CID base64 附件，内网 SITE_URL 也能正常内嵌图标', async () => {
  const st = state();
  st.subscriptions = [
    {
      id: 'sub-1',
      name: 'Fictional Claude',
      category: 'AI',
      tags: [],
      price: 20,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-04',
      status: 'active',
      icon: '/ai/claude.svg',
    },
    {
      id: 'sub-2',
      name: 'Fictional Stream',
      category: 'Tools',
      tags: [],
      price: 15,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-04',
      status: 'active',
      icon: '/brands/netflix.webp',
    },
    {
      id: 'sub-3',
      name: 'External Icon',
      category: 'Tools',
      tags: [],
      price: 5,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-04',
      status: 'active',
      icon: 'https://cdn.example.test/ext.png',
    },
  ];
  const d = buildDaily(st, '2026-11-01')!;
  assert.ok(d);
  const site = 'http://192.168.1.50:8787';
  const pub = new URL('../app/public/', import.meta.url);
  const assets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      const bytes = readFileSync(new URL(pathname.slice(1), pub));
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': pathname.endsWith('.webp') ? 'image/webp' : 'image/png', 'content-length': String(bytes.byteLength) },
      });
    },
  } as unknown as Fetcher;

  const calls: Array<{ body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  try {
    await sendTo(
      { SITE_URL: site, ASSETS: assets } as Env,
      { id: 'wh', name: 'Local SMTP relay', kind: 'webhook', enabled: true, config: { url: 'http://127.0.0.1:9000/hook' } },
      d,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(calls.length, 1);
  const payload = calls[0].body as {
    html: string;
    inlineHtml: string;
    attachments: Array<{ cid: string; filename: string; contentType: string; encoding: string; content: string }>;
  };
  // html 保持原有绝对地址格式，兼容不处理附件的旧消费方
  assert.equal(payload.html, renderEmail(d, site).html);
  assert.ok(payload.html.includes(`${site}/icons/icon-192.png`));
  assert.ok(payload.html.includes(`${site}/mail/ai/claude.png`));
  assert.ok(payload.html.includes(`${site}/brands/netflix.webp`));
  // inlineHtml 把所有站内资源改写成 cid:，并保留公网外链图片
  assert.ok(payload.inlineHtml.includes('src="cid:calends-logo@calends"'));
  assert.ok(payload.inlineHtml.includes('src="cid:mail-ai-claude@calends"'));
  assert.ok(payload.inlineHtml.includes('src="cid:brands-netflix@calends"'));
  assert.ok(payload.inlineHtml.includes('src="https://cdn.example.test/ext.png"'));
  assert.ok(!payload.inlineHtml.includes(`src="${site}/`));
  // attachments 与 inlineHtml 里的 cid 一一对应
  const cidsInHtml = [...new Set([...payload.inlineHtml.matchAll(/src="cid:([^"]+)"/g)].map((m) => m[1]))];
  assert.deepEqual(
    payload.attachments.map((a) => a.cid),
    cidsInHtml,
  );
  assert.equal(payload.attachments[0].filename, 'icon-192.png');
  assert.equal(payload.attachments[0].contentType, 'image/png');
  assert.equal(payload.attachments[0].encoding, 'base64');
  assert.deepEqual(Buffer.from(payload.attachments[0].content, 'base64'), readFileSync(new URL('icons/icon-192.png', pub)));
});

test('email 渠道：声明 supportsInlineAttachments 时自动传 CID 附件；校验收件人并透传配置诊断错误', async () => {
  const pub = new URL('../app/public/', import.meta.url);
  const assets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      if (pathname === '/icons/icon-192.png') {
        const bytes = readFileSync(new URL('icons/icon-192.png', pub));
        return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('missing', { status: 404 });
    },
  } as unknown as Fetcher;

  const sent: Array<{ html: string; attachments?: Array<{ contentId?: string; disposition: string; type: string }> }> = [];
  await sendTo(
    {
      SITE_URL: '',
      ASSETS: assets,
      MAIL_FROM: 'calends@example.test',
      EMAIL: {
        kind: 'smtp',
        supportsInlineAttachments: true,
        async send(msg) {
          sent.push(msg);
        },
      },
    } as unknown as Env,
    channel('owner'),
    digest,
  );
  assert.equal(sent.length, 1);
  assert.ok(sent[0].html.includes('src="cid:calends-logo@calends"'));
  assert.equal(sent[0].attachments?.length, 1);
  assert.equal(sent[0].attachments?.[0].contentId, 'calends-logo@calends');
  assert.equal(sent[0].attachments?.[0].disposition, 'inline');
  assert.equal(sent[0].attachments?.[0].type, 'image/png');

  // 非法或含 CRLF 的收件人拒绝发送
  await assert.rejects(
    sendTo(
      { MAIL_FROM: 'calends@example.test', EMAIL: { async send() {} } } as unknown as Env,
      { id: 'bad', name: 'Bad', kind: 'email', enabled: true, config: { to: 'ok@example.test\r\nBcc: evil@x.test' } },
      digest,
    ),
    /Invalid recipient email address/,
  );

  // 配置错误时返回可读诊断而非笼统未配置提示
  await assert.rejects(
    sendTo({ EMAIL_ERROR: 'SMTP_TLS must be one of: starttls, implicit, plain' } as unknown as Env, channel('owner'), digest),
    /SMTP_TLS must be one of/,
  );
});

test('飞书渠道：响应体读取中止或非 JSON 必须判定失败，不能当成发送成功', async () => {
  const larkChannel = {
    id: 'lk',
    name: 'Lark',
    kind: 'lark' as const,
    enabled: true,
    config: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test' },
  };
  const origFetch = globalThis.fetch;
  try {
    // 响应体读取抛 TimeoutError / AbortError
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new DOMException('aborted', 'TimeoutError');
      },
    })) as unknown as typeof fetch;
    await assert.rejects(sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest), /aborted/i);

    // 响应体为空或截断 JSON 必须失败
    globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;
    await assert.rejects(sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest), /invalid JSON/i);

    // HTTP 200 但缺少 code=0 / StatusCode=0（如反代/网关错误 JSON）必须失败
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'fixture gateway failure' }), { status: 200 })) as typeof fetch;
    await assert.rejects(sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest), /missing success code/i);
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    await assert.rejects(sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest), /missing success code/i);

    // StatusCode 非 0 必须失败
    globalThis.fetch = (async () => new Response(JSON.stringify({ StatusCode: 19021, StatusMessage: 'sign match fail' }), { status: 200 })) as typeof fetch;
    await assert.rejects(sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest), /StatusCode=19021/);

    // StatusCode=0 或 code=0 正常通过
    globalThis.fetch = (async () => new Response(JSON.stringify({ StatusCode: 0, StatusMessage: 'success' }), { status: 200 })) as typeof fetch;
    await sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest);
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 0, msg: 'success' }), { status: 200 })) as typeof fetch;
    await sendTo({ SITE_URL: 'https://example.test' } as Env, larkChannel, digest);
  } finally {
    globalThis.fetch = origFetch;
  }
});
