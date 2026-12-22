// 带界面的官方插件与组件陈列：文案和界面标题跟齐应用支持的全部语言。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const LOCALES = readdirSync(join(root, 'shared/locales'), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort();

for (const id of ['carpool-bundle', 'carpool-calendar', 'resource-ledger', 'component-gallery'])
  test(`${id}：${LOCALES.length} 种语言的键与占位符跟 en 一致，界面标题齐全，打包内容与文件一致`, () => {
    const dir = `examples/plugins/${id}`;
    const { manifest, assets } = JSON.parse(read(`${dir}/bundle.json`));
    assert.deepEqual(Object.keys(manifest.strings).sort(), LOCALES);
    const en = JSON.parse(read(`${dir}/strings/en.json`));
    for (const locale of LOCALES) {
      const path = manifest.strings[locale];
      assert.equal(assets[path], read(`${dir}/${path}`), `${locale} 改完要重新打包`);
      const strings = JSON.parse(assets[path]);
      assert.deepEqual(Object.keys(strings), Object.keys(en), locale);
      for (const [key, text] of Object.entries(strings)) {
        assert.ok(text.trim(), `${locale} ${key}`);
        assert.doesNotMatch(text, /\u00b7/, `${locale} ${key}`);
        assert.deepEqual(placeholders(text), placeholders(en[key]), `${locale} ${key}`);
      }
    }
    for (const list of Object.values(manifest.contributes))
      for (const item of Array.isArray(list) ? list : [])
        if (item?.title && typeof item.title === 'object') {
          assert.deepEqual(
            LOCALES.filter((locale) => locale !== 'en' && !item.title[locale]),
            [],
            `${item.id} 标题`,
          );
          // en 走 default
          assert.ok(item.title.default, `${item.id} 默认标题`);
        }
  });
