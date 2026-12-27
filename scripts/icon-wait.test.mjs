import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 打包真实的 marks.tsx，只把 useState 换成能由测试指定“现在渲染的是哪一处”的版本 */
async function loadMarks(dir) {
  const outfile = join(dir, 'marks.mjs');
  await build({
    stdin: { contents: "export { SubIcon } from './app/src/components/marks.tsx';", resolveDir: root, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    outfile,
    logLevel: 'silent',
    define: { 'import.meta.env': JSON.stringify({ BASE_URL: '/' }) },
    loader: { '.css': 'empty' },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    plugins: [
      {
        name: 'state-shim',
        setup(b) {
          b.onResolve({ filter: /^react$/ }, (a) => (a.importer.includes('/app/src/') ? { path: 'react', namespace: 'shim' } : undefined));
          b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
            contents: `export * from 'react-original';
              export function useState(initial) {
                const at = globalThis.iconSpot, i = at.cursor++;
                if (!(i in at.state)) at.state[i] = typeof initial === 'function' ? initial() : initial;
                return [at.state[i], (next) => { at.state[i] = typeof next === 'function' ? next(at.state[i]) : next; }];
              }`,
            resolveDir: root,
          }));
          b.onResolve({ filter: /^react-original$/ }, () => b.resolve('react', { resolveDir: root, kind: 'import-statement' }));
        },
      },
    ],
  });
  return import(pathToFileURL(outfile).href);
}

test('同一个图标在页面上有好几处时，每一处加载好都揭掉首字母，不只是最先加载好的那处', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'calends-icon-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.iconSpot;
  });
  const { SubIcon } = await loadMarks(dir);
  const spot = () => ({ state: {}, cursor: 0 });
  const render = (at) => {
    globalThis.iconSpot = at;
    at.cursor = 0;
    const base = SubIcon({ sub: { name: 'Claude', icon: '/brands/claude.webp', url: '', category: '' } });
    const children = [base.type(base.props).props.children].flat().filter(Boolean);
    return { covered: children.some((x) => x.props.className === 'ico-wait'), img: children.find((x) => x.type === 'img') };
  };
  const spots = [spot(), spot(), spot()];
  const first = spots.map(render);
  assert.deepEqual(
    first.map((x) => x.covered),
    [true, true, true],
  );
  // 三处都已经画出来了，图片才先后到达；每处只会因为自己的状态变化而重画
  for (const [i, { img }] of first.entries()) {
    const before = JSON.stringify(spots[i].state);
    img.props.onLoad({ currentTarget: { naturalWidth: 256 } });
    assert.notEqual(JSON.stringify(spots[i].state), before, `第 ${i + 1} 处没有重画`);
    assert.equal(render(spots[i]).covered, false);
  }
  // 之后才出现的同一个图标不用再等
  assert.equal(render(spot()).covered, false);
});
