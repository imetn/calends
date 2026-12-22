// 登记表里的 eager 声明要与实际的打包方式一致：true 的页面静态导入，false 的页面用 lazy()。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsers } from 'prettier/plugins/typescript';

test('每条路由的 eager 声明与页面组件的导入方式一致', () => {
  const source = readFileSync(new URL('../app/src/modules.tsx', import.meta.url), 'utf8');
  const ast = parsers.typescript.parse(source);
  const lazy = new Set([...source.matchAll(/^const (\w+) = lazy\(/gm)].map((m) => m[1]));
  const routes = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const prop = (name) => node.properties?.find((p) => p.key?.name === name)?.value;
    if (node.type === 'ObjectExpression' && prop('match')) routes.push([prop('match').value, prop('eager').value, source.slice(...prop('render').range)]);
    for (const [key, value] of Object.entries(node)) if (key !== 'loc' && key !== 'range') visit(value);
  };
  visit(ast);
  assert.ok(routes.length >= 17);
  for (const [match, eager, render] of routes) {
    const used = [...render.matchAll(/<([A-Z]\w+)/g)].map((m) => m[1]);
    assert.ok(used.length, match);
    for (const name of used) assert.equal(!lazy.has(name), eager, `${match}: ${name}`);
  }
});
