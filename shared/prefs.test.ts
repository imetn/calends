import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImplicitSettingsTracker, implicitSettingsPatch, mergePrefs } from './prefs.ts';

test('按项合并：只改传来的项，null 删除', () => {
  const cur = { 'list-view': 'grid', theme: 'dark' };
  assert.deepEqual(mergePrefs(cur, { 'list-view': 'gantt' }), { 'list-view': 'gantt', theme: 'dark' });
  assert.deepEqual(mergePrefs(cur, { theme: null }), { 'list-view': 'grid' });
  assert.deepEqual(cur, { 'list-view': 'grid', theme: 'dark' }, '不改原对象');
});

test('不合规的键和值被丢弃', () => {
  const out = mergePrefs({}, { 'Bad Key': 'x', ok: 1, long: 'x'.repeat(5000), 'car-open': '["a"]', __proto__: 'x' });
  assert.deepEqual(out, { 'car-open': '["a"]' });
  assert.deepEqual(mergePrefs({ a: '1' }, null), { a: '1' });
  assert.deepEqual(mergePrefs({ a: '1' }, ['x']), { a: '1' });
});

test('数量上限：已有的项仍可修改，新项不再加入', () => {
  const full = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'v']));
  const out = mergePrefs(full, { k1: 'w', extra: 'v' });
  assert.equal(out.k1, 'w');
  assert.equal(out.extra, undefined);
});

test('implicitSettingsPatch：首屏就绪后一次性补齐 languageSeen 与 siteUrl，跳过只读、离线与本地开发地址', () => {
  assert.equal(implicitSettingsPatch(undefined, 'loading', 'zh-CN', 'https://subs.example.com'), undefined);
  assert.equal(implicitSettingsPatch({ settings: {} }, 'offline', 'zh-CN', 'https://subs.example.com'), undefined);
  assert.equal(implicitSettingsPatch({ readonly: true, settings: {} }, 'ready', 'zh-CN', 'https://subs.example.com'), undefined);

  assert.deepEqual(implicitSettingsPatch({ settings: {} }, 'ready', 'zh-CN', 'https://subs.example.com', '/'), {
    languageSeen: 'zh-CN',
    siteUrl: 'https://subs.example.com',
  });
  assert.equal(
    implicitSettingsPatch({ settings: { languageSeen: 'zh-CN', siteUrl: 'https://subs.example.com' } }, 'ready', 'zh-CN', 'https://subs.example.com', '/'),
    undefined,
  );
  assert.deepEqual(implicitSettingsPatch({ settings: { language: 'en' } }, 'ready', 'zh-CN', 'https://subs.example.com', '/calends/'), {
    siteUrl: 'https://subs.example.com/calends',
  });
  assert.equal(implicitSettingsPatch({ settings: { languageSeen: 'zh-CN' } }, 'ready', 'zh-CN', 'http://localhost:5173', '/'), undefined);
  assert.equal(implicitSettingsPatch({ settings: { languageSeen: 'zh-CN' } }, 'ready', 'zh-CN', 'http://127.0.0.1:8787', '/'), undefined);
  assert.equal(implicitSettingsPatch({ settings: { languageSeen: 'zh-CN' } }, 'ready', 'zh-CN', 'http://[::1]:8787', '/'), undefined);

  // 已有 https:// 与 languageSeen 后，不再被其他语言或入口反向覆写；允许从 http:// 升级到 https://
  assert.equal(
    implicitSettingsPatch({ settings: { languageSeen: 'zh-CN', siteUrl: 'https://subs.example.com' } }, 'ready', 'en', 'http://192.168.1.20:8787', '/'),
    undefined,
  );
  assert.equal(
    implicitSettingsPatch({ settings: { languageSeen: 'zh-CN', siteUrl: 'https://subs.example.com' } }, 'ready', 'en', 'https://other.example.com', '/'),
    undefined,
  );
  assert.deepEqual(
    implicitSettingsPatch({ settings: { languageSeen: 'zh-CN', siteUrl: 'http://192.168.1.20:8787' } }, 'ready', 'en', 'https://subs.example.com', '/'),
    { siteUrl: 'https://subs.example.com' },
  );
});

test('createImplicitSettingsTracker：连续失败回滚不无限重试，退出登录后重置，双设备零乒乓覆盖', () => {
  const tracker = createImplicitSettingsTracker();
  const initial = { settings: {} };
  const optimistic = { settings: { languageSeen: 'zh-CN', siteUrl: 'https://subs.example.com' } };

  // 连续 4 次乐观更新 + 失败回滚，只产生 1 次 PUT
  assert.deepEqual(tracker.next(initial, 'ready', 'zh-CN', 'https://subs.example.com', '/'), {
    languageSeen: 'zh-CN',
    siteUrl: 'https://subs.example.com',
  });
  for (let i = 0; i < 4; i++) {
    assert.equal(tracker.next(optimistic, 'ready', 'zh-CN', 'https://subs.example.com', '/'), undefined);
    assert.equal(tracker.next(initial, 'ready', 'zh-CN', 'https://subs.example.com', '/'), undefined);
  }
  // 退出登录重置后再次登录可重新尝试
  assert.equal(tracker.next(undefined, 'login', 'zh-CN', 'https://subs.example.com', '/'), undefined);
  assert.deepEqual(tracker.next(initial, 'ready', 'zh-CN', 'https://subs.example.com', '/'), {
    languageSeen: 'zh-CN',
    siteUrl: 'https://subs.example.com',
  });

  // 双设备（中文公网与英文局域网）交替拉取同步快照不反复互写
  const devA = createImplicitSettingsTracker();
  const devB = createImplicitSettingsTracker();
  const shared = { settings: {} as { languageSeen?: string; siteUrl?: string } };
  const pA = devA.next(shared, 'ready', 'zh-CN', 'https://subs.example.com', '/');
  assert.deepEqual(pA, { languageSeen: 'zh-CN', siteUrl: 'https://subs.example.com' });
  Object.assign(shared.settings, pA);
  for (let round = 0; round < 3; round++) {
    assert.equal(devB.next(shared, 'ready', 'en', 'http://192.168.1.20:8787', '/'), undefined);
    assert.equal(devA.next(shared, 'ready', 'zh-CN', 'https://subs.example.com', '/'), undefined);
  }
});
