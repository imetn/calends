// 插件页桥接与 Worker 回退链的边界：引导页去掉 WebRTC、主题令牌只经 setProperty、同源 Worker 宿主页锁死 CSP，
// 以及宿主侧的提示清洗、高度夹紧与令牌白名单；两个 Worker 引导脚本在 node:vm 里真实执行（降级链、nonce 绑定、前置脚本）。只用虚构数据。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { PAGE_THEME_TOKENS, hasControlChar, isSafeTokenValue } from '../shared/plugin-contract.ts';
import { WORKER_PRELUDE, pluginPreAuth } from '../worker/plugins/routes.ts';
import { sandboxBootCsp, workerHostCsp } from '../worker/security-headers.ts';
import {
  PAGE_MAX_HEIGHT,
  PAGE_MAX_PAYLOAD_BYTES,
  PAGE_MIN_HEIGHT,
  TOAST_MAX_CHARS,
  MODAL_MIN_VISIBLE,
  clampPageHeight,
  cleanToast,
  modalVeils,
  modalViewport,
  payloadBytes,
  takeRate,
} from '../app/src/plugins/bridge-limits.ts';

// 沙箱全局里需要被删掉的构造器占位
function Stub() {}

const boot = async (name) => pluginPreAuth(new Request(`https://ledger.example/api/plugins/${name}`), {}, `/api/plugins/${name}`, false);

test('页面引导页：删除并锁住 WebRTC 构造器，主题令牌只经 style.setProperty 写入', async () => {
  const html = await (await boot('page-boot')).text();
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) assert.ok(html.includes(`'${k}'`), k);
  assert.match(html, /setProperty\(/);
  assert.match(html, /calends:theme/);
  // 不拼接样式表：没有 <style> 注入，也不写 textContent / innerHTML 到样式节点
  assert.doesNotMatch(html, /createElement\(['"]style['"]\)/);
  assert.doesNotMatch(html, /\.textContent\s*=\s*[^;]*--/);
  for (const k of PAGE_THEME_TOKENS) assert.ok(html.includes(JSON.stringify(k)), k);
});

test('同源 Worker 宿主页：锁死的 CSP、仅同源嵌入、只认同源消息', async () => {
  const res = await boot('worker-host');
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.equal(csp, workerHostCsp());
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /worker-src data:(;|$)/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /blob:|https?:/);
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  const html = await res.text();
  assert.match(html, /ev\.origin !== location\.origin|ev\.origin === location\.origin/);
  assert.doesNotMatch(html, /postMessage\([^)]*'\*'\)/);
});

test('沙箱引导页：Worker 允许 blob: 与 data:，先探测再用，都不行就拒绝执行', async () => {
  assert.match(sandboxBootCsp(), /worker-src blob: data:/);
  const html = await (await boot('sandbox-boot')).text();
  assert.match(html, /blocked: ?true/);
  assert.match(html, /worker blocked/);
});

test('主题令牌：白名单全是自定义属性，危险值一律拒绝', () => {
  assert.ok(PAGE_THEME_TOKENS.length > 0);
  for (const k of PAGE_THEME_TOKENS) assert.match(k, /^--[a-z0-9-]+$/);
  for (const ok of ['#0a84ff', 'rgb(1 2 3 / 50%)', '12px', '-apple-system, "Segoe UI", sans-serif']) assert.equal(isSafeTokenValue(ok), true, ok);
  for (const bad of ['', 'url(https://evil.example/x)', 'var(--x)', '@import "x"', 'red;background:red', 'a{b}', '<b>', 'a\\62', 'a\nb', 'x'.repeat(301), 5]) {
    assert.equal(isSafeTokenValue(bad), false, String(bad));
  }
});

test('宿主侧提示清洗：去控制与双向字符、超长与非法语气拒绝', () => {
  assert.deepEqual(cleanToast('Saved\u202e 3 items\u0007', undefined), { text: 'Saved 3 items', tone: 'info' });
  assert.equal(cleanToast('ok', 'warning').tone, 'warning');
  assert.throws(() => cleanToast('ok', 'error'));
  assert.throws(() => cleanToast('ok', 'danger'));
  assert.throws(() => cleanToast('\u200e\u0000 ', 'info'));
  assert.throws(() => cleanToast('x'.repeat(TOAST_MAX_CHARS + 1)));
  assert.equal(cleanToast('x'.repeat(TOAST_MAX_CHARS)).text.length, TOAST_MAX_CHARS);
  assert.throws(() => cleanToast({ toString: () => 'x' }));
});

test('宿主侧高度：夹到 [320, 8000]，非有限正数拒绝', () => {
  assert.equal(clampPageHeight(10), PAGE_MIN_HEIGHT);
  assert.equal(clampPageHeight(1e9), PAGE_MAX_HEIGHT);
  assert.equal(clampPageHeight(640.4), 640);
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '400', null]) assert.throws(() => clampPageHeight(bad), String(bad));
});

// ---------- 引导脚本在 node:vm 里真实执行：blob / data / none 降级链、Worker 宿主 nonce、前置脚本 ----------

const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(pred, label) {
  for (let i = 0; i < 200; i++) {
    const v = pred();
    if (v) return v;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}
/** vm 上下文里的对象跨了 realm：比较前先拷回本 realm */
const plain = (v) => JSON.parse(JSON.stringify(v));
const scriptOf = (html) => html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
const DATA_PREFIX = 'data:text/javascript;charset=utf-8,';

/**
 * 假 Worker：按 cfg 决定 blob: / data: 地址能否起；起来后把源码放进一个新的 vm 上下文里真实执行（前置脚本 + 插件代码），
 * 上下文里先放好 fetch、Worker、SharedWorker 等真实存在的全局，用来验证前置脚本确实把它们删掉了。
 */
function workerClass(cfg, blobs, spawned) {
  return class FakeWorker {
    constructor(url) {
      const kind = url.startsWith('blob:') ? 'blob' : url.startsWith('data:') ? 'data' : 'other';
      if (cfg[kind] !== 'ok') throw new Error('SecurityError');
      const source = kind === 'blob' ? blobs.get(url) : decodeURIComponent(url.slice(DATA_PREFIX.length));
      this.terminated = false;
      this.kind = kind;
      spawned.push(this);
      const ctx = {
        origin: cfg.workerOrigin ?? 'null',
        fetch: () => 'net',
        XMLHttpRequest: Stub,
        WebSocket: Stub,
        EventSource: Stub,
        importScripts: () => {},
        indexedDB: {},
        caches: {},
        BroadcastChannel: Stub,
        Worker: Stub,
        SharedWorker: Stub,
        ServiceWorker: Stub,
        JSON,
        Promise,
        Error,
        String,
        Object,
        postMessage: (d) =>
          setImmediate(() => {
            if (!this.terminated) this.onmessage?.({ data: d });
          }),
      };
      ctx.self = ctx;
      this.ctx = vm.createContext(ctx);
      setImmediate(() => {
        try {
          vm.runInContext(source, this.ctx);
        } catch (e) {
          this.error = e;
          if (!this.terminated) this.onerror?.({ preventDefault() {}, message: e.message });
        }
      });
    }
    postMessage(msg) {
      setImmediate(() => {
        if (!this.terminated && typeof this.ctx.onmessage === 'function') this.ctx.onmessage({ data: msg });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };
}

/** 在 vm 里跑一个引导脚本：返回发给父窗口的消息、模拟父窗口发消息的函数与起过的 Worker */
function runHost(script, cfg = {}) {
  const out = [];
  const listeners = [];
  const blobs = new Map();
  const spawned = [];
  let n = 0;
  const parent = { postMessage: (msg, target) => out.push({ msg, target }) };
  const ctx = {
    parent,
    location: { origin: 'https://ledger.example' },
    addEventListener: (type, fn) => type === 'message' && listeners.push(fn),
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    JSON,
    Map,
    Promise,
    Error,
    String,
    // 用 new 调用时返回这个对象，避免空类
    Blob: function fakeBlob(parts) {
      return { text: parts.join('') };
    },
    URL: {
      createObjectURL: (b) => {
        const id = `blob:null/${++n}`;
        blobs.set(id, b.text);
        return id;
      },
      revokeObjectURL: (id) => blobs.delete(id),
    },
    Worker: workerClass(cfg, blobs, spawned),
  };
  vm.runInContext(script, vm.createContext(ctx));
  const send = (data, origin = cfg.parentOrigin ?? 'null', source = parent) => {
    for (const fn of listeners) fn({ source, origin, data });
  };
  return { out, send, spawned, msgs: () => out.map((x) => x.msg) };
}

const bootScript = async () => scriptOf(await (await boot('sandbox-boot')).text());
const hostScript = async () => scriptOf(await (await boot('worker-host')).text());
const card = "calends.card('x', (i) => ({ v: i.a + 1 }));";

test('vm 执行 sandbox-boot：blob 探测成功，用 blob Worker 跑插件，结果回父窗口', async () => {
  const h = runHost(await bootScript(), { blob: 'ok', data: 'ok' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'blob');
  h.send({ type: 'run', callId: 'c1', nonce: 'n1', source: card, cardId: 'x', input: { a: 1 } });
  const res = await waitFor(() => h.msgs().find((m) => m.type === 'result'), 'result');
  assert.deepEqual(plain(res), { type: 'result', callId: 'c1', nonce: 'n1', ok: true, out: { v: 2 } });
  assert.ok(h.spawned.every((w) => w.kind === 'blob'));
  assert.ok(
    h.spawned.every((w) => w.terminated),
    '探测与运行用完都 terminate',
  );
});

test('vm 执行 sandbox-boot：blob 被拒时退到 data，并且只用 data 跑', async () => {
  const h = runHost(await bootScript(), { blob: 'throw', data: 'ok' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'data');
  h.send({ type: 'run', callId: 'c1', nonce: 'n1', source: card, cardId: 'x', input: { a: 41 } });
  const res = await waitFor(() => h.msgs().find((m) => m.type === 'result'), 'result');
  assert.deepEqual(plain(res.out), { v: 42 });
  assert.ok(h.spawned.length >= 2 && h.spawned.every((w) => w.kind === 'data'));
});

test('vm 执行 sandbox-boot：两种都起不来时 ready 报 none，run 一律 blocked（fail-closed，不在主线程跑）', async () => {
  const h = runHost(await bootScript(), { blob: 'throw', data: 'throw' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'none');
  h.send({ type: 'run', callId: 'c1', nonce: 'n1', source: "throw new Error('must not run on main thread')", cardId: 'x', input: {} });
  const res = await waitFor(() => h.msgs().find((m) => m.type === 'result'), 'result');
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(h.spawned.length, 0);
});

test('vm 执行 sandbox-boot：Worker 来源不是不透明来源时前置脚本抛错，探测失败为 none', async () => {
  const h = runHost(await bootScript(), { blob: 'ok', data: 'ok', workerOrigin: 'https://ledger.example' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'none');
  assert.ok(h.spawned.every((w) => /worker origin not opaque/.test(w.error?.message ?? '')));
});

test('vm 执行 worker-host：probe 成功后必须先 init 绑定 nonce，run / abort 只认同一个 nonce', async () => {
  const h = runHost(await hostScript(), { data: 'ok', parentOrigin: 'https://ledger.example' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'data');
  assert.ok(
    h.out.every((x) => x.target === 'https://ledger.example'),
    '只发给同源父窗口',
  );
  const run = (nonce, callId, source = card) => h.send({ type: 'run', callId, nonce, source, cardId: 'x', input: { a: 1 } });
  // 没 init：run 被忽略
  run('n1', 'c0');
  // 空 nonce 与非字符串 nonce 的 init 被拒
  h.send({ type: 'init', nonce: '' });
  h.send({ type: 'init', nonce: 7 });
  run('', 'c0b');
  await tick();
  await tick();
  assert.equal(h.msgs().filter((m) => m.type === 'result').length, 0);
  h.send({ type: 'init', nonce: 'n1' });
  // 第二次 init 不能改绑
  h.send({ type: 'init', nonce: 'evil' });
  run('evil', 'c1');
  run('n1', 'c2');
  const res = await waitFor(() => h.msgs().find((m) => m.type === 'result'), 'result');
  assert.equal(res.callId, 'c2');
  assert.deepEqual(plain(res.out), { v: 2 });
  assert.equal(h.msgs().filter((m) => m.type === 'result' && m.callId === 'c1').length, 0);
  // abort：错的 nonce 不停，对的 nonce 立即 terminate
  run('n1', 'hang', "calends.card('x', () => new Promise(() => {}));");
  const hang = await waitFor(() => h.spawned.at(-1)?.ctx && h.spawned.length >= 3 && h.spawned.at(-1), 'hang worker');
  h.send({ type: 'abort', callId: 'hang', nonce: 'evil' });
  await tick();
  assert.equal(hang.terminated, false);
  h.send({ type: 'abort', callId: 'hang', nonce: 'n1' });
  assert.equal(hang.terminated, true);
  // 别的来源的消息一律不认
  h.send({ type: 'run', callId: 'x1', nonce: 'n1', source: card, cardId: 'x', input: { a: 1 } }, 'https://evil.example');
  await tick();
  await tick();
  assert.equal(h.msgs().filter((m) => m.callId === 'x1').length, 0);
});

test('vm 执行 worker-host：data Worker 也起不来时 ready 报 none，run 回 blocked（链条到底 fail-closed）', async () => {
  const h = runHost(await hostScript(), { data: 'throw', parentOrigin: 'https://ledger.example' });
  const ready = await waitFor(() => h.msgs().find((m) => m.type === 'ready'), 'ready');
  assert.equal(ready.worker, 'none');
  h.send({ type: 'init', nonce: 'n1' });
  h.send({ type: 'run', callId: 'c1', nonce: 'n1', source: card, cardId: 'x', input: { a: 1 } });
  const res = await waitFor(() => h.msgs().find((m) => m.type === 'result'), 'result');
  assert.equal(res.blocked, true);
  assert.equal(res.ok, false);
});

test('前置脚本：先断言不透明来源，再删掉联网入口与嵌套 Worker 构造器', async () => {
  const globals = () => ({
    fetch: () => 1,
    Worker: Stub,
    SharedWorker: Stub,
    ServiceWorker: Stub,
    XMLHttpRequest: Stub,
    WebSocket: Stub,
    importScripts: () => {},
    postMessage: () => {},
    JSON,
    Object,
    String,
    Error,
  });
  const bad = vm.createContext({ ...globals(), origin: 'https://ledger.example' });
  bad.self = bad;
  assert.throws(() => vm.runInContext(`${WORKER_PRELUDE}globalThis.ran = true;`, bad), /worker origin not opaque/);
  assert.equal(bad.ran, undefined, '断言失败时插件代码一行都不跑');
  assert.equal(typeof bad.calends, 'undefined');
  const ok = vm.createContext({ ...globals(), origin: 'null' });
  ok.self = ok;
  vm.runInContext(
    `${WORKER_PRELUDE}globalThis.seen = [typeof fetch, typeof Worker, typeof SharedWorker, typeof ServiceWorker, typeof XMLHttpRequest, typeof WebSocket, typeof importScripts];
     try { self.Worker = function () {}; } catch (e) {}
     globalThis.after = typeof Worker;`,
    ok,
  );
  assert.deepEqual(plain(ok.seen), Array(7).fill('undefined'));
  assert.equal(ok.after, 'undefined', '删掉后不能再赋值回来');
  assert.equal(typeof ok.calends.card, 'function');
  assert.ok(WORKER_PRELUDE.indexOf("self.origin!=='null'") < WORKER_PRELUDE.indexOf('__cards'), '来源断言是第一步');
});

test('页面引导页：禁止插件再嵌 iframe（createElement / createElementNS 拒绝、MutationObserver 摘除、contentWindow 读成 null）', async () => {
  const html = await (await boot('page-boot')).text();
  assert.match(html, /Document\.prototype, 'createElement'/);
  assert.match(html, /Document\.prototype, 'createElementNS'/);
  assert.match(html, /MutationObserver/);
  assert.match(html, /HTMLIFrameElement\.prototype/);
  assert.ok(html.indexOf("'createElement'") < html.indexOf('const mount'), '在挂载插件页面之前装好');
});

test('宿主侧提示字符集与 hasControlChar 对齐：\\u061c、零宽字符与 BOM 都去掉', () => {
  for (const c of ['\u061c', '\u200b', '\u200c', '\u200d', '\ufeff', '\u202e', '\u2066']) {
    assert.equal(hasControlChar(`a${c}b`), true, c.codePointAt(0).toString(16));
    assert.equal(cleanToast(`a${c}b`).text, 'ab', c.codePointAt(0).toString(16));
  }
});

test('宿主侧桥接限制：参数按序列化字节计、循环引用视为超限；频控滑动窗口对快捷键同样生效', () => {
  assert.equal(payloadBytes({ a: 'x' }), 9);
  assert.ok(payloadBytes({ s: 'x'.repeat(PAGE_MAX_PAYLOAD_BYTES) }) > PAGE_MAX_PAYLOAD_BYTES);
  const loop = {};
  loop.self = loop;
  assert.equal(payloadBytes(loop), Number.POSITIVE_INFINITY);
  const recent = [];
  for (let i = 0; i < 20; i++) assert.equal(takeRate(recent, 1000, 20), true);
  assert.equal(takeRate(recent, 1500, 20), false);
  assert.equal(takeRate(recent, 2000, 20), true, '一秒后窗口滑过');
});

test('ui.setModal：引导页暴露 setModal 与 onModalDismiss，宿主回可见区域并用四条外围遮罩铺满帧外，遮罩与帧内同一令牌', async () => {
  const html = await (await boot('page-boot')).text();
  assert.match(html, /setModal: \(open\) => call\('ui\.setModal', \{ open: open === true \}\)/);
  assert.match(html, /m\.type === 'modal-dismiss'/);
  assert.match(html, /calends:modal-dismiss/);
  assert.ok(PAGE_THEME_TOKENS.includes('--backdrop'));
  for (const k of ['--gray-9', '--fill-2', '--unpaid-hatch', '--unpaid-line', '--unpaid-border', '--green', '--red'])
    assert.ok(PAGE_THEME_TOKENS.includes(k), k);

  // 帧在视口中间：可见区域从帧顶开始，高度到视口底边为止
  assert.deepEqual(modalViewport({ top: 120, left: 260, right: 1240, bottom: 2400 }, 800), {
    ok: true,
    visibleTop: 0,
    visibleHeight: 680,
    viewportHeight: 800,
  });
  // 短页面（只有一张卡片，帧底高于视口底）：仍给足到视口底边的可用高度，插件才能撑开帧不裁切弹窗
  assert.deepEqual(modalViewport({ top: 102, left: 292, right: 1248, bottom: 537 }, 800), {
    ok: true,
    visibleTop: 0,
    visibleHeight: 698,
    viewportHeight: 800,
  });
  // 帧已向上滚出 900 px：可见区域从帧内 900 px 处开始，占满整个视口
  assert.deepEqual(modalViewport({ top: -900, left: 260, right: 1240, bottom: 1500 }, 800), {
    ok: true,
    visibleTop: 900,
    visibleHeight: 800,
    viewportHeight: 800,
  });
  // 帧几乎滚出：仍按最小可见高度居中，不把弹窗压扁
  assert.equal(modalViewport({ top: 700, left: 0, right: 100, bottom: 1600 }, 800).visibleHeight, MODAL_MIN_VISIBLE);

  // 四条遮罩正好铺满帧外：上条到帧顶，下条从帧底起，左右两条与帧等高
  const rect = { top: 120, left: 260, right: 1240, bottom: 2400 };
  const [top, bottom, left, right] = modalVeils(rect);
  assert.deepEqual(top, { top: 0, left: 0, right: 0, height: 120 });
  assert.deepEqual(bottom, { top: 2400, left: 0, right: 0, bottom: 0 });
  assert.deepEqual(left, { top: 120, left: 0, width: 260, height: 2280 });
  assert.deepEqual(right, { top: 120, left: 1240, right: 0, height: 2280 });
  // 帧顶已滚出视口：上条高度为 0，左右两条从视口顶部开始
  const scrolled = modalVeils({ top: -300, left: 260, right: 1240, bottom: 500 });
  assert.equal(scrolled[0].height, 0);
  assert.equal(scrolled[2].top, 0);
  assert.equal(scrolled[2].height, 500);

  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../app/src/plugins/PluginPageView.tsx', import.meta.url), 'utf8');
  assert.match(view, /case 'ui\.setModal'/);
  // 宿主确认卡或选图卡打开时外围遮罩让开；卸载与出错都复原滚动
  assert.match(view, /modalOpen &&\s+veil &&\s+!proposal &&\s+!attach &&/);
  assert.match(view, /root\.style\.overflow = prevOverflow/);
  assert.match(view, /m\.type === 'error'\) \{\s+done = true;\s+setModalOpen\(false\)/);
  const css = readFileSync(new URL('../app/src/plugins/plugins.css', import.meta.url), 'utf8');
  assert.match(css, /\.plg-modal-veil \{[^}]*position: fixed;[^}]*background: var\(--backdrop\);/);
  assert.match(css, /\.plg-page-frame\.plg-modal-open \{[^}]*border-radius: 0 !important;/);
  const tokens = readFileSync(new URL('../app/src/design-tokens.css', import.meta.url), 'utf8');
  assert.equal(tokens.match(/--backdrop: color-mix\(in srgb, var\(--black-a12\) \d+%, transparent\);/g)?.length, 2, 'light and dark backdrop');
});
