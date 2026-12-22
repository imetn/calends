// 插件会话模式的两段宿主脚本（都是纯文本，原样拼进引导页与 Worker）：
// SESSION_PRELUDE 在 Worker 里先于插件代码运行，提供 calends.surface、全局 ui 构造器、渲染循环、句柄表与调用通道；
// SESSION_CORE 由两个引导页共用，负责起停 Worker，并在消息离开引导页前先挡一道大小、类型与频率。
import { NODE_TYPES, UI_LIMITS } from '../../shared/plugin-ui.ts';

/** 第一步：不是不透明来源就立即抛错，插件代码一行都不跑（两种 Worker 共用） */
export const ORIGIN_ASSERT = "'use strict';if(self.origin!=='null')throw new Error('worker origin not opaque');";

/** 第二步：删掉联网入口与嵌套 Worker 构造器 */
export const STRIP_GLOBALS =
  "for(const k of ['fetch','XMLHttpRequest','WebSocket','WebTransport','EventSource','importScripts','indexedDB','caches','BroadcastChannel','Worker','SharedWorker','ServiceWorker']){try{delete self[k]}catch(e){}try{Object.defineProperty(self,k,{value:undefined,writable:false,configurable:false})}catch(e){}}";

const SESSION_RUNTIME = String.raw`
(() => {
  // 插件代码运行前先取走引用：之后插件怎么改全局都不影响运行时
  const post = self.postMessage.bind(self);
  const listen = self.addEventListener.bind(self);
  const later = self.setTimeout.bind(self);
  const output = self.console;
  const log = output && output.error ? output.error.bind(output) : () => {};
  // 插件代码接在本段之后：堆栈里的行号减去这个数才是 main.js 的行号
  const PRELUDE_LINES = __PRELUDE_LINES__;
  const MAX_BYTES = ${UI_LIMITS.bytes};
  const TREES_PER_SECOND = ${UI_LIMITS.treesPerSecond};
  // 哪个节点认哪些事件由 shared/plugin-ui.ts 的节点表决定，这里不另列一份
  const isEvent = (k) => k.length <= 32 && /^on[A-Z][A-Za-z]*$/.test(k);
  const surfaces = Object.create(null);
  const instances = new Map();
  const calls = new Map();
  let strings = Object.create(null);
  let sid = '';
  let seq = 0;
  let stamp = 0;
  // 全局只读调用在 call 消息里要带的实例：经典脚本没有异步上下文，只能尽力而为；敏感调用走事件 api，不用它
  let current = '';

  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const failure = (code) => Object.assign(new Error(code), { code });
  const t = (key, vars) =>
    String(Object.hasOwn(strings, key) ? strings[key] : key).replace(/\{(\w+)\}/g, (m, k) => (vars && Object.hasOwn(vars, k) ? String(vars[k]) : m));

  const flat = (list, out) => {
    for (const x of list) {
      if (Array.isArray(x)) flat(x, out);
      else if (x !== null && x !== undefined && x !== false) out.push(x);
    }
    return out;
  };
  const ui = Object.create(null);
  for (const type of ${JSON.stringify(NODE_TYPES)}) {
    ui[type] = (props, children) => {
      const node = Object.assign({}, props, { type });
      if (children !== undefined) node.children = flat([children], []);
      return node;
    };
  }

  const call = (iid, eid, method, args) =>
    new Promise((resolve, reject) => {
      let plain;
      try { plain = copy(args === undefined ? null : args); } catch { reject(failure('invalid_args')); return; }
      const cid = 'c' + ++seq;
      calls.set(cid, { resolve, reject, iid });
      post(Object.assign({ type: 'call', sid, iid, cid, method, args: plain }, eid ? { eid } : {}));
    });
  const read = (method, args) => call(current || instances.keys().next().value || '', '', method, args);

  Object.defineProperty(self, 'calends', {
    value: Object.freeze({
      card() {},
      surface(id, def) {
        if (typeof id === 'string' && def && typeof def.render === 'function') surfaces[id] = def;
      },
      records: Object.freeze({
        get: (collection, id) => read('records.get', { collection, id }),
        query: (collection, filter) => read('records.query', { collection, filter: filter || {} }),
      }),
      kv: Object.freeze({ get: (key) => read('kv.get', { key }) }),
      getData: (range) => read('getData', range || {}),
    }),
    writable: false,
    configurable: false,
  });
  self.ui = Object.freeze(ui);

  // 只写进浏览器控制台，不经桥接：抛出的是对象时只记类型，免得把账本数据整个打出来
  const describe = (e) => {
    try {
      if (typeof e === 'string') return e.slice(0, 500);
      if (!e || typeof e.message !== 'string') return 'non-Error thrown (' + typeof e + ')';
      const frames = String(e.stack || '').split('\n').map((line) => {
        const at = /(?:data:|blob:|evalmachine)[^\n]*?:(\d+):(\d+)\)?$/.exec(line);
        return at && at[1] > PRELUDE_LINES ? '  at main.js:' + (at[1] - PRELUDE_LINES) + ':' + at[2] : '';
      });
      return [String(e.name || 'Error') + ': ' + e.message.slice(0, 500), ...frames.filter(Boolean).slice(0, 8)].join('\n');
    } catch { return 'unreadable error'; }
  };
  const report = (inst, code, error) => {
    if (error !== undefined) log('[calends plugin ' + inst.plugin + '] surface ' + inst.surface + ' ' + code + ': ' + describe(error));
    post({ type: 'error', sid, iid: inst.iid, code });
  };
  const info = (inst) => Object.assign({}, inst.ctx, { params: inst.params });
  const newForm = (initial) => {
    const base = copy(isObject(initial) ? initial : {});
    return { key: undefined, initial: base, values: copy(base), latest: base, formRev: 0, saved: 0, set: null };
  };
  const declare = (inst) => (id, initial) => {
    let form = inst.forms.get(id);
    if (!form) inst.forms.set(id, (form = newForm(initial)));
    if (initial !== undefined) form.latest = initial;
    return { values: copy(form.values), formRev: form.formRev };
  };

  // 函数换成句柄；Form 节点盖上宿主创建表单所需的初值与待应用的 set
  const serialize = (value, out, depth) => {
    if (depth > 64) throw new Error('tree too deep');
    if (Array.isArray(value)) return value.filter((x) => x !== null && x !== undefined && x !== false).map((x) => serialize(x, out, depth + 1));
    if (!isObject(value)) return value;
    const node = {};
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (typeof v === 'function') {
        if (!isEvent(k)) continue;
        const handle = 'h' + (out.table.size + 1);
        out.table.set(handle, v);
        node[k] = handle;
      } else node[k] = serialize(v, out, depth + 1);
    }
    if (node.type === 'Form' && typeof node.id === 'string') {
      let form = out.inst.forms.get(node.id);
      if (!form) out.inst.forms.set(node.id, (form = newForm()));
      const key = node.key === undefined ? '' : String(node.key);
      // 换了 Form 的 key：按最新声明的初值重置，并让 render 用新值再跑一遍
      if (form.key !== undefined && form.key !== key) {
        out.inst.forms.set(node.id, (form = newForm(form.latest)));
        out.reset = true;
      }
      form.key = key;
      node.initial = form.initial;
      delete node.set;
      delete node.saved;
      if (form.set && form.set.formRev === form.formRev) node.set = { seq: form.set.seq, values: form.set.values };
      if (form.saved) node.saved = form.saved;
      out.forms[node.id] = form.formRev;
    }
    return node;
  };

  const render = (inst) => {
    let out;
    let tree;
    for (let pass = 0; pass < 2; pass++) {
      const result = inst.def.render({ data: inst.data, state: inst.state, form: declare(inst), ctx: info(inst), t });
      if (result && typeof result.then === 'function') throw new Error('render must be synchronous');
      out = { inst, table: new Map(), forms: {}, reset: false };
      tree = serialize(result === undefined ? null : result, out, 0);
      if (!out.reset) break;
    }
    const raw = JSON.stringify(tree);
    if (raw.length > MAX_BYTES) return report(inst, 'tree-too-large');
    const rev = ++inst.rev;
    inst.flight = { rev, table: out.table };
    inst.sent.push(Date.now());
    post({ type: 'tree', sid, iid: inst.iid, rev, forms: out.forms, raw });
  };

  // 至多一棵树在途：收到 committed 或 discarded 之前只记脏，之后按最新状态渲染一次
  const pump = (inst) => {
    if (!inst.dirty || inst.flight || inst.waiting || inst.closed || !inst.ready) return;
    inst.waiting = true;
    const now = Date.now();
    while (inst.sent.length && now - inst.sent[0] >= 1000) inst.sent.shift();
    const flush = () => {
      inst.waiting = false;
      if (inst.closed || inst.flight) return;
      inst.dirty = false;
      current = inst.iid;
      try { render(inst); } catch (e) { report(inst, 'render-failed', e); }
    };
    if (inst.sent.length >= TREES_PER_SECOND) later(flush, inst.sent[0] + 1000 - now);
    else Promise.resolve().then(flush);
  };
  const schedule = (inst) => {
    inst.dirty = true;
    pump(inst);
  };

  const run = (inst, fn) => {
    current = inst.iid;
    try { return Promise.resolve(fn()); } catch (e) { return Promise.reject(e); }
  };

  const load = (inst) => {
    const gen = ++inst.gen;
    const stale = () => inst.closed || gen !== inst.gen;
    run(inst, () => (inst.def.load ? inst.def.load(info(inst)) : undefined))
      .then((data) => {
        if (stale()) return;
        if (!inst.ready) {
          inst.state = inst.def.init ? inst.def.init(Object.assign(info(inst), { data })) : {};
          inst.ready = true;
        }
        inst.data = data;
        schedule(inst);
      })
      .catch((e) => { if (!stale()) report(inst, 'load-failed', e); });
  };

  // 敏感方法只在事件 api 上：闭包带着发起事件的 iid 与 eid，跨多少个 await 都不会认错
  const eventApi = (inst, eid) => {
    const bound = new Map();
    for (const [id, form] of inst.forms) bound.set(id, form.formRev);
    const sensitive = (method, args) => call(inst.iid, eid, method, args);
    return Object.freeze({
      setState(patch) {
        inst.state = Object.assign({}, inst.state, patch);
        schedule(inst);
      },
      form(id) {
        const form = inst.forms.get(id);
        const formRev = bound.get(id) || 0;
        return {
          values: form ? copy(form.values) : {},
          set(values) {
            if (!form) return;
            form.set = { seq: ++stamp, values: copy(values), formRev };
            schedule(inst);
          },
          markSaved() {
            if (!form) return;
            form.saved = ++stamp;
            schedule(inst);
          },
        };
      },
      propose: (action, args) => sensitive('propose', { action, args }),
      proposeBatch: (steps) => sensitive('proposeBatch', { steps }),
      // 插件自己存储的写入只在事件里可用：放进 load 会和「数据变了就重跑 load」绕成环
      records: Object.freeze({
        put: (collection, id, data, expectedVersion) => sensitive('records.put', { collection, id, data, expectedVersion }),
        delete: (collection, id, options) => sensitive('records.delete', Object.assign({ collection, id }, options)),
        batch: (ops) => sensitive('records.batch', { ops }),
      }),
      kv: Object.freeze({
        set: (key, value) => sensitive('kv.set', { key, value }),
        delete: (key) => sensitive('kv.delete', { key }),
      }),
      open: (id, params) => sensitive('open', { id, params }),
      openCore: (target, ids) => sensitive('openCore', { target, ids }),
      close: (value) => sensitive('close', { value }),
      attachReceiptFiles: (targets) => sensitive('attachReceiptFiles', { targets }),
      navigate: (target) => sensitive('navigate', target),
    });
  };

  const onEvent = (m) => {
    const reply = (type, extra) => post(Object.assign({ type, sid, iid: m.iid, eid: m.eid }, extra));
    const inst = instances.get(m.iid);
    if (!inst) {
      reply('ack');
      return reply('done', { status: 'stale' });
    }
    let changed = false;
    for (const id of Object.keys(m.forms || {})) {
      const form = inst.forms.get(id);
      const next = m.forms[id];
      if (!form || (form.key !== undefined && form.key !== next.key) || next.formRev <= form.formRev) continue;
      form.values = next.values;
      form.formRev = next.formRev;
      changed = true;
    }
    if (changed) schedule(inst);
    if (!m.handler) {
      reply('ack');
      return reply('done', { status: 'ok' });
    }
    const source = [inst.committed, inst.flight].find((x) => x && x.rev === m.rev);
    const fn = source && source.table.get(m.handler);
    if (!fn) {
      reply('ack');
      return reply('done', { status: 'stale' });
    }
    const finished = run(inst, () => fn(m.payload, eventApi(inst, m.eid)));
    reply('ack');
    finished.then(
      () => reply('done', { status: 'ok' }),
      (e) => {
        reply('done', { status: 'error' });
        report(inst, 'handler-failed', e);
      },
    );
  };

  // main.js 顶层抛错时还没有任何界面
  listen('error', (e) => log('[calends plugin] main.js failed at line ' + (e.lineno - PRELUDE_LINES) + ': ' + e.message));

  listen('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (typeof m.sid === 'string') sid = m.sid;
    if (m.type === 'strings') {
      strings = Object.assign(Object.create(null), m.strings);
    } else if (m.type === 'ping') {
      post({ type: 'pong', sid, n: m.n });
    } else if (m.type === 'open') {
      if (instances.has(m.iid)) return;
      const def = surfaces[m.surface];
      if (!def) return post({ type: 'error', sid, iid: m.iid, code: 'unknown-surface' });
      const inst = { iid: m.iid, plugin: m.plugin, surface: m.surface, def, params: m.params, ctx: m.ctx, data: undefined, state: undefined, ready: false, closed: false, gen: 0, rev: 0, committed: null, flight: null, dirty: false, waiting: false, sent: [], forms: new Map() };
      instances.set(m.iid, inst);
      load(inst);
    } else if (m.type === 'event') {
      onEvent(m);
    } else if (m.type === 'reply') {
      const pending = calls.get(m.cid);
      if (!pending) return;
      calls.delete(m.cid);
      current = pending.iid;
      if (m.ok) pending.resolve(m.value);
      else pending.reject(failure(m.code));
    } else {
      const inst = instances.get(m.iid);
      if (!inst) return;
      if (m.type === 'close') {
        inst.closed = true;
        instances.delete(m.iid);
      } else if (m.type === 'invalidate') {
        if (isObject(m.ctx)) inst.ctx = m.ctx;
        load(inst);
      } else if ((m.type === 'committed' || m.type === 'discarded') && inst.flight && inst.flight.rev === m.rev) {
        if (m.type === 'committed') inst.committed = inst.flight;
        inst.flight = null;
        if (m.reason === 'coalesced') {
          // 引导页按频率丢掉了这棵：等满一秒再发最新的
          inst.dirty = true;
          while (inst.sent.length < TREES_PER_SECOND) inst.sent.push(Date.now());
        }
        pump(inst);
      }
    }
  });
})();
`;

const PRELUDE = `${ORIGIN_ASSERT}${STRIP_GLOBALS}${SESSION_RUNTIME}`;
/** 会话 Worker 的前置脚本：完整源码是它加插件的 main.js */
export const SESSION_PRELUDE = PRELUDE.replace('__PRELUDE_LINES__', String(PRELUDE.split('\n').length - 1));

/**
 * 引导页里的消息核心。spawn(source) 返回 { worker, url }，起不来时抛错；reply 发给父窗口。
 * 离开引导页的消息逐字段重建（sid 由引导页盖），每会话每秒 200 条、每实例每秒 10 棵树。
 */
export const SESSION_CORE = String.raw`
const createSessionCore = (spawn, reply) => {
  const MAX_RAW = ${UI_LIMITS.bytes};
  const MAX_ARGS = 65536;
  const MAX_PER_SECOND = 200;
  const sessions = new Map();
  const end = (sid) => {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    try { s.worker.terminate(); } catch {}
    try { if (s.url) URL.revokeObjectURL(s.url); } catch {}
  };
  const send = (s, msg) => reply({ type: 'session-msg', sid: s.sid, nonce: s.nonce, msg });
  const fail = (s, code) => {
    end(s.sid);
    send(s, { type: 'error', sid: s.sid, iid: '', code });
  };
  const str = (v, max) => typeof v === 'string' && v.length <= max;
  const within = (stamps, limit) => {
    const now = Date.now();
    while (stamps.length && now - stamps[0] >= 1000) stamps.shift();
    if (stamps.length >= limit) return false;
    stamps.push(now);
    return true;
  };
  const relay = (s, m) => {
    if (sessions.get(s.sid) !== s) return;
    if (!within(s.stamps, MAX_PER_SECOND)) return fail(s, 'flood');
    if (!m || typeof m !== 'object') return;
    const sid = s.sid;
    if (m.type === 'pong') {
      if (Number.isSafeInteger(m.n)) send(s, { type: 'pong', sid, n: m.n });
      return;
    }
    if (!str(m.iid, 64)) return;
    const iid = m.iid;
    if (m.type === 'error') {
      if (str(m.code, 64)) send(s, { type: 'error', sid, iid, code: m.code });
    } else if (m.type === 'ack') {
      if (str(m.eid, 64)) send(s, { type: 'ack', sid, iid, eid: m.eid });
    } else if (m.type === 'done') {
      if (str(m.eid, 64) && str(m.status, 8)) send(s, { type: 'done', sid, iid, eid: m.eid, status: m.status });
    } else if (m.type === 'call') {
      if (!str(m.cid, 64) || !str(m.method, 64)) return;
      let raw = null;
      try { raw = JSON.stringify(m.args === undefined ? null : m.args); } catch {}
      if (typeof raw !== 'string' || raw.length > MAX_ARGS) {
        s.worker.postMessage({ type: 'reply', sid, iid, cid: m.cid, ok: false, code: 'args_too_large' });
        return;
      }
      send(s, Object.assign({ type: 'call', sid, iid, cid: m.cid, method: m.method, args: JSON.parse(raw) }, str(m.eid, 64) ? { eid: m.eid } : {}));
    } else if (m.type === 'tree') {
      if (!Number.isSafeInteger(m.rev) || typeof m.raw !== 'string') return;
      const drop = (reason) => s.worker.postMessage({ type: 'discarded', sid, iid, rev: m.rev, reason });
      if (m.raw.length > MAX_RAW) {
        drop('invalid');
        send(s, { type: 'error', sid, iid, code: 'tree-too-large' });
        return;
      }
      let stamps = s.trees.get(iid);
      if (!stamps) {
        if (s.trees.size >= 64) return fail(s, 'flood');
        s.trees.set(iid, (stamps = []));
      }
      if (!within(stamps, ${UI_LIMITS.treesPerSecond})) return drop('coalesced');
      const src = m.forms && typeof m.forms === 'object' ? m.forms : {};
      const names = Object.keys(src);
      if (names.length > ${UI_LIMITS.forms}) return drop('invalid');
      const forms = {};
      for (const k of names) if (k !== '__proto__' && k.length <= 64 && Number.isSafeInteger(src[k])) forms[k] = src[k];
      send(s, { type: 'tree', sid, iid, rev: m.rev, forms, raw: m.raw });
    }
  };
  return (m) => {
    if (!str(m.sid, 64) || typeof m.nonce !== 'string' || !m.nonce) return;
    if (m.type === 'session-start') {
      if (sessions.has(m.sid) || typeof m.source !== 'string') return;
      // 一个帧只给一个插件：同时只留一个会话 Worker
      for (const sid of [...sessions.keys()]) end(sid);
      const s = { sid: m.sid, nonce: m.nonce, stamps: [], trees: new Map(), worker: null, url: null };
      let started = null;
      try { started = spawn(m.source); } catch {}
      if (!started) return send(s, { type: 'error', sid: s.sid, iid: '', code: 'blocked' });
      s.worker = started.worker;
      s.url = started.url;
      sessions.set(m.sid, s);
      s.worker.onerror = (e) => {
        try { e.preventDefault(); } catch {}
        fail(s, 'crash');
      };
      s.worker.onmessage = (e) => relay(s, e.data);
      s.worker.postMessage({ type: 'strings', sid: s.sid, strings: m.strings && typeof m.strings === 'object' ? m.strings : {} });
      return;
    }
    const s = sessions.get(m.sid);
    if (!s || s.nonce !== m.nonce) return;
    if (m.type === 'session-end') end(m.sid);
    else if (m.type === 'session-post' && m.msg && typeof m.msg === 'object') {
      if (m.msg.type === 'close') s.trees.delete(m.msg.iid);
      s.worker.postMessage(m.msg);
    }
  };
};
`;
