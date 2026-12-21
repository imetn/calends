import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskForPublic } from './mask.ts';
import { PLUGIN_CHARGE_WINDOW_DAYS, maskForPlugin } from './plugin-mask.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

// 全部为虚构数据；带 LEAK 的字符串都是不允许出境的私密信息
const today = '2026-06-15';
const music: Subscription = {
  id: 'sub-music',
  name: 'Fictional Music',
  icon: 'data:image/png;base64,LEAKICON',
  url: 'https://music.example/LEAK-url',
  manageUrl: 'https://music.example/LEAK-manage',
  category: 'Music',
  tags: ['family'],
  price: 16,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2025-01-10',
  status: 'active',
  methodId: 'm-card',
  region: 'US',
  account: 'LEAK-account@example.test',
  notes: 'LEAK-note password=hunter2',
  payments: [
    { date: '2026-05-10', amount: 16, note: 'LEAK-payment-note', settled: { amount: 116, currency: 'CNY' }, funding: [{ methodId: 'm-card', amount: 16 }] },
    { date: '2026-06-10', amount: 16, kind: 'adjust', note: 'LEAK-adjust' },
  ],
  share: {
    role: 'owner',
    seats: 4,
    members: [
      {
        id: 'mem-1',
        name: 'LEAK-member-name',
        share: 4,
        contactVia: 'Telegram',
        contact: '@LEAK_contact',
        account: 'LEAK-member-account',
        source: 'LEAK-group',
      },
    ],
  },
  perks: [{ id: 'perk-1', name: 'LEAK-perk' } as never],
  resales: [{ id: 'resale-1', date: '2026-02-01', amount: 3, currency: 'USD', note: 'LEAK-resale' } as never],
  meters: [{ id: 'meter-1', name: 'LEAK-meter', unit: 'kWh' } as never],
  readings: [{ meterId: 'meter-1', date: '2026-05-01', value: 1, note: 'LEAK-reading' } as never],
};
const proxied: Subscription = {
  id: 'sub-proxy',
  name: "LEAK-Mom's streaming",
  category: 'Video',
  tags: [],
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2025-03-01',
  status: 'active',
  proxy: { forName: 'LEAK-proxy-person', contactVia: 'WeChat', contact: 'LEAK-proxy-contact', note: 'LEAK-proxy-note' },
};
const state = (): AppState => ({
  subscriptions: [music, proxied],
  methods: [
    {
      id: 'm-card',
      name: 'Fictional Visa',
      kind: 'credit',
      currency: 'USD',
      region: 'US',
      last4: '4242',
      phone: 'LEAK-phone-13800000000',
      notes: 'LEAK-method-note',
      balance: 98765,
      topUps: [{ date: '2026-01-01', amount: 50, note: 'LEAK-topup' } as never],
      logo: 'https://bank.example/LEAK-logo.png',
    },
  ],
  people: [{ id: 'p1', name: 'LEAK-person', contact: 'LEAK-person-contact', note: 'LEAK-person-note' }],
  files: [{ id: 'f1', name: 'LEAK-invoice.pdf', mime: 'application/pdf', size: 1, subId: 'sub-music' } as never],
  prefs: { theme: 'dark', LEAK: 'pref' } as never,
  settings: {
    ...DEFAULT_SETTINGS,
    baseCurrency: 'USD',
    timezone: 'UTC',
    displayName: 'LEAK-owner-name',
    icsToken: 'LEAK-ics-token-0123456789abcdef',
    channels: [{ id: 'tg', name: 'tg', kind: 'telegram', enabled: true, config: { token: 'LEAK-bot-token', chatId: 'LEAK-chat' } }],
  },
  fx: { base: 'USD', rates: { USD: 1, CNY: 7.2, EUR: 0.9, bogus: 3, XXX: -1 } as Record<string, number>, fetchedAt: '2026-06-15T00:00:00.000Z' },
});

const ALL = ['overview:summary', 'subscriptions:summary', 'subscriptions:charges', 'methods:summary', 'fx:rates'];

test('maskForPlugin：私有投影不含任何备注、账号、合租成员、代付对象、文件与令牌', () => {
  const out = maskForPlugin(state(), ALL, 'app', { today });
  const json = JSON.stringify(out);
  assert.ok(!json.includes('LEAK'), json.match(/.{0,40}LEAK.{0,40}/)?.[0]);
  assert.ok(!json.includes('hunter2'));
  assert.ok(!json.includes('4242'), 'last4 不出境');
  assert.ok(!json.includes('98765'), '余额不出境');
  assert.ok(!json.includes('116'), '实扣币种金额不出境');
  assert.deepEqual(Object.keys(out).sort(), ['charges', 'chargesTruncated', 'fx', 'methods', 'overview', 'subscriptions']);
  assert.equal(out.chargesTruncated, false);
});

test('maskForPlugin：subscriptions:summary 逐字段构造，剥离敏感字段与代付订阅', () => {
  const { subscriptions } = maskForPlugin(state(), ['subscriptions:summary'], 'app', { today });
  assert.deepEqual(subscriptions, [
    {
      id: 'sub-music',
      name: 'Fictional Music',
      category: 'Music',
      tags: ['family'],
      price: 16,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      status: 'active',
      start: '2025-01-10',
      region: 'US',
      methodId: 'm-card',
      shared: true,
    },
  ]);
  // 返回的是新对象：改动投影不会写回账本
  const src = state();
  const proj = maskForPlugin(src, ['subscriptions:summary'], 'app', { today }).subscriptions!;
  proj[0].tags.push('x');
  proj[0].cycle.every = 9;
  assert.deepEqual(src.subscriptions[0].tags, ['family']);
  assert.equal(src.subscriptions[0].cycle.every, 1);
});

test('maskForPlugin：subscriptions:charges 只给时间窗内的金额流水', () => {
  const { charges } = maskForPlugin(state(), ['subscriptions:charges'], 'app', { today, from: '2026-05-01', to: '2026-06-30' });
  assert.ok(charges!.length >= 2);
  for (const c of charges!) {
    assert.deepEqual(
      Object.keys(c).filter((k) => !['subscriptionId', 'date', 'amount', 'currency', 'projected', 'kind'].includes(k)),
      [],
    );
    assert.ok(c.date >= '2026-05-01' && c.date <= '2026-06-30');
    assert.equal(c.subscriptionId, 'sub-music', '代付订阅不出境');
  }
  assert.ok(charges!.some((c) => c.date === '2026-05-10' && c.amount === 16 && c.currency === 'USD' && !c.projected));
  // 时间窗最长 3 年
  const wide = maskForPlugin(state(), ['subscriptions:charges'], 'app', { today, from: '1990-01-01', to: today }).charges!;
  const earliest = new Date(Date.parse(`${today}T00:00:00Z`) - PLUGIN_CHARGE_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  assert.ok(wide.every((c) => c.date >= earliest));
});

test('maskForPlugin：methods:summary 与 fx:rates 只留白名单字段', () => {
  const { methods, fx } = maskForPlugin(state(), ['methods:summary', 'fx:rates'], 'app', { today });
  assert.deepEqual(methods, [{ id: 'm-card', name: 'Fictional Visa', kind: 'credit', currency: 'USD', region: 'US' }]);
  assert.deepEqual(fx, { base: 'USD', rates: { USD: 1, CNY: 7.2, EUR: 0.9 }, fetchedAt: '2026-06-15T00:00:00.000Z' });
});

test('maskForPlugin：overview:summary 汇率缺失时月成本为 null 而不是 0', () => {
  const { overview } = maskForPlugin(state(), ['overview:summary'], 'app', { today });
  // 月成本是我承担的部分：16 扣掉合租成员的 4，与总览页同一口径
  assert.deepEqual(overview, { baseCurrency: 'USD', today, subscriptionCount: 1, activeCount: 1, monthly: 12 });
  const noFx = { ...state(), settings: { ...state().settings, baseCurrency: 'JPY' } };
  assert.equal(maskForPlugin(noFx, ['overview:summary'], 'app', { today }).overview!.monthly, null);
});

test('maskForPlugin：公开上下文强制取交集，只给 maskForPublic 的结果', () => {
  const s = { ...state(), settings: { ...state().settings, publicView: true } };
  assert.deepEqual(maskForPlugin(s, ALL, 'public', { today }), {});
  const out = maskForPlugin(s, [...ALL, 'public:projected'], 'public', { today });
  assert.deepEqual(Object.keys(out), ['public']);
  assert.deepEqual(out.public, maskForPublic(s));
  const json = JSON.stringify(out);
  for (const secret of [
    'LEAK-note',
    'LEAK-account',
    'LEAK-member',
    '@LEAK_contact',
    'LEAK-proxy',
    'LEAK-phone',
    'LEAK-ics',
    'LEAK-bot-token',
    'LEAK-invoice',
    'LEAK-person',
  ])
    assert.ok(!json.includes(secret), secret);
});

test('maskForPlugin：未授权与不认识的权限、非法上下文均 fail-closed', () => {
  assert.deepEqual(maskForPlugin(state(), [], 'app', { today }), {});
  assert.deepEqual(maskForPlugin(state(), ['ledger:read:all', 'files:read', '__proto__'], 'cron', { today }), {});
  assert.deepEqual(maskForPlugin(state(), ALL, 'evil' as unknown as 'app', { today }), {});
  assert.deepEqual(maskForPlugin(state(), ALL, '' as unknown as 'app', { today }), {});
  // public 投影里的 fx 是独立副本，修改不会污染宿主
  const src = { ...state(), settings: { ...state().settings, publicView: true } };
  const pub = maskForPlugin(src, ['public:projected'], 'public', { today }).public!;
  pub.fx.rates.USD = 999;
  assert.equal(src.fx.rates.USD, 1);
  // 非法日期回退到默认窗口，不抛错
  const res = maskForPlugin(state(), ['subscriptions:charges'], 'app', { today, from: '2024-13-45', to: '2026-02-30' });
  assert.equal(res.chargesTruncated, false);
});
