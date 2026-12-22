// 插件会话协议端到端（node:vm）：真实导出的引导页脚本与 Worker 前置脚本原样执行，经信封连到真实的 SessionPool。
// 时钟是假的：所有消息投递与计时器都排在同一个队列里，确认停留几十秒也不用真等。只用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { SessionPool, envelopeLink } from '../app/src/plugins/SurfaceSession.ts';
import { SANDBOX_BOOT_HTML, WORKER_HOST_HTML } from '../worker/plugins/routes.ts';

const ORIGIN = 'https://ledger.example';
const DATA_PREFIX = 'data:text/javascript;charset=utf-8,';
const COLLECT = readFileSync(new URL('../app/src/dev/fixtures/collect.js', import.meta.url), 'utf8');
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const scriptOf = (html) => html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
const drain = () => new Promise((r) => setImmediate(r));

function fakeClock() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout: (fn, ms = 0) => {
      timers.set(++seq, { at: now + Math.max(0, ms), id: seq, fn });
      return seq;
    },
    clearTimeout: (id) => void timers.delete(id),
    random: () => ++seq,
    /** 推进 ms：按到期顺序执行，每一步之间放空微任务 */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await drain();
        let next;
        for (const t of timers.values()) if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t;
        if (!next || next.at > end) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = end;
      await drain();
    },
  };
  return clock;
}

/** 假 Worker：源码在新的 vm 上下文里真实执行；每条消息限时执行，同步死循环就像真 Worker 一样从此不回应 */
function workerClass(clock, blobs, spawned) {
  return class FakeWorker {
    constructor(url) {
      const source = url.startsWith('blob:') ? blobs.get(url) : decodeURIComponent(url.slice(DATA_PREFIX.length));
      this.terminated = false;
      this.hung = false;
      spawned.push(this);
      const listeners = [];
      this.printed = [];
      const ctx = {
        console: { error: (...args) => this.printed.push(args.join(' ')) },
        origin: 'null',
        Date: { now: clock.now },
        setTimeout: clock.setTimeout,
        addEventListener: (type, fn) => type === 'message' && listeners.push(fn),
        postMessage: (d) => {
          const data = plain(d);
          clock.setTimeout(() => !this.terminated && this.onmessage?.({ data }), 0);
        },
        __listeners: listeners,
      };
      ctx.self = ctx;
      this.ctx = vm.createContext(ctx);
      clock.setTimeout(() => this.run(source), 0);
    }
    run(code) {
      if (this.terminated || this.hung) return;
      try {
        vm.runInContext(code, this.ctx, { timeout: 100 });
      } catch (e) {
        if (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') this.hung = true;
        else this.onerror?.({ preventDefault() {}, message: e.message });
      }
    }
    postMessage(msg) {
      const data = plain(msg);
      clock.setTimeout(() => {
        this.ctx.incoming = data;
        this.run('for (const f of [...__listeners, ...(typeof onmessage === "function" ? [onmessage] : [])]) f({ data: incoming })');
      }, 0);
    }
    terminate() {
      this.terminated = true;
    }
  };
}

/** 跑一个真实引导页脚本，返回与它收发消息的端口 */
async function bootFrame(clock, level) {
  const listeners = new Set();
  const inbound = [];
  const blobs = new Map();
  const spawned = [];
  const out = [];
  let n = 0;
  const parent = {
    postMessage: (msg) => {
      const data = plain(msg);
      clock.setTimeout(() => {
        out.push(data);
        for (const fn of listeners) fn(data);
      }, 0);
    },
  };
  const ctx = {
    parent,
    location: { origin: ORIGIN },
    Date: { now: clock.now },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    addEventListener: (type, fn) => type === 'message' && inbound.push(fn),
    Worker: workerClass(clock, blobs, spawned),
    Blob: function (parts) {
      this.text = parts.join('');
    },
    URL: {
      createObjectURL: (blob) => {
        const url = `blob:${++n}`;
        blobs.set(url, blob.text);
        return url;
      },
      revokeObjectURL: (url) => blobs.delete(url),
    },
  };
  vm.runInContext(scriptOf(level === 'host' ? WORKER_HOST_HTML : SANDBOX_BOOT_HTML), vm.createContext(ctx));
  const port = {
    send: (data) => {
      const copy = plain(data);
      clock.setTimeout(() => inbound.forEach((fn) => fn({ source: parent, origin: ORIGIN, data: copy })), 0);
    },
    listen: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  await clock.advance(5);
  assert.ok(out.some((m) => m.type === 'ready' && m.worker !== 'none'));
  if (level === 'host') port.send({ type: 'init', nonce: 'nonce-1' });
  return { port, out, spawned, nonce: 'nonce-1' };
}

function setup() {
  const clock = fakeClock();
  const logs = [];
  const pool = new SessionPool(clock, (m) => logs.push(m));
  const frames = new Map();
  const pluginHost = (pluginId, source, handlers = {}, level = 'sandbox') => ({
    pluginId,
    handlers,
    async connect(sid, onMessage) {
      let frame = frames.get(pluginId);
      if (!frame) frames.set(pluginId, (frame = await bootFrameLater(level)));
      return envelopeLink(frame.port, { sid, nonce: frame.nonce, source, strings: { confirm: '确认' }, level }, onMessage);
    },
  });
  // connect 在时钟推进途中被调用：引导页的就绪等待要靠同一个时钟，这里提前备好
  const ready = { sandbox: [], host: [] };
  const bootFrameLater = (level) => Promise.resolve(ready[level].shift());
  const prepare = async (level = 'sandbox', count = 1) => {
    for (let i = 0; i < count; i++) ready[level].push(await bootFrame(clock, level));
  };
  /** 打开界面并扮演渲染器：每次画面更新后回报 committed */
  const open = (host, surface, extra = {}) => {
    const instance = pool.open(host, {
      surface,
      params: { id: 'demo', ...extra.params },
      ctx: { today: '2026-01-15', locale: 'zh-CN', compact: false, readonly: false, slot: 'page' },
      ...extra.options,
    });
    instance.subscribe(() => clock.setTimeout(() => instance.committed(instance.getSnapshot().rev), 0));
    return instance;
  };
  return { clock, pool, logs, frames, pluginHost, prepare, open };
}

const find = (value, match) => {
  if (!value || typeof value !== 'object') return undefined;
  if (!Array.isArray(value) && match(value)) return value;
  for (const child of Object.values(value)) {
    const hit = find(child, match);
    if (hit) return hit;
  }
  return undefined;
};
const node = (instance, type, key) => find(instance.getSnapshot().tree, (n) => n.type === type && (key === undefined || n.key === key));
const text = (instance, key) => node(instance, 'Text', key)?.text;
const press = async (t, instance, key) => {
  const result = instance.press(node(instance, 'Button', key).onPress, {}, { busyKey: key });
  await t.clock.advance(50);
  return result;
};
const field = (name, item) => ({ name, item, kind: 'money' });

const COUNTER = `
calends.surface('main', {
  async load({ params }) { return await calends.records.get('c', params.id); },
  init: () => ({ n: 0, mode: 'ok' }),
  render({ data, state }) {
    const bad = state.mode === 'bad' ? [{ type: 'Iframe' }] : state.mode === 'big' ? Array.from({ length: 900 }, (_, i) => ui.Text({ key: 'b' + i, text: 'x'.repeat(400) })) : [];
    return ui.Stack({}, [
      ui.Text({ key: 'n', text: 'n=' + state.n }),
      ui.Text({ key: 'd', text: 'd=' + data.label }),
      ui.Button({ key: 'inc', label: '+', onPress: (_, api) => api.setState({ n: state.n + 1, mode: 'ok' }) }),
      ui.Button({ key: 'bad', label: 'bad', onPress: (_, api) => api.setState({ mode: 'bad' }) }),
      ui.Button({ key: 'big', label: 'big', onPress: (_, api) => api.setState({ mode: 'big' }) }),
      ui.Button({ key: 'loop', label: 'loop', onPress: () => { for (;;) {} } }),
      ui.Button({ key: 'flood', label: 'flood', onPress: () => { for (let i = 0; i < 500; i++) self.postMessage({ type: 'ack', iid: 'x', eid: 'e' }); } }),
      ui.Button({ key: 'hold', label: 'hold', onPress: (_, api) => api.propose('a', {}) }),
      ...bad,
    ]);
  },
});
`;
const counterHandlers = { 'records.get': ({ id }) => ({ label: id }), propose: () => new Promise(() => {}) };

async function counter(t, id = 'demo-counter', surfaces = 1) {
  await t.prepare();
  const host = t.pluginHost(id, COUNTER, counterHandlers);
  const list = Array.from({ length: surfaces }, (_, i) => t.open(host, 'main', { params: { id: `p${i}` } }));
  await t.clock.advance(100);
  return list;
}

test('连续渲染、校验拒绝与超限树之后，眼前按钮的句柄仍指向原处理函数', async () => {
  const t = setup();
  const [a] = await counter(t);
  for (let i = 0; i < 3; i++) assert.equal(await press(t, a, 'inc'), 'ok');
  assert.equal(text(a, 'n'), 'n=3');
  for (const key of ['bad', 'big']) {
    const before = a.getSnapshot().tree;
    assert.equal(await press(t, a, key), 'ok');
    assert.equal(a.getSnapshot().tree, before, `${key} 不应换掉画面`);
    assert.equal(await press(t, a, 'inc'), 'ok');
  }
  assert.equal(text(a, 'n'), 'n=5');
  assert.ok(t.logs.some((m) => m.includes('tree rejected')));
});

test('load 乱序返回时只显示最新一代', async () => {
  const t = setup();
  await t.prepare();
  const pending = [];
  const a = t.open(t.pluginHost('demo-load', COUNTER, { 'records.get': () => new Promise((r) => pending.push(r)) }), 'main');
  await t.clock.advance(100);
  a.invalidate('ledger');
  await t.clock.advance(100);
  assert.equal(pending.length, 2);
  pending[1]({ label: 'new' });
  await t.clock.advance(100);
  pending[0]({ label: 'old' });
  await t.clock.advance(100);
  assert.equal(text(a, 'd'), 'd=new');
});

test('同一插件的三个实例互不串用', async () => {
  const t = setup();
  const [a, b, c] = await counter(t, 'demo-three', 3);
  await press(t, b, 'inc');
  assert.deepEqual(
    [a, b, c].map((x) => text(x, 'n')),
    ['n=0', 'n=1', 'n=0'],
  );
  assert.deepEqual(
    [a, b, c].map((x) => text(x, 'd')),
    ['d=p0', 'd=p1', 'd=p2'],
  );
  assert.equal(t.frames.get('demo-three').spawned.filter((w) => !w.terminated).length, 1);
});

test('死循环：2 秒内没有 ack 就终止，未完成调用全部结算，其他插件不受影响', async () => {
  const t = setup();
  const [a] = await counter(t, 'demo-loop');
  const [b] = await counter(t, 'demo-other');
  const held = a.press(node(a, 'Button', 'hold').onPress, {});
  await t.clock.advance(50);
  const session = a.session;
  assert.deepEqual(session.pendingCounts(), { calls: 1, events: 1 });
  const looped = a.press(node(a, 'Button', 'loop').onPress, {});
  await t.clock.advance(2500);
  assert.equal(await looped, 'aborted');
  assert.equal(await held, 'aborted');
  assert.deepEqual(session.pendingCounts(), { calls: 0, events: 0 });
  assert.equal(a.getSnapshot().error, 'hung');
  assert.equal(await press(t, b, 'inc'), 'ok');
});

test('消息洪泛在引导页就被掐断', async () => {
  const t = setup();
  const [a] = await counter(t, 'demo-flood');
  a.press(node(a, 'Button', 'flood').onPress, {});
  await t.clock.advance(100);
  assert.equal(a.getSnapshot().error, 'flood');
  assert.ok(t.frames.get('demo-flood').spawned.every((w) => w.terminated));
});

test('停用插件：派发中的事件与敏感调用按中止结算', async () => {
  const t = setup();
  const [a] = await counter(t, 'demo-stop');
  const held = a.press(node(a, 'Button', 'hold').onPress, {}, { busyKey: 'hold' });
  await t.clock.advance(50);
  const session = a.session;
  t.pool.stop('demo-stop');
  await t.clock.advance(50);
  assert.equal(await held, 'aborted');
  assert.deepEqual(session.pendingCounts(), { calls: 0, events: 0 });
  assert.equal(a.getSnapshot().busy.size, 0);
  assert.equal(a.getSnapshot().error, 'stopped');
});

const PERMITS = `
let kept;
calends.surface('main', {
  init: () => ({ log: [] }),
  render({ state, form }) {
    form('f', { note: '' });
    const note = (api, s) => api.setState({ log: [...state.log, s] });
    const tried = (p) => p.then(() => 'ok', (e) => e.code);
    return ui.Stack({}, [
      ui.Text({ key: 'log', text: state.log.join(',') }),
      ui.Form({ id: 'f', onChange: async (_, api) => note(api, await tried(api.propose('a', {}))) }, [ui.TextField({ name: 'note' })]),
      ui.Button({ key: 'twice', label: '2', onPress: async (_, api) => { kept = api; const r = await Promise.all([tried(api.navigate('a')), tried(api.navigate('b'))]); note(api, r.join('|')); } }),
      ui.Button({ key: 'late', label: 'l', onPress: async (_, api) => note(api, await tried(kept.navigate('c'))) }),
    ]);
  },
});
`;

test('敏感操作：一次点击一张许可，受理即消费，done 后撤销，输入防抖事件没有许可', async () => {
  const t = setup();
  await t.prepare();
  const seen = [];
  const a = t.open(t.pluginHost('demo-permit', PERMITS, { navigate: (x) => seen.push(x), propose: () => ({}) }), 'main');
  await t.clock.advance(100);
  await press(t, a, 'twice');
  assert.equal(text(a, 'log'), 'ok|no_permit');
  await press(t, a, 'late');
  assert.equal(text(a, 'log'), 'ok|no_permit,no_permit');
  a.change('f', { name: 'note', kind: 'text' }, 'x');
  await t.clock.advance(300);
  assert.equal(text(a, 'log'), 'ok|no_permit,no_permit,no_permit');
  assert.equal(seen.length, 1);
});

const FORM = `
calends.surface('main', {
  init: () => ({ log: [], hide: false }),
  render({ state, form }) {
    const f = form('f', { total: 0, note: '' });
    return ui.Stack({}, [
      ui.Text({ key: 'log', text: state.log.join(';') || '-' }),
      ui.Form({
        id: 'f',
        onSubmit: (e, api) => api.setState({ log: [...state.log, 'submit ' + JSON.stringify(e.values)] }),
        onChange: (e, api) => {
          api.setState({ log: [...state.log, e.name + ' ' + JSON.stringify(e.values)] });
          if (e.values.note === 'fill') api.form('f').set({ total: 7 });
          if (e.values.note === 'hide') api.setState({ hide: true });
        },
      }, [
        state.hide ? null : ui.MoneyField({ name: 'total', currency: 'CNY' }),
        ui.TextField({ name: 'note' }),
        ui.MoneyField({ name: 'amounts', item: 'a', currency: 'CNY' }),
      ]),
    ]);
  },
});
`;
const NOTE = { name: 'note', kind: 'text' };

async function formSurface(t) {
  await t.prepare();
  const a = t.open(t.pluginHost('demo-form', FORM), 'main');
  await t.clock.advance(100);
  return a;
}
const log = (a) => text(a, 'log').split(';');

test('表单：打字 120 ms 防抖，离散控件立即通知，组字期间不通知也不被覆盖', async () => {
  const t = setup();
  const a = await formSurface(t);
  a.change('f', NOTE, 'a');
  await t.clock.advance(100);
  a.change('f', NOTE, 'ab');
  await t.clock.advance(100);
  assert.equal(text(a, 'log'), '-');
  await t.clock.advance(50);
  assert.equal(log(a).length, 1);
  a.change('f', field('total'), '5', { immediate: true });
  await t.clock.advance(20);
  assert.equal(log(a).length, 2);
  a.compose('f', NOTE, true);
  a.change('f', NOTE, 'ni');
  await t.clock.advance(500);
  assert.equal(log(a).length, 2);
  assert.equal(await a.submit('f'), 'ignored');
  a.change('f', NOTE, '你');
  a.compose('f', NOTE, false);
  await t.clock.advance(150);
  assert.equal(log(a).length, 3);
  assert.equal(a.draft('f', NOTE), '你');
});

test('表单：过期的 set 丢弃、当期的 set 生效，空值与 0 区分，读不成数的草稿挡住提交', async () => {
  const t = setup();
  const a = await formSurface(t);
  a.change('f', NOTE, 'fill', { immediate: true });
  // 回应在路上时用户又打了字：这次的 set 依据的版本已过期
  a.change('f', NOTE, 'fill more');
  await t.clock.advance(20);
  assert.equal(a.draft('f', field('total')), '0');
  a.change('f', NOTE, 'fill', { immediate: true });
  await t.clock.advance(50);
  assert.equal(a.draft('f', field('total')), '7');

  a.change('f', NOTE, '', { immediate: true });
  await t.clock.advance(50);
  a.change('f', field('total'), '.', { immediate: true });
  await t.clock.advance(50);
  assert.equal(await a.submit('f'), 'invalid');
  assert.equal(a.fieldError('f', 'total'), 'invalid');

  a.change('f', field('total'), '0', { immediate: true });
  await t.clock.advance(100);
  assert.equal(await a.submit('f'), 'sent');
  await t.clock.advance(50);
  assert.ok(log(a).at(-1) === 'submit {"total":0,"amounts":{}}', log(a).at(-1));
});

test('表单：提交快照只含画出来的字段', async () => {
  const t = setup();
  const a = await formSurface(t);
  a.change('f', field('total'), '9', { immediate: true });
  await t.clock.advance(50);
  a.change('f', NOTE, 'hide', { immediate: true });
  await t.clock.advance(100);
  assert.equal(await a.submit('f'), 'sent');
  await t.clock.advance(50);
  assert.equal(log(a).at(-1), 'submit {"note":"hide","amounts":{}}');
});

async function collect(t, level = 'sandbox', result = () => ({ status: 'confirmed', results: [], synced: true })) {
  await t.prepare(level);
  const proposals = [];
  const closed = [];
  const handlers = {
    'records.get': () => ({ data: { defaultFee: 100, currency: 'CNY', subscriptionIds: ['s1', 's2', 's3'] } }),
    proposeBatch: ({ steps }) => {
      proposals.push(steps);
      return result();
    },
  };
  const a = t.open(t.pluginHost(`demo-collect-${level}`, COLLECT, handlers, level), 'collect', { options: { onClose: (v) => closed.push(v) } });
  await t.clock.advance(100);
  return { a, proposals, closed };
}
const auto = (a) => [...a.getSnapshot().tree.children[0].children[2].items].map((i) => i.trailing.placeholder);

for (const level of ['sandbox', 'host']) {
  test(`方案第 4 节的收款示例在${level === 'host' ? '第三级宿主页' : '沙箱帧'}里原样运行；同一份脚本也能出卡片`, async () => {
    const t = setup();
    const { a, proposals, closed } = await collect(t, level);
    assert.deepEqual(auto(a), [33.34, 33.33, 33.33]);
    assert.equal(await a.submit('collect'), 'sent');
    await t.clock.advance(100);
    assert.deepEqual(
      proposals[0].map((s) => [s.args.subscriptionId, s.args.amount, s.args.date]),
      [
        ['s1', 33.34, '2026-01-15'],
        ['s2', 33.33, '2026-01-15'],
        ['s3', 33.33, '2026-01-15'],
      ],
    );
    assert.deepEqual(plain(closed), [{ status: 'confirmed', results: [], synced: true }]);

    const frame = t.frames.get(`demo-collect-${level}`);
    frame.port.send({ type: 'run', callId: 'c1', nonce: frame.nonce, source: COLLECT, cardId: 'collect', input: {} });
    await t.clock.advance(100);
    const card = frame.out.find((m) => m.type === 'result' && m.callId === 'c1');
    assert.equal(card.ok, true);
    assert.equal(card.out.title, 'collect');
  });
}

// 回车走的是点底部主按钮（keyboard.ts 的 submitSheet），两条路都落到同一个 submit
test('改完总额立刻回车或点击：自动金额变了就取消本次，再点一次按眼前的数提交', async () => {
  const t = setup();
  const { a, proposals } = await collect(t);
  a.change('collect', field('total'), '60');
  const first = a.submit('collect');
  assert.ok(a.getSnapshot().busy.has('submit:collect'));
  await t.clock.advance(100);
  assert.equal(await first, 'cancelled');
  assert.equal(a.getSnapshot().notice.code, 'submit_changed');
  assert.equal(proposals.length, 0);
  assert.deepEqual(auto(a), [20, 20, 20]);
  assert.equal(await a.submit('collect'), 'sent');
  await t.clock.advance(100);
  assert.deepEqual(
    proposals[0].map((s) => s.args.amount),
    [20, 20, 20],
  );
});

test('改了不影响自动金额的值后立刻提交：等到含当前版本的树上屏才派发，一次提交', async () => {
  const t = setup();
  const { a, proposals } = await collect(t);
  a.change('collect', { name: 'date', kind: 'date' }, '2026-02-01');
  const sent = a.submit('collect');
  assert.equal(await a.submit('collect'), 'ignored');
  await t.clock.advance(100);
  assert.equal(await sent, 'sent');
  await t.clock.advance(100);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0][0].args.date, '2026-02-01');
});

test('等不到含当前值的树时不提交，提示重试', async () => {
  const t = setup();
  const a = await formSurface(t);
  a.change('f', NOTE, 'x');
  // 渲染器没有回报上屏
  a.committed = () => {};
  const sent = a.submit('f');
  await t.clock.advance(2100);
  assert.equal(await sent, 'cancelled');
  assert.equal(a.getSnapshot().notice.code, 'submit_timeout');
});

test('确认停留超过 15 秒不超时，期间忙碌不解除、心跳照常；确认后 close 生效', async () => {
  const t = setup();
  let finish;
  const { a, closed } = await collect(t, 'sandbox', () => new Promise((r) => (finish = r)));
  await a.submit('collect');
  await t.clock.advance(90_000);
  assert.equal(a.getSnapshot().status, 'ready');
  assert.ok(a.getSnapshot().busy.has('submit:collect'));
  finish({ status: 'confirmed', results: [], synced: false });
  await t.clock.advance(100);
  assert.equal(closed[0].synced, false);
  assert.equal(a.closed, true);
});

test('提案结果未知：锁住表单，不能重提', async () => {
  const t = setup();
  const { a, proposals, closed } = await collect(t, 'sandbox', () => ({ status: 'unknown', proposalId: 'p1' }));
  await a.submit('collect');
  await t.clock.advance(100);
  assert.equal(a.getSnapshot().locked, true);
  assert.equal(await a.submit('collect'), 'ignored');
  assert.equal(proposals.length, 1);
  assert.equal(closed.length, 0);
});

test('会话最多 4 个：全部不可回收时明确报资源不足，不可见且可回收的让出位置', async () => {
  const t = setup();
  await t.prepare('sandbox', 6);
  const form = (id, options) => t.open(t.pluginHost(id, FORM), 'main', { options });
  const list = [1, 2, 3, 4].map((i) => form(`demo-cap${i}`));
  await t.clock.advance(100);
  for (const a of list) a.change('f', NOTE, 'unsaved', { immediate: true });
  await t.clock.advance(100);
  const fifth = form('demo-cap5');
  assert.equal(fifth.getSnapshot().error, 'no-capacity');
  list[0].close();
  const spare = form('demo-cap6');
  await t.clock.advance(100);
  spare.setVisible(false);
  fifth.retry();
  await t.clock.advance(100);
  assert.equal(fifth.getSnapshot().status, 'ready');
  assert.equal(spare.session, undefined);
});

test('出过树再卡死也算连续崩溃：三次后停用；稳定运行一分钟后重新计', async () => {
  const run = async (gap) => {
    const t = setup();
    await t.prepare('sandbox', 4);
    const host = t.pluginHost('demo-crash', COUNTER, counterHandlers);
    const a = t.open(host, 'main');
    for (let i = 0; i < 3; i++) {
      await t.clock.advance(100 + gap);
      assert.equal(a.getSnapshot().status, 'ready');
      a.press(node(a, 'Button', 'loop').onPress, {});
      await t.clock.advance(2500);
      assert.equal(a.getSnapshot().error, 'hung');
      t.frames.delete('demo-crash');
      a.retry();
    }
    await t.clock.advance(100);
    return a.getSnapshot();
  };
  assert.equal((await run(0)).error, 'suspended');
  assert.equal((await run(61_000)).status, 'ready');
});

const NAG = `
calends.surface('main', {
  init: () => ({ log: '-' }),
  render({ state }) {
    const go = async (_, api) => {
      const first = await api.propose('a', {});
      const second = await api.propose('a', {}).then((r) => r.status, (e) => e.code);
      api.setState({ log: first.status + ' ' + second });
      if (first.status === 'cancelled') api.close('bye');
    };
    return ui.Stack({}, [ui.Text({ key: 'log', text: state.log }), ui.Button({ key: 'go', label: 'go', onPress: go })]);
  },
});
`;

test('用户取消后不能接着弹下一张确认，但可以关闭自己；确认后可以继续', async () => {
  for (const [status, calls] of [
    ['cancelled', 1],
    ['confirmed', 2],
  ]) {
    const t = setup();
    await t.prepare();
    let asked = 0;
    const closed = [];
    const propose = () => (asked++, { status });
    const a = t.open(t.pluginHost('demo-nag', NAG, { propose }), 'main', { options: { onClose: (v) => closed.push(v) } });
    await t.clock.advance(100);
    await press(t, a, 'go');
    await t.clock.advance(100);
    assert.equal(asked, calls);
    assert.deepEqual(closed, status === 'cancelled' ? ['bye'] : []);
  }
});

test('用户确认期间 Worker 没了：账本已写则锁住表单，取消则不锁', async () => {
  for (const status of ['confirmed', 'unknown', 'cancelled']) {
    const t = setup();
    let finish;
    const { a, proposals } = await collect(t, 'sandbox', () => new Promise((r) => (finish = r)));
    await a.submit('collect');
    await t.clock.advance(50);
    a.session.terminate('hung');
    finish({ status, results: [], synced: true });
    await t.clock.advance(50);
    assert.equal(a.getSnapshot().locked, status !== 'cancelled', status);
    await t.prepare();
    t.frames.clear();
    a.retry();
    await t.clock.advance(100);
    assert.equal(a.getSnapshot().status, 'ready');
    if (status !== 'cancelled') assert.equal(await a.submit('collect'), 'ignored');
    assert.equal(proposals.length, 1);
  }
});

test('失效时带上新的 ctx：跨天、换语言后插件看到的是新值，重建也不退回旧值', async () => {
  const t = setup();
  await t.prepare('sandbox', 2);
  const source = "calends.surface('main', { render: ({ ctx }) => ui.Text({ key: 'c', text: ctx.today + ' ' + ctx.locale + ' ' + ctx.params.id }) });";
  const a = t.open(t.pluginHost('demo-ctx', source), 'main');
  await t.clock.advance(100);
  a.invalidate('day', { today: '2026-01-16', locale: 'en', compact: false, readonly: false, slot: 'page' });
  await t.clock.advance(100);
  assert.equal(text(a, 'c'), '2026-01-16 en demo');
  a.session.terminate('hung');
  t.frames.clear();
  a.retry();
  await t.clock.advance(100);
  assert.equal(text(a, 'c'), '2026-01-16 en demo');
});

const ERRORS = `
calends.surface('main', {
  init: () => ({ errors: {} }),
  render: ({ state }) => ui.Form({ id: 'f', errors: state.errors, onSubmit: (e, api) => api.setState({ errors: e.values.note ? {} : { note: 'need note', total: 'need total' } }) }, [
    ui.TextField({ name: 'note' }),
    ui.MoneyField({ name: 'total', currency: 'CNY' }),
  ]),
});
`;

test('字段错误：改过的字段立即消失，没改的保留，再次提交仍不合格则重新出现', async () => {
  const t = setup();
  await t.prepare();
  const a = t.open(t.pluginHost('demo-errors', ERRORS), 'main');
  await t.clock.advance(100);
  const shown = () => [a.fieldError('f', 'note'), a.fieldError('f', 'total')];
  const submit = async () => {
    const sent = a.submit('f');
    await t.clock.advance(200);
    assert.equal(await sent, 'sent');
    await t.clock.advance(200);
  };
  await submit();
  assert.deepEqual(shown(), ['need note', 'need total']);
  a.change('f', field('total'), '5', { immediate: true });
  await t.clock.advance(200);
  assert.deepEqual(shown(), ['need note', undefined]);
  await submit();
  assert.deepEqual(shown(), ['need note', 'need total']);
});

const MONTH = `
calends.surface('main', {
  init: () => ({ month: '2026-12', day: '-' }),
  render: ({ state }) => ui.Stack({}, [
    ui.Text({ key: 'log', text: state.month + ' ' + state.day }),
    ui.MonthGrid({ key: 'grid', month: state.month, onSelect: ({ date }, api) => api.setState({ day: date }), onMonthChange: ({ month }, api) => api.setState({ month }), junk: () => {} }),
  ]),
});
`;

test('节点表里的每种事件都能送到插件，不只点按与表单', async () => {
  const t = setup();
  await t.prepare();
  const a = t.open(t.pluginHost('demo-month', MONTH), 'main');
  await t.clock.advance(100);
  const grid = () => a.getSnapshot().tree.children.find((n) => n.type === 'MonthGrid');
  a.press(grid().onSelect, { date: '2026-12-05' });
  await t.clock.advance(200);
  a.press(grid().onMonthChange, { month: '2027-01' });
  await t.clock.advance(200);
  assert.equal(text(a, 'log'), '2027-01 2026-12-05');
  assert.equal('junk' in grid(), false);
});

const BUSY = `
calends.surface('main', {
  init: () => ({ got: '-' }),
  render: ({ state }) => ui.Stack({}, [
    ui.Text({ key: 'log', text: state.got }),
    ui.Button({ key: 'read', label: 'r', onPress: async (_, api) => {
      const out = await Promise.all(Array.from({ length: 25 }, () => calends.getData().then(() => 'ok', (e) => e.code)));
      api.setState({ got: out.filter((x) => x === 'ok').length + '/' + [...new Set(out)].sort().join('|') });
      await api.navigate('done');
    } }),
  ]),
});
`;

test('调用上限按界面计：读满额度仍有上限，但不挡同一次点击里带许可的操作，也不连累别的界面', async () => {
  const t = setup();
  await t.prepare();
  const seen = [];
  const host = t.pluginHost('demo-busy', BUSY, { getData: () => ({}), navigate: (x) => seen.push(x) });
  const a = t.open(host, 'main');
  const b = t.open(host, 'main');
  await t.clock.advance(100);
  a.press(a.getSnapshot().tree.children.find((n) => n.key === 'read').onPress, {});
  b.press(b.getSnapshot().tree.children.find((n) => n.key === 'read').onPress, {});
  await t.clock.advance(300);
  for (const x of [a, b]) assert.match(text(x, 'log'), /^1\d\/ok\|(rate_limited\|)?too_many_calls$|^20\/ok\|rate_limited$/);
  assert.equal(seen.length, 2);
});

test('load / render / 事件处理抛错：控制台带插件与界面 id 和 main.js 行号，抛出对象时不打内容', async () => {
  const t = setup();
  const source = [
    "calends.surface('boom-load', { load: () => { throw new TypeError('fictional load failure'); }, render: () => null });",
    "calends.surface('boom-render', { render: () => { throw { name: 'Fictional Person', amount: 42 }; } });",
    "calends.surface('boom-press', { render: () => ui.Button({ key: 'b', label: 'b', onPress: async () => { throw new Error('fictional press failure'); } }) });",
  ].join('\n');
  await t.prepare();
  const host = t.pluginHost('demo-errors', source);
  const load = t.open(host, 'boom-load');
  const render = t.open(host, 'boom-render');
  const pressed = t.open(host, 'boom-press');
  await t.clock.advance(100);
  await press(t, pressed, 'b');
  const printed = t.frames.get('demo-errors').spawned.flatMap((w) => w.printed);
  const line = (surface) => printed.find((m) => m.includes(`[calends plugin demo-errors] surface ${surface} `));
  assert.match(line('boom-load'), /load-failed: TypeError: fictional load failure\n {2}at main\.js:1:\d+/);
  assert.match(line('boom-press'), /handler-failed: Error: fictional press failure\n {2}at main\.js:3:\d+/);
  assert.match(line('boom-render'), /render-failed: non-Error thrown \(object\)$/);
  assert.doesNotMatch(printed.join(), /Fictional Person|42/);
  // 错误文字不经桥接：宿主这一侧只有错误码
  assert.doesNotMatch(t.logs.join(), /fictional/);
  assert.equal(load.getSnapshot().error, 'load-failed');
  assert.equal(render.getSnapshot().error, 'render-failed');
});

const RENEW = `
calends.surface('main', {
  init: () => ({ log: [] }),
  render({ state }) {
    const tried = (p) => p.then(() => 'ok', (e) => e.code);
    const then = (first) => async (_, api) => { await first(api); const r = await tried(api.navigate('x')); api.setState({ log: [...state.log, r] }); };
    return ui.Stack({}, [
      ui.Text({ key: 'log', text: state.log.join(',') }),
      ui.Button({ key: 'core', label: 'c', onPress: then((api) => api.openCore('subscription', {})) }),
      ui.Button({ key: 'attach', label: 'a', onPress: then((api) => api.attachReceiptFiles([])) }),
      ui.Button({ key: 'propose', label: 'p', onPress: then((api) => api.propose('a', {})) }),
      ui.Button({ key: 'open', label: 'o', onPress: then((api) => api.open('s', {})) }),
    ]);
  },
});
`;

test('安全审查回归：只有真的做完了事才续发许可，关掉核心弹层、没挂凭证、取消或结果不明都不续', async () => {
  const cases = [
    ['core', { status: 'closed', value: null }, 'no_permit'],
    ['attach', { attached: 0 }, 'no_permit'],
    ['attach', { attached: 1 }, 'ok'],
    ['propose', { status: 'cancelled' }, 'no_permit'],
    ['propose', { status: 'unknown', proposalId: 'p' }, 'no_permit'],
    ['propose', { status: 'confirmed', results: [] }, 'ok'],
    ['open', { status: 'cancelled' }, 'no_permit'],
    ['open', { status: 'closed', value: null }, 'ok'],
  ];
  for (const [i, [key, result, expected]] of cases.entries()) {
    const t = setup();
    await t.prepare();
    const answer = () => result;
    const handlers = { navigate: () => null, openCore: answer, attachReceiptFiles: answer, propose: answer, open: answer };
    const a = t.open(t.pluginHost(`demo-renew-${i}`, RENEW, handlers), 'main');
    await t.clock.advance(100);
    await press(t, a, key);
    assert.equal(text(a, 'log'), expected, `${key} ${JSON.stringify(result)}`);
  }
});
