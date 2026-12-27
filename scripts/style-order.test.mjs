// 视图样式靠「排在 styles.css 后面」覆盖同优先级的基础样式。视图一旦被按需模块共用就会拆成单独的分包，排到基础样式前面，覆盖随之失效
// （人员页内边距、详情面板按钮边框都这样坏过）。应用静态用到的视图样式必须列进 vite.config.ts 的 APP_STYLES。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../app/src', import.meta.url));

/** 从一个入口沿静态 import 能走到的全部样式文件 */
function stylesFrom(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) return;
    for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s(?:(?!type\b)[^'"]*?\sfrom\s*)?['"](\.[^'"]+)['"]/gm))
      visit(resolve(dirname(file), m[1]));
  };
  visit(join(SRC, entry));
  return [...seen].filter((f) => f.endsWith('.css'));
}

test('应用静态用到的视图样式与 styles.css 打进同一个文件，公开页不受牵连', () => {
  const source = /const APP_STYLES =\s*\/(.+)\/;/.exec(readFileSync(new URL('../app/vite.config.ts', import.meta.url), 'utf8'));
  const grouped = new RegExp(source[1]);
  const app = stylesFrom('app.tsx');
  assert.ok(app.some((f) => f.endsWith('/styles.css')));
  const loose = app.filter((f) => (f.includes('/views/') || /\/(heroui|styles)\.css$/.test(f)) && !grouped.test(f));
  assert.deepEqual(loose, []);
  assert.deepEqual(
    stylesFrom('public/main.tsx').filter((f) => grouped.test(f)),
    [],
  );
});
