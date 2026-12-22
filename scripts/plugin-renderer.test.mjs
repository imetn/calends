// 原生渲染器的静态边界，以及沙箱帧降级时不牵连别的插件。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('原生渲染路径里没有任何把字符串当标记或脚本的写法', () => {
  for (const file of ['NativeRenderer.tsx', 'SurfaceSession.ts', 'entities.ts', 'form-state.ts', 'session-frame.ts']) {
    const source = readFileSync(new URL(`../app/src/plugins/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, file);
  }
});

test('某插件的沙箱帧起不了 Worker，不摘掉别的插件正在用的帧', async () => {
  const saved = { document: globalThis.document, add: globalThis.addEventListener, remove: globalThis.removeEventListener, location: globalThis.location };
  const listeners = new Set();
  const frames = [];
  const answers = ['blob', 'none', 'data'];
  globalThis.location = { origin: 'https://ledger.example', pathname: '/' };
  globalThis.addEventListener = (type, fn) => type === 'message' && listeners.add(fn);
  globalThis.removeEventListener = (_, fn) => listeners.delete(fn);
  globalThis.document = {
    createElement: () => {
      const frame = {
        style: {},
        removed: false,
        contentWindow: { postMessage() {} },
        setAttribute(k, v) {
          if (k === 'sandbox') this.sandbox = v;
        },
        remove() {
          this.removed = true;
        },
      };
      return frame;
    },
    body: {
      appendChild: (frame) => {
        frames.push(frame);
        const worker = answers.shift();
        queueMicrotask(() => {
          for (const fn of Array.from(listeners))
            fn({ source: frame.contentWindow, origin: frame.sandbox ? 'null' : 'https://ledger.example', data: { type: 'ready', worker } });
        });
      },
    },
  };
  // base.ts 读的是 Vite 注入的环境变量，node 下换成恒等实现
  const hooks = registerHooks({
    load: (url, context, next) =>
      url.endsWith('/app/src/base.ts') ? { format: 'module', source: 'export const base = (p) => p;', shortCircuit: true } : next(url, context),
  });
  try {
    const { workerFrame } = await import('../app/src/plugins/sandbox.ts');
    const first = await workerFrame('demo-a');
    const second = await workerFrame('demo-b');
    assert.equal(second.mode, 'host');
    assert.equal(first.frame.removed, false);
    assert.equal(frames[1].removed, true);
    assert.equal((await workerFrame('demo-a')).frame, first.frame);
  } finally {
    hooks.deregister();
    Object.assign(globalThis, { document: saved.document, addEventListener: saved.add, removeEventListener: saved.remove, location: saved.location });
  }
});
