// 状态更新函数可能延后到渲染时才执行，那时事件的 currentTarget 已被清空，读它会让整页崩溃。
// 插件配置里先填服务器地址、再填密钥就是这样崩的：事件里的值必须先取出来，再交给更新函数。
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import test from 'node:test';

/** 找出 setXxx((prev) => …) 里直接读 currentTarget 的位置（行号） */
function lateReads(source) {
  const lines = [];
  for (const m of source.matchAll(/\bset[A-Z]\w*\(\s*\(?\w+\)?\s*=>/g)) {
    const open = source.indexOf('(', m.index);
    let depth = 0;
    let end = open;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    if (source.slice(open, end).includes('currentTarget')) lines.push(source.slice(0, m.index).split('\n').length);
  }
  return lines;
}

test('state updaters never read event.currentTarget', () => {
  assert.deepEqual(lateReads('onChange={(e) =>\n setSecrets((s) => ({ ...s, [k]: e.currentTarget.value }))}'), [2]);
  assert.deepEqual(lateReads('onChange={(e) => setName(e.currentTarget.value)}'), []);
  const files = globSync('app/src/**/*.{ts,tsx}', { cwd: new URL('..', import.meta.url).pathname });
  assert.ok(files.length > 50);
  const found = files.flatMap((f) => lateReads(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).map((l) => `${f}:${l}`));
  assert.deepEqual(found, []);
});
