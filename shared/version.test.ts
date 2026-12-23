import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  autoCheckDue,
  compareVersions,
  isNewer,
  LATEST_RELEASE_API,
  nextUpdateCache,
  notesForLocale,
  parseRelease,
  parseReleaseLocale,
  parseUpdateCache,
  parseVersion,
  RELEASE_NOTES_MAX,
  releaseNotes,
  releaseNotesByLocale,
  SETTINGS_CHECK_INTERVAL,
  UPDATE_CHECK_INTERVAL,
} from './version.ts';

test('版本比较：v 前缀、逐段按数字比、相等', () => {
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.ok(compareVersions('1.10.0', '1.9.0')! > 0);
  assert.ok(compareVersions('1.9.0', '1.10.0')! < 0);
  assert.ok(compareVersions('2.0.0', '1.99.99')! > 0);
  assert.ok(compareVersions('1.37.1', 'v1.37.0')! > 0);
  assert.equal(compareVersions('1.2.3+build.5', '1.2.3'), 0);
});

test('版本比较：预发布低于同号正式版，按语义化版本规则排序', () => {
  assert.ok(compareVersions('1.0.0', '1.0.0-rc.1')! > 0);
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')! < 0);
  assert.ok(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')! < 0);
  assert.ok(compareVersions('1.0.0-beta.2', '1.0.0-beta.11')! < 0);
  assert.ok(compareVersions('1.0.0-beta', '1.0.0-rc.1')! < 0);
});

test('开发版本或非语义化版本不参与比较，也不算有新版', () => {
  for (const v of ['test', 'dev', '', '1.2', '1.2.3.4', '01.2.3', 'version1.2.3']) assert.equal(parseVersion(v), null, v);
  assert.equal(compareVersions('1.38.0', 'dev'), null);
  assert.equal(isNewer('1.38.0', 'test'), false);
  assert.equal(isNewer('garbage', '1.37.0'), false);
  assert.equal(isNewer(undefined, '1.37.0'), false);
  assert.equal(isNewer('1.37.0', '1.37.0'), false);
  assert.equal(isNewer('v1.38.0', '1.37.0'), true);
  assert.equal(isNewer('1.36.0', '1.37.0'), false);
  assert.equal(isNewer('1.38.0', '1.38.0-beta.1'), true);
});

test('GitHub release 解析：只认本仓库的正式版发布页', () => {
  const url = 'https://github.com/imetn/calends/releases/tag/v1.38.0';
  assert.equal(LATEST_RELEASE_API, 'https://api.github.com/repos/imetn/calends/releases/latest');
  assert.deepEqual(parseRelease({ tag_name: 'v1.38.0', html_url: url, draft: false, prerelease: false }), { version: '1.38.0', url });
  assert.equal(parseRelease({ tag_name: 'v1.38.0', html_url: url, prerelease: true }), null);
  assert.equal(parseRelease({ tag_name: 'v1.38.0', html_url: url, draft: true }), null);
  assert.equal(parseRelease({ tag_name: 'v1.38.0-rc.1', html_url: url }), null);
  assert.equal(parseRelease({ tag_name: 'nightly', html_url: url }), null);
  assert.equal(parseRelease({ tag_name: 'v1.38.0', html_url: 'https://evil.example/releases/x' }), null);
  assert.equal(parseRelease({ message: 'API rate limit exceeded' }), null);
  assert.equal(parseRelease(null), null);
  // 正文为空或不是字符串：不带 notes 键
  assert.deepEqual(parseRelease({ tag_name: 'v1.38.0', html_url: url, body: '' }), { version: '1.38.0', url });
  assert.deepEqual(parseRelease({ tag_name: 'v1.38.0', html_url: url, body: 42 }), { version: '1.38.0', url });
});

const BODY_145 = [
  'Calends 1.45.0 checks for updates more promptly when you return to the app or open **Settings**.',
  '',
  '## Highlights',
  '',
  '- Automatic checks now run at most hourly and resume when the page returns to the foreground.',
  '',
  '## Fixes',
  '',
  '- Fixed update status remaining “up to date” for the whole day. Fixes [#21](https://github.com/imetn/calends/issues/21).',
  '',
  '## Upgrading',
  '',
  'No new database migrations, dependency changes, or API/MCP changes.',
  '',
  '## Images',
  '',
  'Multi-architecture images for linux/amd64 and linux/arm64:',
  '',
  '```bash',
  'docker pull xizozhe/calends:1.45.0',
  '```',
  '',
  '`1.45` follows this release series; `latest` follows main.',
].join('\r\n');

test('更新内容摘录：按小节取纯文本，去掉镜像小节、代码块和链接地址', () => {
  assert.deepEqual(releaseNotes(BODY_145), [
    { kind: 'p', text: 'Calends 1.45.0 checks for updates more promptly when you return to the app or open Settings.' },
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: 'Automatic checks now run at most hourly and resume when the page returns to the foreground.' },
    { kind: 'h', text: 'Fixes' },
    { kind: 'li', text: 'Fixed update status remaining “up to date” for the whole day. Fixes #21.' },
    { kind: 'h', text: 'Upgrading' },
    { kind: 'p', text: 'No new database migrations, dependency changes, or API/MCP changes.' },
  ]);
  const url = 'https://github.com/imetn/calends/releases/tag/v1.45.0';
  assert.deepEqual(parseRelease({ tag_name: 'v1.45.0', html_url: url, body: BODY_145 })?.notes, releaseNotes(BODY_145));
  // HTML、图片、表格、分隔线不进摘录；没有小标题时就是前几段
  assert.deepEqual(releaseNotes('<img src="x.png"> Intro ![shot](a.png)\n\n---\n\n| a | b |\n|---|---|\n\n<script>alert(1)</script>next'), [
    { kind: 'p', text: 'Intro' },
    { kind: 'p', text: 'alert(1)next' },
  ]);
  assert.deepEqual(releaseNotes(''), []);
});

test('更新内容摘录：太长时截断，升级注意事项不被挤掉', () => {
  const many = Array.from({ length: 12 }, (_, i) => `- change ${i + 1}`).join('\n');
  const body = `## Highlights\n${many}\n\n## Upgrading\n\nRun the new migration before starting.\n  `;
  const notes = releaseNotes(body, 4);
  assert.deepEqual(notes, [
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: 'change 1' },
    { kind: 'li', text: 'change 2' },
    { kind: 'li', text: 'change 3' },
    { kind: 'h', text: 'Upgrading' },
    { kind: 'p', text: 'Run the new migration before starting.' },
  ]);
  assert.equal(releaseNotes(body).filter((n) => n.kind !== 'h').length, RELEASE_NOTES_MAX);
  // 列表续行并进上一项；单条过长截成 1000 字以内
  assert.deepEqual(releaseNotes('- first line\n  continues here'), [{ kind: 'li', text: 'first line continues here' }]);
  const long = releaseNotes(`x${'y'.repeat(1200)}`)[0].text;
  assert.equal(long.length, 1000);
  assert.ok(long.endsWith('…'));
  // 有整句可停时停在句末并标出省略，不留半句；分号、版本号里的点不算句末；没有整句时在词边界截断
  const sentence = `${'a'.repeat(600)}. ${'b'.repeat(300)}; v1.47 ${'c '.repeat(100)}`;
  assert.equal(releaseNotes(sentence)[0].text, `${'a'.repeat(600)}. …`);
  assert.equal(releaseNotes(`${'甲'.repeat(600)}。${'乙'.repeat(600)}`)[0].text, `${'甲'.repeat(600)}。…`);
  const words = releaseNotes('word '.repeat(220))[0].text;
  assert.ok(words.endsWith('word…') && words.length <= 1000);
});

test('更新内容摘录：几百字的正常条目完整保留，不截半句', () => {
  // 1.47.0 发布说明里的条目在 300 到 360 字之间，曾被截成「…older ca…」「…on your device;」
  const item =
    'Release notes at a glance. The upgrade panel shows plain-text headings, paragraphs and lists from the GitHub release, prioritizing upgrade notes and limiting the remaining excerpt to eight items. Links open the complete notes or all releases. Excerpts are cached per version on your device; older caches keep their links until the next successful check.';
  const upgrading =
    'There are no new database migrations, dependency changes or MCP changes. Existing ledgers and backups remain fully compatible. Upgrade from 1.46.0 using the same configuration and data volume; back up first. Update checks use the same public GitHub API and request frequency as before. Nothing upgrades automatically.';
  assert.ok(item.length > 300 && upgrading.length > 300);
  assert.deepEqual(releaseNotes(`## Highlights\n\n- **${item.slice(0, 26)}**${item.slice(26)}\n\n## Upgrading\n\n${upgrading}\n`), [
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: item },
    { kind: 'h', text: 'Upgrading' },
    { kind: 'p', text: upgrading },
  ]);
});

test('自动检查每台设备每 6 小时最多一次；失败只记时间并保留上次版本', () => {
  const now = Date.UTC(2026, 10, 16, 8);
  assert.equal(autoCheckDue(null, now), true);
  assert.equal(autoCheckDue({ checkedAt: now - UPDATE_CHECK_INTERVAL + 1 }, now), false);
  assert.equal(autoCheckDue({ checkedAt: now - UPDATE_CHECK_INTERVAL }, now), true);
  // 设备时钟被往回调过：记录在未来，不能因此永远不查
  assert.equal(autoCheckDue({ checkedAt: now + 60_000 }, now), true);

  const latest = { version: '1.38.0', url: 'https://github.com/imetn/calends/releases/tag/v1.38.0' };
  const ok = nextUpdateCache(null, now, latest);
  assert.deepEqual(ok, { checkedAt: now, latest });
  const failed = nextUpdateCache(ok, now + 1000, null);
  assert.deepEqual(failed, { checkedAt: now + 1000, latest });
  assert.deepEqual(nextUpdateCache(null, now, null), { checkedAt: now, latest: undefined });
});

test('缓存读回：坏数据当作没有缓存', () => {
  const latest = { version: '1.38.0', url: 'https://github.com/imetn/calends/releases/tag/v1.38.0' };
  assert.deepEqual(parseUpdateCache(JSON.stringify({ checkedAt: 5, latest })), { checkedAt: 5, latest });
  assert.deepEqual(parseUpdateCache(JSON.stringify({ checkedAt: 5, latest: { version: 'x', url: 1 } })), { checkedAt: 5, latest: undefined });
  for (const raw of [null, '', '{', '[]', '{"checkedAt":"5"}', 'null']) assert.equal(parseUpdateCache(raw), null, String(raw));
  // 摘录随版本一起存取；形状不对时只丢摘录，版本照常
  const notes = [{ kind: 'p', text: 'Faster checks.' }];
  assert.deepEqual(parseUpdateCache(JSON.stringify({ checkedAt: 5, latest: { ...latest, notes } })), { checkedAt: 5, latest: { ...latest, notes } });
  for (const bad of [[{ kind: 'script', text: 'x' }], [{ kind: 'p', text: 1 }], [{ kind: 'p', text: 'x'.repeat(1001) }], 'x', []])
    assert.deepEqual(parseUpdateCache(JSON.stringify({ checkedAt: 5, latest: { ...latest, notes: bad } })), { checkedAt: 5, latest }, JSON.stringify(bad));
});

/** 从入口出发收集静态与动态 import 到的本地源码 */
function importGraph(entry: string) {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), m[1]);
      const hit = [target, `${target}.ts`, `${target}.tsx`, join(target, 'index.ts')].find((p) => existsSync(p) && /\.(ts|tsx)$/.test(p));
      if (hit) walk(hit);
    }
  };
  walk(entry);
  return seen;
}

test('公开页不检查更新：入口依赖里没有检查模块，也不请求 GitHub', () => {
  const root = fileURLToPath(new URL('../app/src/', import.meta.url));
  const files = importGraph(join(root, 'public/main.tsx'));
  assert.ok(files.size > 5);
  for (const f of files) {
    assert.ok(!f.endsWith('update-check.ts'), f);
    assert.ok(!readFileSync(f, 'utf8').includes('api.github.com'), f);
  }
  // 登录后的应用确实接入了自动检查
  assert.ok(importGraph(join(root, 'app.tsx')).has(join(root, 'update-check.ts')));
  assert.match(readFileSync(join(root, 'app.tsx'), 'utf8'), /autoCheckUpdate\(\)/);
});

test('issue #21：一天发多个版本时不会整天停在「已是最新」', () => {
  const now = Date.UTC(2026, 10, 19, 12, 45);
  const r = (version: string) => ({ version, url: `https://github.com/imetn/calends/releases/tag/v${version}` });
  // 刚查过不到 6 小时不重复打扰；满 6 小时后的刷新或回到前台会重查
  assert.equal(UPDATE_CHECK_INTERVAL, 6 * 60 * 60 * 1000);
  assert.equal(autoCheckDue({ checkedAt: now - 2 * 60 * 60 * 1000, latest: r('1.43.0') }, now, UPDATE_CHECK_INTERVAL, '1.43.0'), false);
  assert.equal(autoCheckDue({ checkedAt: now - 6 * 60 * 60 * 1000, latest: r('1.43.0') }, now, UPDATE_CHECK_INTERVAL, '1.43.0'), true);
  // 打开设置页：结果超过 5 分钟就重查，5 分钟内不重复请求
  assert.equal(autoCheckDue({ checkedAt: now - SETTINGS_CHECK_INTERVAL, latest: r('1.43.0') }, now, SETTINGS_CHECK_INTERVAL, '1.43.0'), true);
  assert.equal(autoCheckDue({ checkedAt: now - 60_000, latest: r('1.43.0') }, now, SETTINGS_CHECK_INTERVAL, '1.43.0'), false);
  // 刚升级：缓存里的最新版比正在运行的旧，是升级前查的，按五分钟重查
  assert.equal(autoCheckDue({ checkedAt: now - SETTINGS_CHECK_INTERVAL, latest: r('1.42.0') }, now, UPDATE_CHECK_INTERVAL, '1.43.0'), true);
  // 但 GitHub 的 latest 一直落后于运行版本时不能每次都请求（未认证每 IP 每小时 60 次）
  assert.equal(autoCheckDue({ checkedAt: now - 60_000, latest: r('1.42.0') }, now, UPDATE_CHECK_INTERVAL, '1.43.0'), false);
  assert.equal(autoCheckDue({ checkedAt: now - 60_000, latest: r('1.44.0') }, now, UPDATE_CHECK_INTERVAL, '1.43.0'), false);

  const root = fileURLToPath(new URL('../app/src/', import.meta.url));
  const app = readFileSync(join(root, 'app.tsx'), 'utf8');
  assert.match(app, /if \(document\.visibilityState === 'visible'\) autoCheckUpdate\(\);/);
  assert.match(app, /document\.addEventListener\('visibilitychange', onVisible\);/);
  const settings = readFileSync(join(root, 'views/Settings.tsx'), 'utf8');
  assert.match(settings, /useEffect\(\(\) => autoCheckUpdate\(SETTINGS_CHECK_INTERVAL\), \[\]\);/);
  const check = readFileSync(join(root, 'update-check.ts'), 'utf8');
  assert.match(check, /autoCheckDue\(state\.cache, now, interval, APP_VERSION\)/);
});

test('多语言更新说明：支持注释标记、折叠语言块与语言标题，按用户语言回落链展示并兼容缓存', () => {
  assert.equal(parseReleaseLocale('zh-CN'), 'zh-CN');
  assert.equal(parseReleaseLocale('简体中文'), 'zh-CN');
  assert.equal(parseReleaseLocale('日本語'), 'ja');
  assert.equal(parseReleaseLocale('Highlights'), undefined);

  const url = 'https://github.com/imetn/calends/releases/tag/v1.103.0';

  // 1. 显式 <!-- locale:xx --> 标记
  const markerBody = [
    '<!-- locale:en -->',
    '## Highlights',
    '- Separated current price from upcoming renewals.',
    '<!-- locale:zh-CN -->',
    '## 更新亮点',
    '- 区分当前生效价与即将调价，并新增本地图标整理工具。',
    '<!-- locale:ja -->',
    '## ハイライト',
    '- 現在の価格と今後の価格改定を分けて表示します。',
  ].join('\n');
  const parsedMarker = parseRelease({ tag_name: 'v1.103.0', html_url: url, body: markerBody });
  assert.ok(parsedMarker?.notesByLocale);
  assert.deepEqual(notesForLocale(parsedMarker, 'zh-CN'), [
    { kind: 'h', text: '更新亮点' },
    { kind: 'li', text: '区分当前生效价与即将调价，并新增本地图标整理工具。' },
  ]);
  // 港繁 / 台繁无单独段时沿 fallbackChain 回落到简体中文，再回落英文
  assert.deepEqual(notesForLocale(parsedMarker, 'zh-HK'), notesForLocale(parsedMarker, 'zh-CN'));
  assert.deepEqual(notesForLocale(parsedMarker, 'ja'), [
    { kind: 'h', text: 'ハイライト' },
    { kind: 'li', text: '現在の価格と今後の価格改定を分けて表示します。' },
  ]);
  assert.deepEqual(notesForLocale(parsedMarker, 'fr'), [
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: 'Separated current price from upcoming renewals.' },
  ]);

  // 2. 英文主文 + <details><summary>简体中文</summary>...</details> 折叠块
  const detailsBody = [
    '## Highlights',
    '- Local smart icon formatting studio.',
    '',
    '<details>',
    '<summary>简体中文</summary>',
    '',
    '## 更新亮点',
    '- 新增纯本地图标智能整理工作台。',
    '',
    '## 升级说明',
    '- 无需新增数据库迁移。',
    '</details>',
  ].join('\n');
  const parsedDetails = parseRelease({ tag_name: 'v1.103.0', html_url: url, body: detailsBody });
  assert.deepEqual(notesForLocale(parsedDetails, 'en'), [
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: 'Local smart icon formatting studio.' },
  ]);
  assert.deepEqual(notesForLocale(parsedDetails, 'zh-CN'), [
    { kind: 'h', text: '更新亮点' },
    { kind: 'li', text: '新增纯本地图标智能整理工作台。' },
    { kind: 'h', text: '升级说明' },
    { kind: 'li', text: '无需新增数据库迁移。' },
  ]);

  // 3. 顶级语言标题（## English / ## 简体中文）
  const headingBody = ['## English', '- Faster sync.', '', '## 简体中文', '- 同步更快。'].join('\n');
  const byHeading = releaseNotesByLocale(headingBody);
  assert.deepEqual(byHeading?.en, [{ kind: 'li', text: 'Faster sync.' }]);
  assert.deepEqual(byHeading?.['zh-CN'], [{ kind: 'li', text: '同步更快。' }]);

  // 4. 缓存读写完整保留 notesByLocale，单语言旧缓存兼容
  const cached = parseUpdateCache(JSON.stringify({ checkedAt: 10, latest: parsedDetails }));
  assert.deepEqual(cached?.latest?.notesByLocale, parsedDetails?.notesByLocale);
  // 损坏的 notesByLocale 只丢多语言字段，不破坏版本与默认 notes
  const badCached = parseUpdateCache(JSON.stringify({ checkedAt: 10, latest: { ...parsedDetails, notesByLocale: { badLocale: [] } } }));
  assert.equal(badCached?.latest?.notesByLocale, undefined);
  assert.deepEqual(badCached?.latest?.notes, parsedDetails?.notes);

  // 5. 回归：代码围栏里的 <details> 不得误判为语言块；「更新说明」不作为语言别名；支持旗帜前缀与同行标记
  const fencedDetails = [
    '## Highlights',
    '- Real English note.',
    '',
    '```html',
    '<details><summary>简体中文</summary>',
    '- Example inside code block',
    '</details>',
    '```',
  ].join('\n');
  assert.equal(releaseNotesByLocale(fencedDetails), undefined);

  assert.equal(parseReleaseLocale('更新说明'), undefined);
  assert.equal(parseReleaseLocale('中文说明'), undefined);
  assert.equal(parseReleaseLocale('🇨🇳 简体中文'), 'zh-CN');

  const flagDetails = ['## Highlights', '- English summary.', '', '<details><summary>🇨🇳 简体中文</summary>', '- 中文摘要。', '</details>'].join('\n');
  const byFlag = releaseNotesByLocale(flagDetails);
  assert.deepEqual(byFlag?.en, [
    { kind: 'h', text: 'Highlights' },
    { kind: 'li', text: 'English summary.' },
  ]);
  assert.deepEqual(byFlag?.['zh-CN'], [{ kind: 'li', text: '中文摘要。' }]);

  const inlineMarker = ['<!-- locale:en --> English inline release note.', '<!-- locale:zh-CN --> 中文同行更新说明。'].join('\n');
  const byInline = releaseNotesByLocale(inlineMarker);
  assert.deepEqual(byInline?.en, [{ kind: 'p', text: 'English inline release note.' }]);
  assert.deepEqual(byInline?.['zh-CN'], [{ kind: 'p', text: '中文同行更新说明。' }]);
});
