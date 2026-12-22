// 插件手册的上手示例照抄即可安装、能画出节点树；每个示例插件包都通过真实清单校验。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validatePluginManifest } from '../shared/plugin-contract.ts';
import { NODE_TYPES, validateUITree } from '../shared/plugin-ui.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const hash = (text) => createHash('sha256').update(text).digest('hex');

for (const doc of ['docs/plugins.md', 'docs/plugins.zh-CN.md'])
  test(`${doc}：上手示例通过清单与节点表校验`, async () => {
    const starter = read(doc).split(/^## 2\. /m)[0];
    const [main, strings, bundle] = [...starter.matchAll(/^ *```(?:js|json)\n([\s\S]*?)^ *```/gm)].map((m) => m[1].replace(/^ {3}/gm, ''));
    const { manifest } = JSON.parse(bundle);
    const files = { 'main.js': main, 'strings/en.json': strings };
    assert.deepEqual(Object.keys(manifest.assets), Object.keys(files));
    for (const [path, text] of Object.entries(files)) manifest.assets[path] = hash(text);
    const checked = validatePluginManifest(manifest);
    assert.ok(checked.ok, JSON.stringify(checked.issues));

    let def;
    const ui = Object.fromEntries(NODE_TYPES.map((type) => [type, (props, children) => ({ ...props, type, ...(children && { children }) })]));
    for (const subscriptions of [[], [{ id: 'a', price: 9, currency: 'USD' }]]) {
      const calends = { surface: (_, d) => (def = d), getData: async () => ({ subscriptions }) };
      new Function('calends', 'ui', main)(calends, ui);
      const tree = def.render({ data: await def.load(), t: (key) => JSON.parse(strings)[key] });
      const result = validateUITree(JSON.parse(JSON.stringify(tree)));
      assert.ok(result.ok, JSON.stringify(result.issues));
      assert.deepEqual(result.warnings, []);
    }
  });

test('每个示例插件包：清单通过校验，资源与哈希一致', () => {
  for (const id of readdirSync(join(root, 'examples/plugins'))) {
    let text;
    try {
      text = read(`examples/plugins/${id}/bundle.json`);
    } catch {
      continue;
    }
    const { manifest, assets = {} } = JSON.parse(text);
    // 官方插件用保留 ID 时按官方来源校验
    const checked = validatePluginManifest(manifest, { allowReserved: true });
    assert.ok(checked.ok, `${id} ${JSON.stringify(checked.issues)}`);
    assert.deepEqual(Object.keys(manifest.assets ?? {}).sort(), Object.keys(assets).sort(), id);
    for (const [path, content] of Object.entries(assets)) assert.equal(manifest.assets[path], hash(content), `${id} ${path}`);
  }
});

test('手册里没有已经删掉的页面桥接口', () => {
  for (const doc of ['docs/plugins.md', 'docs/plugins.zh-CN.md', 'packages/plugin-sdk/README.md'])
    assert.doesNotMatch(read(doc), /window\.calends|ui\.resize|ui\.toast|setModal|page\.html|rowActions|\u00b7/, doc);
});
