import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskForPublic } from './mask.ts';
import { PLUGIN_CHARGE_WINDOW_DAYS, maskForPlugin } from './plugin-mask.ts';
import { memberPaidThrough } from './carpool.ts';
import { DEFAULT_SETTINGS, type AppState, type ShareMember, type Subscription } from './types.ts';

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

// ---------- 成员名册与合租收款投影（只在 app 上下文） ----------

const peopleState = (): AppState => {
  const s = state();
  return {
    ...s,
    people: [
      { id: 'p-share', name: 'Fictional Member', contact: 'LEAK-share-contact', contactVia: 'Telegram', avatar: 'data:image/png;base64,LEAKAVATAR' },
      { id: 'p-proxy', name: 'LEAK-proxy-only', contact: 'LEAK-proxy-contact' },
      { id: 'p-both', name: 'Fictional Both', note: 'LEAK-both-note' },
      { id: 'p-free', name: 'Fictional Free' },
    ],
    subscriptions: [
      {
        ...music,
        share: {
          role: 'owner',
          seats: 4,
          rule: { billEvery: 1, fee: 4, currency: 'USD' },
          since: '2026-01-10',
          members: [
            {
              id: 'mem-1',
              personId: 'p-share',
              name: 'Fictional Member',
              share: 4,
              fee: 4,
              feeCurrency: 'USD',
              billEvery: 1,
              contact: '@LEAK_contact',
              account: 'LEAK-acc',
              joined: '2026-01-10',
            },
            {
              id: 'mem-2',
              personId: 'p-both',
              name: 'Fictional Both',
              share: 4,
              fee: 4,
              feeCurrency: 'USD',
              billEvery: 1,
              joined: '2026-01-10',
              left: '2026-03-01',
            },
          ],
        },
      },
      { ...proxied, proxy: { ...proxied.proxy!, personId: 'p-proxy' } },
      { ...proxied, id: 'sub-proxy-2', proxy: { ...proxied.proxy!, personId: 'p-both' } },
      {
        ...music,
        id: 'sub-joined',
        name: 'Fictional Joined',
        payments: [],
        share: { role: 'member', seats: 3, ownerName: 'LEAK-owner', rule: { billEvery: 12, fee: 9, currency: 'EUR' }, members: [] },
      },
    ],
    settings: { ...s.settings, collectCurrency: 'USD' },
  };
};

test('maskForPlugin：people:summary 只给 ID、称呼与有无头像，排除只在代付里出现的人', () => {
  const { people } = maskForPlugin(peopleState(), ['people:summary'], 'app', { today });
  assert.deepEqual(people, [
    { id: 'p-share', name: 'Fictional Member', hasAvatar: true },
    { id: 'p-both', name: 'Fictional Both', hasAvatar: false },
    { id: 'p-free', name: 'Fictional Free', hasAvatar: false },
  ]);
  assert.ok(!JSON.stringify(people).includes('LEAK'));
});

test('maskForPlugin：share:summary 过滤代付，成员数不含车主，加入的车不给收款规则', () => {
  const { shares } = maskForPlugin(peopleState(), ['share:summary'], 'app', { today });
  assert.deepEqual(shares, [
    { subscriptionId: 'sub-music', role: 'owner', seats: 4, memberCount: 2, activeMemberCount: 1, ruleCurrency: 'USD', ruleBillEvery: 1 },
    { subscriptionId: 'sub-joined', role: 'member', seats: 3, memberCount: 0, activeMemberCount: 0 },
  ]);
  assert.ok(!JSON.stringify(shares).includes('LEAK'));
});

test('maskForPlugin：share:collections 按成员币种给待收，缺汇率时为 null 而不是 0', () => {
  const { shareCollections } = maskForPlugin(peopleState(), ['share:collections'], 'app', { today });
  assert.equal(shareCollections!.length, 2);
  const [a, b] = shareCollections!;
  assert.deepEqual(Object.keys(a).sort(), [
    'billEvery',
    'currency',
    'dueFor',
    'fee',
    'feeCurrency',
    'joined',
    'memberId',
    'name',
    'paidCount',
    'pendingAmount',
    'personId',
    'receipts',
    'receiptsTruncated',
    'status',
    'subscriptionId',
  ]);
  assert.equal(a.subscriptionId, 'sub-music');
  assert.equal(a.memberId, 'mem-1');
  assert.equal(a.currency, 'USD');
  assert.equal(a.status, 'owed');
  assert.ok(typeof a.pendingAmount === 'number' && a.pendingAmount > 0);
  assert.equal(b.status, 'left');
  assert.ok(!JSON.stringify(shareCollections).includes('LEAK'));
  // 收费标准中途从美元改成欧元、账本没有欧元汇率：待收算不出，返回 null
  const s = peopleState();
  const car = s.subscriptions[0];
  const member = car.share!.members[0];
  const eur = {
    ...s,
    fx: { ...s.fx, rates: { USD: 1 } },
    subscriptions: [
      {
        ...car,
        share: {
          ...car.share!,
          rule: undefined,
          members: [
            {
              ...member,
              feeHistory: [
                { from: '2026-01-10', fee: 4, currency: 'USD', billEvery: 1 },
                { from: '2026-04-10', fee: 4, currency: 'EUR', billEvery: 1 },
              ],
            },
          ],
        },
      },
    ],
  } as AppState;
  const [row] = maskForPlugin(eur, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(row.pendingAmount, null);
  assert.equal(row.status, 'owed');
});

test('maskForPlugin：成员与收款投影绝不进入 public / cron 上下文', () => {
  const scopes = ['people:summary', 'share:summary', 'share:collections'];
  const s = { ...peopleState(), settings: { ...peopleState().settings, publicView: true } };
  assert.deepEqual(maskForPlugin(s, scopes, 'cron', { today }), {});
  assert.deepEqual(maskForPlugin(s, scopes, 'public', { today }), {});
  const cron = maskForPlugin(s, [...scopes, 'subscriptions:summary'], 'cron', { today });
  assert.deepEqual(Object.keys(cron), ['subscriptions']);
});

// ---------- 批次 B 回归 ----------

test('回归：people:summary 只出现在代付订阅合租成员里的人同样不出境', () => {
  const s = peopleState();
  const proxied = s.subscriptions.find((x) => x.proxy)!;
  const next: AppState = {
    ...s,
    people: [...(s.people ?? []), { id: 'p-proxy-member', name: 'LEAK-proxy-member' }],
    subscriptions: [
      ...s.subscriptions,
      {
        ...proxied,
        id: 'sub-proxy-share',
        share: {
          role: 'owner',
          seats: 2,
          members: [{ id: 'mem-pm', personId: 'p-proxy-member', name: 'LEAK-proxy-member', share: 1, joined: '2026-01-10' }],
        },
      } as AppState['subscriptions'][number],
    ],
  };
  const { people } = maskForPlugin(next, ['people:summary'], 'app', { today });
  assert.ok(!people!.some((p) => p.id === 'p-proxy-member'));
  assert.ok(!JSON.stringify(people).includes('LEAK'));
});

test('回归：share:collections 算不出时 pendingAmount 与 paidCount 都为 null，明确免费给 0', () => {
  const s = peopleState();
  const car = s.subscriptions[0];
  const member = car.share!.members[0];
  const eur = {
    ...s,
    fx: { ...s.fx, rates: { USD: 1 } },
    subscriptions: [
      {
        ...car,
        share: {
          ...car.share!,
          rule: undefined,
          members: [
            {
              ...member,
              feeHistory: [
                { from: '2026-01-10', fee: 4, currency: 'USD', billEvery: 1 },
                { from: '2026-04-10', fee: 4, currency: 'EUR', billEvery: 1 },
              ],
            },
          ],
        },
      },
    ],
  } as AppState;
  const [row] = maskForPlugin(eur, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(row.pendingAmount, null);
  assert.equal(row.paidCount, null, '算不出时已收期数同样不给 0');
  assert.notEqual(row.status, 'settled');
  // 明确免费的成员：算得出的 0，不是 null
  const free = {
    ...s,
    subscriptions: [{ ...car, share: { ...car.share!, members: [{ ...member, fee: 0, share: 0 }] } }],
  } as AppState;
  const [f] = maskForPlugin(free, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(f.pendingAmount, 0);
  assert.equal(typeof f.paidCount, 'number');
});

test('share:collections 给收费标准、已付至、下一待收期与近期收款，不透传备注与联系方式', () => {
  const s = peopleState();
  const car = s.subscriptions[0];
  const [member, gone] = car.share!.members;
  const withReceipts = {
    ...s,
    subscriptions: [
      {
        ...car,
        share: {
          ...car.share!,
          members: [
            {
              ...member,
              receipts: [
                { id: 'r-open', date: '2026-01-10', amount: 0, currency: 'USD', periods: ['2026-01-10'], opening: true },
                { id: 'r-1', date: '2026-02-11', amount: 4, currency: 'USD', periods: ['2026-02-10'], note: 'LEAK-receipt-note' },
                { id: 'r-2', date: '2026-03-12', amount: 4, currency: 'USD', periods: ['2026-03-10'] },
                // 早于 3 年窗口的预付：算进已付至，但不出现在收款列表里
                { id: 'r-old', date: '2022-01-01', amount: 4, currency: 'USD', periods: ['2026-04-10'], note: 'LEAK-old-note' },
              ],
            },
            gone,
          ],
        },
      },
    ],
    files: [
      {
        id: 'f-1',
        name: 'LEAK-file.png',
        mime: 'image/png',
        size: 10,
        subId: 'sub-music',
        kind: 'receipt',
        date: '2026-03-12',
        receiptId: 'r-2',
        createdAt: '2026-03-12T00:00:00Z',
      },
    ],
  } as AppState;
  const [a, b] = maskForPlugin(withReceipts, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(a.fee, 4);
  assert.equal(a.feeCurrency, 'USD');
  assert.equal(a.billEvery, 1);
  assert.equal(a.joined, '2026-01-10');
  assert.equal(a.left, undefined);
  assert.equal(a.paidThrough, '2026-05-09');
  assert.equal(a.dueFor, '2026-05-10');
  assert.deepEqual(a.receipts, [
    { id: 'r-2', date: '2026-03-12', amount: 4, currency: 'USD', periods: ['2026-03-10'], hasFile: true },
    { id: 'r-1', date: '2026-02-11', amount: 4, currency: 'USD', periods: ['2026-02-10'], hasFile: false },
  ]);
  assert.equal(a.receiptsTruncated, false);
  // 已退出的成员：给加入与退出日，不给下一待收期
  assert.equal(b.status, 'left');
  assert.equal(b.left, '2026-03-01');
  assert.equal(b.dueFor, undefined);
  const text = JSON.stringify([a, b]);
  assert.ok(!text.includes('LEAK'), text);
  assert.ok(!/contact|note/i.test(Object.keys(a).join(',')));
  // 收款列表最多 60 条，按日期倒序
  const many = {
    ...withReceipts,
    subscriptions: [
      {
        ...car,
        share: {
          ...car.share!,
          members: [
            {
              ...member,
              receipts: Array.from({ length: 70 }, (_, i) => ({
                id: `r${i}`,
                date: `2026-0${1 + (i % 5)}-${String(1 + (i % 28)).padStart(2, '0')}`,
                amount: 1,
                currency: 'USD',
                periods: [],
              })),
            },
          ],
        },
      },
    ],
  } as AppState;
  const [m] = maskForPlugin(many, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(m.receipts.length, 60);
  assert.equal(m.receiptsTruncated, true, 'a truncated receipt list says so');
  assert.ok(m.receipts.every((r, i, xs) => i === 0 || xs[i - 1].date >= r.date));
  // 免费成员收费为 0；代付订阅与 public / cron 上下文一概不出境
  const exempt = { ...s, subscriptions: [{ ...car, share: { ...car.share!, members: [{ ...member, exempt: true, share: 0 }] } }] } as AppState;
  const [e] = maskForPlugin(exempt, ['share:collections'], 'app', { today }).shareCollections!;
  assert.equal(e.fee, 0);
  assert.equal(e.dueFor, undefined);
  assert.ok(maskForPlugin(withReceipts, ['share:collections'], 'app', { today }).shareCollections!.every((r) => r.subscriptionId !== 'sub-proxy'));
  assert.deepEqual(maskForPlugin(withReceipts, ['share:collections'], 'cron', { today }), {});
  assert.deepEqual(maskForPlugin(withReceipts, ['share:collections'], 'public', { today }), {});
});

test('share:collections 回归：缺收费依据不归零、退组预付与宿主同口径、买断制份额不折成 0', () => {
  const s = peopleState();
  const car = s.subscriptions[0];
  const [member] = car.share!.members;
  const one = (m: Record<string, unknown>, patch: Record<string, unknown> = {}) =>
    maskForPlugin(
      { ...s, files: undefined, subscriptions: [{ ...car, ...patch, share: { ...car.share!, members: [m] } }] } as AppState,
      ['share:collections'],
      'app',
      {
        today,
      },
    ).shareCollections![0];
  // 没有任何收费依据：金额、已收期数与已付至都算不出，状态按待收，绝不当成 0 或已结清
  const blank = one({ id: 'mem-x', name: 'Fictional Blank', joined: '2026-01-10', share: Number.NaN });
  assert.equal(blank.fee, null);
  assert.equal(blank.pendingAmount, null);
  assert.equal(blank.paidCount, null);
  assert.equal(blank.status, 'owed');
  assert.equal(blank.paidThrough, undefined);
  // 已退出但预付到退出之后：与宿主 memberPaidThrough 一致，不截在退出日
  const prepaid = {
    ...member,
    left: '2026-03-20',
    receipts: [{ id: 'r-pre', date: '2026-01-10', amount: 16, currency: 'USD', periods: ['2026-01-10', '2026-02-10', '2026-03-10', '2026-04-10'] }],
  };
  const gone = one(prepaid);
  const sub = { ...car, share: { ...car.share!, members: [prepaid] } } as Subscription;
  assert.equal(gone.paidThrough, memberPaidThrough(sub, prepaid as ShareMember, today, 'USD'));
  assert.equal(gone.paidThrough, '2026-05-09');
  assert.equal(gone.receipts.length, 1);
  assert.ok(
    gone.receipts.every((r) => !('hasFile' in r)),
    'without a file list hasFile is omitted, not false',
  );
  // 买断制只有份额：份额就是收费
  const lifetime = one({ id: 'mem-l', name: 'Fictional Lifetime', joined: '2026-01-10', share: 30 }, { cycle: { unit: 'lifetime', every: 1 } });
  assert.equal(lifetime.fee, 30);
});
