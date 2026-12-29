import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssets } from '../docker/assets.mjs';
import { FALLBACK_FX } from './billing.ts';
import { fallbackChain, flatten, setLocale, type Locale, type Messages } from './i18n.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';
import { emailAssetPaths, loadEmailAttachments, renderEmail } from '../worker/email.ts';
import { buildDaily, buildMonthly } from '../worker/notify.ts';

// Worker 里文案经打包从 JSON 导入；这里直接读文件
function loadLocale(loc: Locale) {
  const pack = (l: Locale): Messages => {
    const m: Messages = {};
    for (const ns of ['common', 'core', 'notify']) flatten(ns, JSON.parse(readFileSync(new URL(`./locales/${l}/${ns}.json`, import.meta.url), 'utf8')), m);
    return m;
  };
  setLocale(loc, fallbackChain(loc).map(pack));
}

const SITE = 'https://ledger.example.com';
const sub = (o: Partial<Subscription>): Subscription => ({
  id: 'x',
  name: 'X',
  category: 'AI',
  tags: [],
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-04',
  status: 'active',
  ...o,
});

const state = (subs: Subscription[]): AppState => ({
  subscriptions: subs,
  methods: [{ id: 'visa', name: 'Visa ·4821', kind: 'credit', currency: 'USD' }],
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY', remindDays: 3, monthlyDigest: true },
  fx: FALLBACK_FX,
});

test('到期提醒：金额、折合、日期、距今天数、支付方式', () => {
  loadLocale('zh-CN');
  const d = buildDaily(state([sub({ name: 'Netflix', price: 15.49, methodId: 'visa', icon: 'https://cdn.example.com/n.png' })]), '2026-11-01')!;
  assert.ok(d);
  const { html, text } = renderEmail(d, `${SITE}/`);
  assert.match(html, /\$15\.49/);
  assert.match(html, /≈ ¥\d+\.\d\d/);
  assert.match(html, /11月4日/);
  assert.match(html, /3天后/);
  assert.match(html, /Visa ·4821/);
  assert.match(html, /src="https:\/\/cdn\.example\.com\/n\.png"/);
  // 站点地址末尾的斜杠不会变成双斜杠
  assert.ok(html.includes(`href="${SITE}/"`));
  assert.ok(html.includes(`src="${SITE}/icons/icon-192.png"`));
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /<html lang="zh-CN">/);
  // 纯文本备用正文同样有关键信息
  assert.match(text, /Netflix {2}\$15\.49 \(≈ ¥/);
  assert.ok(text.includes(`${SITE}/`));
});

test('订阅名称与图标里的 HTML 一律转义', () => {
  loadLocale('en');
  const evil = '<script>alert(1)</script> Tom & Jerry';
  const d = buildDaily(state([sub({ name: evil, icon: 'https://x.test/a.png"><img src=x onerror=alert(1)>' })]), '2026-11-01')!;
  const { html } = renderEmail(d, SITE);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('onerror=alert(1)>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; Tom &amp; Jerry'));
});

test('图标：emoji 原样显示，图标库 SVG 换成 PNG，其余 SVG 与 data: 改用首字母', () => {
  loadLocale('en');
  const s = state([
    sub({ id: 'a', name: 'Alpha', icon: '☁️' }),
    sub({ id: 'b', name: 'beta', icon: '/ai/claude.svg' }),
    sub({ id: 'c', name: 'Gamma', icon: 'data:image/png;base64,AAAA' }),
    sub({ id: 'd', name: 'delta', icon: 'https://cdn.example.com/d.svg' }),
  ]);
  const { html } = renderEmail(buildDaily(s, '2026-11-01')!, SITE);
  assert.ok(html.includes('☁️'));
  assert.ok(html.includes(`src="${SITE}/mail/ai/claude.png"`));
  assert.ok(!html.includes('.svg'));
  assert.ok(!html.includes('data:image'));
  assert.match(html, />D<\/td>/);
});

// 线上反馈：余额预警行没有图标（Plasma 的 logo 是 SVG；App Store 没设 logo，卡面按类型推出平台图标）
test('余额预警：支付方式图标与卡面同一规则，SVG 换成 PNG', () => {
  loadLocale('zh-CN');
  const bal = { currency: 'USD', balance: 50, balanceAsOf: '2026-10-01', balanceExpires: '2026-12-01' } as const;
  const s = state([]);
  s.methods = [
    { id: 'p', name: 'Plasma 卡', kind: 'crypto', logo: '/brands/plasma.svg', ...bal },
    { id: 'a', name: '美国区', kind: 'appstore', ...bal },
    // 认得出的银行即使设了自定义 logo，也和卡面一样用银行图标
    { id: 'b', name: '招商银行储蓄卡', kind: 'debit', logo: 'https://cdn.example.com/custom.png', ...bal },
    { id: 'd', name: '上传图片', kind: 'prepaid', logo: 'data:image/png;base64,AAAA', url: 'www.wallet.example.com/x', ...bal },
  ];
  const { html } = renderEmail(buildDaily(s, '2026-11-01')!, SITE);
  for (const p of ['/mail/brands/plasma.png', '/mail/brands/appstore.png', '/mail/banks/cmbchina-rect.png']) assert.ok(html.includes(`src="${SITE}${p}"`), p);
  assert.ok(html.includes('src="https://www.google.com/s2/favicons?domain=wallet.example.com&amp;sz=128"'));
  assert.ok(!html.includes('data:image'));
  assert.ok(!html.includes('custom.png'));
});

test('邮件图标：图标库里每个 SVG 都有对应的 PNG', () => {
  const pub = new URL('../app/public/', import.meta.url);
  const svgs = (dir: string, ok: (f: string) => boolean = () => true) =>
    readdirSync(new URL(dir, pub))
      .filter((f) => f.endsWith('.svg') && ok(f))
      .map((f) => `${dir}${f.slice(0, -4)}`);
  const missing = [...svgs('ai/'), ...svgs('brands/'), ...svgs('banks/', (f) => f.endsWith('-rect.svg'))].filter(
    (id) => !existsSync(new URL(`mail/${id}.png`, pub)),
  );
  assert.deepEqual(missing, [], '运行 node scripts/email-icons.mjs');
});

test('月度账单：逐笔列出并给出合计', () => {
  loadLocale('en');
  const d = buildMonthly(
    state([sub({ id: 'a', name: 'Alpha', price: 10, start: '2026-01-05' }), sub({ id: 'b', name: 'Beta', price: 30, currency: 'CNY', start: '2026-01-20' })]),
    '2026-11-01',
  )!;
  assert.equal(d.sections[0].rows.length, 2);
  assert.ok(d.sections[0].total);
  assert.equal(d.stats?.length, 3);
  const { html, text } = renderEmail(d, SITE);
  assert.ok(html.indexOf('Alpha') < html.indexOf('Beta'));
  assert.ok(html.includes(d.sections[0].total!.amount));
  assert.match(html, /Total this month/);
  assert.match(text, /Total this month {2}≈ ¥/);
  assert.match(html, /Nov 5/);
});

test('测试邮件没有条目时显示说明', () => {
  loadLocale('ja');
  const { html, text } = renderEmail({ key: 't', kind: 'test', subject: 'S', intro: 'I', sections: [], date: '2026-11-01' }, SITE);
  assert.match(html, /テストメール/);
  assert.match(text, /テストメール/);
});

test('CID 内联图片：站内图标与品牌 logo 生成去重附件并改写为 cid:，空 SITE_URL 也生效，SPA 回退与异常资源安全跳过', async () => {
  loadLocale('en');
  const pub = new URL('../app/public/', import.meta.url);
  const s = state([
    sub({ id: 'a', name: 'Claude A', icon: '/ai/claude.svg' }),
    sub({ id: 'b', name: 'Claude B', icon: '/ai/claude.svg' }),
    sub({ id: 'c', name: 'Netflix', icon: '/brands/netflix.webp' }),
    sub({ id: 'd', name: 'Remote', icon: 'https://cdn.example.com/r.png' }),
    sub({ id: 'e', name: 'Missing', icon: '/brands/does-not-exist.png' }),
    sub({ id: 'f', name: 'Emoji', icon: '☁️' }),
  ]);
  const d = buildDaily(s, '2026-11-01')!;
  const paths = emailAssetPaths(d);
  assert.deepEqual(paths, ['/icons/icon-192.png', '/mail/ai/claude.png', '/brands/netflix.webp', '/brands/does-not-exist.png']);

  let canceledHtmlFallback = false;
  const assets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      if (pathname === '/brands/does-not-exist.png') {
        const body = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('<!doctype html><title>SPA</title>'));
            ctrl.close();
          },
          cancel() {
            canceledHtmlFallback = true;
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      const bytes = readFileSync(new URL(pathname.slice(1), pub));
      const contentType = pathname.endsWith('.webp') ? 'image/webp' : 'image/png';
      return new Response(bytes, { status: 200, headers: { 'content-type': contentType, 'content-length': String(bytes.byteLength) } });
    },
  } as unknown as Fetcher;

  const { inline, attachments } = await loadEmailAttachments(assets, paths);
  assert.equal(canceledHtmlFallback, true);
  assert.deepEqual(
    attachments.map((a) => ({ cid: a.cid, filename: a.filename, contentType: a.contentType, encoding: a.encoding })),
    [
      { cid: 'calends-logo@calends', filename: 'icon-192.png', contentType: 'image/png', encoding: 'base64' },
      { cid: 'mail-ai-claude@calends', filename: 'claude.png', contentType: 'image/png', encoding: 'base64' },
      { cid: 'brands-netflix@calends', filename: 'netflix.webp', contentType: 'image/webp', encoding: 'base64' },
    ],
  );
  assert.deepEqual(Buffer.from(attachments[0].content, 'base64'), readFileSync(new URL('icons/icon-192.png', pub)));
  assert.deepEqual(Buffer.from(attachments[1].content, 'base64'), readFileSync(new URL('mail/ai/claude.png', pub)));
  assert.deepEqual(Buffer.from(attachments[2].content, 'base64'), readFileSync(new URL('brands/netflix.webp', pub)));

  // 即使没有配置 SITE_URL，内联 CID 图片也能正常渲染
  const { html } = renderEmail(d, '', inline);
  assert.ok(html.includes('src="cid:calends-logo@calends"'));
  assert.equal((html.match(/src="cid:mail-ai-claude@calends"/g) ?? []).length, 2);
  assert.ok(html.includes('src="cid:brands-netflix@calends"'));
  assert.ok(html.includes('src="https://cdn.example.com/r.png"'));
  // 不存在的资源不会输出悬空 cid:
  assert.ok(!html.includes('does-not-exist'));
  // 有 SITE_URL 时被跳过的本地资源回退到原站点地址而非悬空 cid:
  const withSite = renderEmail(d, SITE, inline).html;
  assert.ok(withSite.includes(`src="${SITE}/brands/does-not-exist.png"`));
  assert.ok(!withSite.includes('cid:brands-does-not-exist'));
});

test('CID 内联图片边界：重复路径去重、CID 碰撞后缀、大小上限、错误/空体跳过、非法路径拒绝与真实 docker/assets.mjs 集成', async () => {
  loadLocale('en');
  const s = state([sub({ id: 'p1', name: 'ProtoRel', icon: '//evil.example/a.png' }), sub({ id: 'p2', name: 'Backslash', icon: '/\\evil.example/b.png' })]);
  assert.deepEqual(emailAssetPaths(buildDaily(s, '2026-11-01')!), ['/icons/icon-192.png']);

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const big = new Uint8Array(256 * 1024 + 1);
  const chunk = new Uint8Array(240 * 1024);
  const canceled: string[] = [];
  let dupHits = 0;
  const streamFor = (tag: string, data: Uint8Array) =>
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(data);
        ctrl.close();
      },
      cancel() {
        canceled.push(tag);
      },
    });

  const assets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      if (pathname === '/icons/icon-192.png') {
        dupHits++;
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength) } });
      }
      if (pathname === '/brands/foo.png') return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      if (pathname === '/brands/foo.webp') return new Response(png, { status: 200, headers: { 'content-type': 'image/webp' } });
      if (pathname === '/brands/bad;name=1.png') return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      if (pathname === '/brands/empty.png') return new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'image/png' } });
      if (pathname === '/brands/not-found.png')
        return new Response(streamFor('404', new Uint8Array([1])), { status: 404, headers: { 'content-type': 'image/png' } });
      if (pathname === '/brands/throws.png') throw new Error('boom');
      if (pathname === '/brands/header-big.png')
        return new Response(streamFor('header-big', png), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(big.byteLength) },
        });
      if (pathname === '/brands/body-big.png') return new Response(big, { status: 200, headers: { 'content-type': 'image/png' } });
      if (pathname.startsWith('/brands/chunk-'))
        return new Response(streamFor(pathname, chunk), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(chunk.byteLength) },
        });
      return new Response('not found', { status: 404 });
    },
  } as unknown as Fetcher;

  const { inline, attachments } = await loadEmailAttachments(assets, [
    '/icons/icon-192.png',
    '/icons/icon-192.png',
    '/brands/foo.png',
    '/brands/foo.webp',
    '/brands/bad;name=1.png',
    '/brands/empty.png',
    '/brands/not-found.png',
    '/brands/throws.png',
    '/brands/header-big.png',
    '/brands/body-big.png',
    '/brands/chunk-1.png',
    '/brands/chunk-2.png',
    '/brands/chunk-3.png',
    '/brands/chunk-4.png',
    '/brands/chunk-5.png',
  ]);
  assert.equal(dupHits, 1);
  assert.deepEqual(
    attachments.map((a) => ({ cid: a.cid, filename: a.filename })),
    [
      { cid: 'calends-logo@calends', filename: 'icon-192.png' },
      { cid: 'brands-foo@calends', filename: 'foo.png' },
      { cid: 'brands-foo-2@calends', filename: 'foo.webp' },
      { cid: 'brands-bad-name-1@calends', filename: 'bad-name-1.png' },
      { cid: 'brands-chunk-1@calends', filename: 'chunk-1.png' },
      { cid: 'brands-chunk-2@calends', filename: 'chunk-2.png' },
      { cid: 'brands-chunk-3@calends', filename: 'chunk-3.png' },
      { cid: 'brands-chunk-4@calends', filename: 'chunk-4.png' },
    ],
  );
  assert.equal(inline.size, attachments.length);
  assert.deepEqual(canceled, ['404', 'header-big', '/brands/chunk-5.png']);

  // 真实 Docker 静态资源适配器（含 SPA 回退）
  const dir = mkdtempSync(join(tmpdir(), 'calends-email-assets-'));
  try {
    const pub = new URL('../app/public/', import.meta.url);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Calends</title>');
    mkdirSync(join(dir, 'icons'), { recursive: true });
    mkdirSync(join(dir, 'mail', 'ai'), { recursive: true });
    copyFileSync(new URL('icons/icon-192.png', pub), join(dir, 'icons', 'icon-192.png'));
    copyFileSync(new URL('mail/ai/claude.png', pub), join(dir, 'mail', 'ai', 'claude.png'));
    const dockerAssets = createAssets(dir) as unknown as Fetcher;
    const loaded = await loadEmailAttachments(dockerAssets, ['/icons/icon-192.png', '/mail/ai/claude.png', '/brands/missing.png']);
    assert.deepEqual(
      loaded.attachments.map((a) => a.cid),
      ['calends-logo@calends', 'mail-ai-claude@calends'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 缺失 Content-Length 的超大响应流在读取过程中超限时立即取消流，不把整块读进内存
  let chunksPulled = 0;
  let streamCanceled = false;
  const streamingAssets = {
    async fetch() {
      const body = new ReadableStream({
        pull(ctrl) {
          chunksPulled++;
          if (chunksPulled > 20) {
            ctrl.close();
            return;
          }
          ctrl.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          streamCanceled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  } as unknown as Fetcher;
  const over = await loadEmailAttachments(streamingAssets, ['/brands/stream-huge.png']);
  assert.equal(over.attachments.length, 0);
  assert.equal(streamCanceled, true);
  assert.ok(chunksPulled <= 6, `expected early stream cancel, pulled ${chunksPulled} chunks`);

  // fetch 或流读取卡死（含 cancel 卡死）时必须严格遵守总预算，立刻返回已加载的附件并中止底层 fetch 信号
  let fetchAborted = false;
  const hungFetchAssets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      if (pathname === '/icons/icon-192.png') return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      req.signal?.addEventListener('abort', () => {
        fetchAborted = true;
      });
      return new Promise<Response>(() => {});
    },
  } as unknown as Fetcher;
  const tFetch = Date.now();
  const rFetch = await loadEmailAttachments(hungFetchAssets, ['/icons/icon-192.png', '/brands/hung.png'], 60);
  assert.equal(rFetch.attachments.length, 1);
  assert.equal(fetchAborted, true);
  assert.ok(Date.now() - tFetch < 500, 'hung fetch must stop within budget');

  const hungReadAssets = {
    async fetch(req: Request) {
      const { pathname } = new URL(req.url);
      if (pathname === '/icons/icon-192.png') return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      const body = new ReadableStream({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          return new Promise(() => {});
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  } as unknown as Fetcher;
  const tRead = Date.now();
  const rRead = await loadEmailAttachments(hungReadAssets, ['/icons/icon-192.png', '/brands/stalled.png'], 60);
  assert.equal(rRead.attachments.length, 1);
  assert.ok(Date.now() - tRead < 500, 'stalled stream read/cancel must stop within budget');
});

test('合租到期前提醒不会出现 {headline} 占位符或 0 项，单条无后缀且多分组按邮件顺序选头条', () => {
  const paidAnnual = (id: string, name: string) => ({
    id,
    name,
    share: 100,
    fee: 100,
    feeCurrency: 'CNY',
    billEvery: 12,
    joined: '2026-01-01',
    receipts: [{ id: `r-${id}`, date: '2026-01-01', amount: 100, currency: 'CNY', periods: ['2026-01-01'] }],
  });
  const ytSub = (members: Array<Record<string, unknown>>): Subscription =>
    sub({
      id: 'yt',
      name: 'YouTube Premium',
      price: 400,
      currency: 'CNY',
      cycle: { unit: 'year', every: 1 },
      start: '2026-01-01',
      remindDays: 0,
      share: { role: 'owner', seats: 4, since: '2026-01-01', members: members as NonNullable<Subscription['share']>['members'] },
    });

  // 复现 2026-12-29：仅 3 位成员将于 2027-01-01（d = 3）到期
  loadLocale('zh-CN');
  const st3 = state([ytSub([paidAnnual('m1', '成员甲'), paidAnnual('m2', '成员乙'), paidAnnual('m3', '成员丙')])]);
  const d3 = buildDaily(st3, '2026-12-29')!;
  assert.equal(d3.title, '成员甲 的 YouTube Premium 该收钱了 等 3 项');
  assert.equal(d3.subject, '订阅提醒｜成员甲 的 YouTube Premium 该收钱了 等 3 项');
  const rendered3 = renderEmail(d3, SITE);
  for (const out of [rendered3.html, rendered3.text]) {
    assert.ok(!out.includes('{headline}'));
    assert.ok(!out.includes('等 0 项'));
  }

  // 英文单条到期前提醒（d = 7）：不应出现 + 0 more / + -1 more / {headline}
  loadLocale('en');
  const d1 = buildDaily(state([ytSub([paidAnnual('m1', 'Member A')])]), '2026-12-25')!;
  assert.equal(d1.subject, 'Subscription reminder: Time to collect from Member A for YouTube Premium');
  assert.ok(!d1.title!.includes('{headline}'));
  assert.ok(!/\+ (0|-1) more/.test(d1.title!));

  // 多分组并存：按邮件分区优先级选头条，count 计入所有分组条目
  loadLocale('zh-CN');
  const mixed = state([
    sub({ id: 'end1', name: 'EndingSoon', cycle: { unit: 'year', every: 1 }, start: '2026-01-15', end: '2027-01-01', remindDays: 3 }),
    sub({ id: 'ren1', name: 'RenewFirst', start: '2026-01-01', remindDays: 3 }),
    ytSub([paidAnnual('m1', '即将到期成员')]),
  ]);
  const dm = buildDaily(mixed, '2026-12-29')!;
  assert.ok(dm.title!.startsWith('RenewFirst '), dm.title);
  assert.ok(dm.title!.endsWith('等 3 项'), dm.title);

  // 合租 + 余额预警：余额预警优先于即将到期合租
  const balMix = state([ytSub([paidAnnual('m1', '即将到期成员')])]);
  balMix.methods = [{ id: 'w', name: 'Wallet A', kind: 'giftcard', currency: 'USD', balance: 10, balanceAsOf: '2026-12-01', balanceExpires: '2027-01-01' }];
  const db = buildDaily(balMix, '2026-12-29')!;
  assert.ok(db.title!.startsWith('Wallet A '), db.title);
  assert.ok(db.title!.endsWith('等 2 项'), db.title);

  // 同属合租：已到期/逾期（d <= 0）优先于到期前预告（d > 0）
  const overdueMember = {
    id: 'm-over',
    name: '逾期成员',
    share: 100,
    fee: 100,
    feeCurrency: 'CNY',
    billEvery: 12,
    joined: '2026-12-22',
    firstPeriod: 'prorate',
  };
  const dc = buildDaily(state([ytSub([paidAnnual('m1', '预告成员'), overdueMember])]), '2026-12-29')!;
  assert.ok(dc.title!.startsWith('逾期成员 的 YouTube Premium 该收钱了'), dc.title);
  assert.ok(dc.title!.endsWith('等 2 项'), dc.title);

  // 逐类独立触发检查（ending / expires / lowBalance / trial / due / renew / 合租 d=7 与 d=3）：绝不泄露未插值占位符或负计数
  const isolatedCases: Array<[string, AppState, string]> = [
    [
      'ending',
      state([sub({ id: 'i-end', name: 'EndOnly', cycle: { unit: 'year', every: 1 }, start: '2026-01-15', end: '2027-01-01', remindDays: 3 })]),
      '2026-12-29',
    ],
    [
      'expires',
      {
        ...state([]),
        methods: [{ id: 'w-exp', name: 'ExpWallet', kind: 'giftcard', currency: 'USD', balance: 20, balanceAsOf: '2026-12-01', balanceExpires: '2027-01-01' }],
      },
      '2026-12-29',
    ],
    [
      'lowBalance',
      {
        ...state([sub({ id: 'i-low', name: 'LowSub', price: 30, currency: 'USD', methodId: 'w-low', start: '2026-01-01', remindDays: 0 })]),
        methods: [{ id: 'w-low', name: 'LowWallet', kind: 'prepaid', currency: 'USD', balance: 10, balanceAsOf: '2026-12-28', lowRunwayDays: 30 }],
      },
      '2026-12-29',
    ],
    ['trial', state([sub({ id: 'i-tri', name: 'TrialOnly', status: 'trial', trialEnd: '2027-01-01', start: '2026-12-15', remindDays: 3 })]), '2026-12-29'],
    ['due', state([sub({ id: 'i-due', name: 'DueToday', start: '2026-01-29', remindDays: 0 })]), '2026-12-29'],
    ['renew', state([sub({ id: 'i-ren', name: 'RenewSoon', start: '2026-01-01', remindDays: 3 })]), '2026-12-29'],
    ['carpool-d7', state([ytSub([paidAnnual('m1', 'D7成员')])]), '2026-12-25'],
    ['carpool-d3', state([ytSub([paidAnnual('m1', 'D3成员')])]), '2026-12-29'],
  ];
  for (const loc of ['zh-CN', 'en'] as const) {
    loadLocale(loc);
    for (const [label, st, day] of isolatedCases) {
      const msg = buildDaily(st, day);
      assert.ok(msg, `${loc} ${label} should emit a reminder`);
      const rendered = renderEmail(msg!, SITE);
      for (const field of [msg!.subject, msg!.title ?? '', rendered.html, rendered.text]) {
        assert.ok(!/\{[a-zA-Z0-9_]+\}/.test(field), `${loc} ${label} leaked placeholder: ${field}`);
        assert.ok(!/(?:等\s*(?:0|-\d+)\s*项|\+\s*(?:0|-\d+)\s*more)/.test(field), `${loc} ${label} bad count: ${field}`);
      }
    }
  }
});
