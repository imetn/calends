import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import { isExternalPopScroll, scrollIntoContainer } from '../app/src/components/pop-scroll.ts';

class FakeNode {
  nodeType = 1;
  isConnected = true;
  parent = null;
  children = [];
  selector = '';
  constructor(selector = '') {
    this.selector = selector;
  }
  append(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  contains(target) {
    if (!target) return false;
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.selector === sel) return cur;
      cur = cur.parent;
    }
    return null;
  }
}

function mountPopHarness() {
  const source = readFileSync(new URL('../app/src/components/Pop.tsx', import.meta.url), 'utf8').replace(/^import[\s\S]*?;\n/gm, '');
  const compiled = transformSync('Pop.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false });
  assert.equal(compiled.fatal, false);

  const win = new EventTarget();
  win.innerWidth = 1280;
  let contextValue = null;

  const createInstance = () => {
    const cleanups = [];
    const layoutEffects = [];
    const effects = [];
    const state = [];
    const refs = [];
    let stateIdx = 0;
    let refIdx = 0;
    return { cleanups, layoutEffects, effects, state, refs, nextState: () => stateIdx++, nextRef: () => refIdx++ };
  };

  let current = null;
  const deps = {
    React: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    },
    createContext: (def) => ({ defaultValue: def, Provider: 'ContextProvider' }),
    useContext: () => contextValue,
    useState: (init) => {
      const i = current.nextState();
      if (!(i in current.state)) current.state[i] = typeof init === 'function' ? init() : init;
      return [current.state[i], (v) => (current.state[i] = typeof v === 'function' ? v(current.state[i]) : v)];
    },
    useRef: (init) => {
      const i = current.nextRef();
      if (!(i in current.refs)) current.refs[i] = { current: init };
      return current.refs[i];
    },
    useCallback: (fn) => fn,
    useEffectEvent: (fn) => fn,
    useLayoutEffect: (fn) => current.layoutEffects.push(fn),
    useEffect: (fn) => current.effects.push(fn),
    Dialog: 'Dialog',
    Modal: 'Modal',
    ModalOverlay: 'ModalOverlay',
    Popover: 'Popover',
    isExternalPopScroll,
    attachSheetDrag: () => () => {},
    isDragInputTarget: () => false,
    window: win,
    Node: FakeNode,
  };

  const mod = new Function(...Object.keys(deps), `${compiled.code.replace(/export /g, '')}; return { Pop, usePopNestedOverlay };`)(...Object.values(deps));

  const findEl = (tree, type) => {
    if (!tree || typeof tree !== 'object') return null;
    if (tree.type === type) return tree;
    for (const c of tree.children ?? []) {
      const found = findEl(c, type);
      if (found) return found;
    }
    return null;
  };

  const mountPop = ({ parentContext = null, dialogNode, onClose }) => {
    const inst = createInstance();
    current = inst;
    contextValue = parentContext;
    const tree = mod.Pop({ triggerRef: { current: null }, onClose, label: 'test', children: null });
    const dialogEl = findEl(tree, 'Dialog');
    assert.ok(dialogEl?.props?.ref, 'Dialog should receive dialog ref');
    dialogEl.props.ref.current = dialogNode;
    const providerEl = findEl(tree, 'ContextProvider');
    const providedContext = providerEl?.props?.value ?? null;
    for (const fn of inst.layoutEffects) {
      const c = fn();
      if (typeof c === 'function') inst.cleanups.push(c);
    }
    for (const fn of inst.effects) {
      const c = fn();
      if (typeof c === 'function') inst.cleanups.push(c);
    }
    current = null;
    return {
      context: providedContext,
      unmount: () => {
        for (const c of inst.cleanups.splice(0)) c();
      },
    };
  };

  const mountNestedSheet = ({ parentContext, dialogNode }) => {
    const inst = createInstance();
    current = inst;
    contextValue = parentContext;
    mod.usePopNestedOverlay({ current: dialogNode }, '.sheet');
    for (const fn of inst.layoutEffects) {
      const c = fn();
      if (typeof c === 'function') inst.cleanups.push(c);
    }
    current = null;
    return {
      unmount: () => {
        for (const c of inst.cleanups.splice(0)) c();
      },
    };
  };

  const dispatchScroll = (target) => {
    const ev = new Event('scroll');
    Object.defineProperty(ev, 'target', { value: target });
    win.dispatchEvent(ev);
  };

  return { mountPop, mountNestedSheet, dispatchScroll };
}

test('nested portal Pop and Sheet scrolls keep ancestor Pops open while external scrolls still dismiss them (#54)', () => {
  const h = mountPopHarness();
  let outerClosed = 0;
  let dateClosed = 0;
  let pickerClosed = 0;

  // Three separate portal subtrees under document.body (not DOM descendants of each other)
  const outerDialog = new FakeNode('.dp-pop');
  const dateDialog = new FakeNode('.dp-pop');
  const pickerDialog = new FakeNode('.dp-pop');
  const pickerList = pickerDialog.append(new FakeNode('.cp-list'));
  const nestedSheetShell = new FakeNode('.sheet');
  const nestedSheetDialog = nestedSheetShell.append(new FakeNode('.sheet-dlg'));
  const pageContainer = new FakeNode('.sheet');

  const outer = h.mountPop({ parentContext: null, dialogNode: outerDialog, onClose: () => outerClosed++ });
  const datePop = h.mountPop({ parentContext: outer.context, dialogNode: dateDialog, onClose: () => dateClosed++ });
  const pickerPop = h.mountPop({ parentContext: datePop.context, dialogNode: pickerDialog, onClose: () => pickerClosed++ });

  // Scrolling inside the year/month Picker list must keep Picker, DatePicker, and PeriodPop open
  h.dispatchScroll(pickerList);
  assert.deepEqual([outerClosed, dateClosed, pickerClosed], [0, 0, 0]);

  // Scrolling inside DatePicker (outside Picker) closes Picker but keeps DatePicker and PeriodPop open
  h.dispatchScroll(dateDialog);
  assert.deepEqual([outerClosed, dateClosed, pickerClosed], [0, 0, 1]);

  // Unmounting Picker and receiving a late async scroll from its detached list must not dismiss DatePicker
  pickerPop.unmount();
  pickerList.isConnected = false;
  h.dispatchScroll(pickerList);
  assert.deepEqual([outerClosed, dateClosed], [0, 0]);

  // Scrolling the enclosing page/Sheet outside all Pops dismisses both DatePicker and PeriodPop
  h.dispatchScroll(pageContainer);
  assert.deepEqual([outerClosed, dateClosed], [1, 1]);

  datePop.unmount();
  outer.unmount();

  // Scrolling inside a nested Sheet opened from PeriodPop (e.g. FileSheet) keeps PeriodPop open
  let periodClosed = 0;
  const periodPop = h.mountPop({ parentContext: null, dialogNode: outerDialog, onClose: () => periodClosed++ });
  const nestedSheet = h.mountNestedSheet({ parentContext: periodPop.context, dialogNode: nestedSheetDialog });
  h.dispatchScroll(nestedSheetShell);
  assert.equal(periodClosed, 0);
  h.dispatchScroll(pageContainer);
  assert.equal(periodClosed, 1);

  nestedSheet.unmount();
  periodPop.unmount();
});

test('isExternalPopScroll treats document/window/external nodes as external and nested/detached nodes as internal', () => {
  const own = new FakeNode('.dp-pop');
  const child = new FakeNode('.dp-pop');
  const item = child.append(new FakeNode('.cp-list'));
  const outside = new FakeNode('.page');
  const doc = { nodeType: 9, isConnected: true };
  const nested = [(t) => child.contains(t)];

  assert.equal(isExternalPopScroll(own, own, nested), false);
  assert.equal(isExternalPopScroll(item, own, nested), false);
  assert.equal(isExternalPopScroll(outside, own, nested), true);
  assert.equal(isExternalPopScroll(doc, own, nested), true);
  assert.equal(isExternalPopScroll(null, own, nested), true);

  item.isConnected = false;
  assert.equal(isExternalPopScroll(item, own, nested), false);
});

test('scrollIntoContainer adjusts only container scrollTop with nearest alignment and CSS transform scale compensation', () => {
  const mkBox = (scrollTop, rect, { clientHeight = rect.height, offsetHeight = rect.height } = {}) => ({
    scrollTop,
    clientHeight,
    offsetHeight,
    getBoundingClientRect: () => rect,
  });
  const mkItem = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom, height: bottom - top }) });

  // Item below box bottom -> scrolls down by exact overflow
  const down = mkBox(0, { top: 100, bottom: 500, height: 400 });
  scrollIntoContainer(down, mkItem(520, 556));
  assert.equal(down.scrollTop, 56);

  // Item above box top -> scrolls up by exact deficit
  const up = mkBox(200, { top: 100, bottom: 500, height: 400 });
  scrollIntoContainer(up, mkItem(64, 100));
  assert.equal(up.scrollTop, 164);

  // Item already visible -> leaves scrollTop untouched
  const visible = mkBox(120, { top: 100, bottom: 500, height: 400 });
  scrollIntoContainer(visible, mkItem(140, 176));
  assert.equal(visible.scrollTop, 120);

  // Compensates for pop-in-down scaleY(0.95) entry animation
  const scaled = mkBox(0, { top: 100, bottom: 480, height: 380 }, { clientHeight: 400, offsetHeight: 400 });
  scrollIntoContainer(scaled, mkItem(480, 518));
  assert.equal(Math.round(scaled.scrollTop), 40);

  // Zero-height box is a safe no-op
  const empty = mkBox(10, { top: 0, bottom: 0, height: 0 }, { clientHeight: 0, offsetHeight: 0 });
  scrollIntoContainer(empty, mkItem(20, 56));
  assert.equal(empty.scrollTop, 10);
});

test('Pop compiles cleanly under React Compiler and pickers scroll their own list container', () => {
  const popSrc = readFileSync(new URL('../app/src/components/Pop.tsx', import.meta.url), 'utf8');
  const compiled = transformSync('app/src/components/Pop.tsx', popSrc, {
    lang: 'tsx',
    jsx: { runtime: 'automatic' },
    reactCompiler: { panicThreshold: 'all_errors' },
  });
  assert.deepEqual(compiled.errors ?? [], []);

  const pickerSrc = readFileSync(new URL('../app/src/components/Picker.tsx', import.meta.url), 'utf8');
  const ccySrc = readFileSync(new URL('../app/src/components/CurrencyPicker.tsx', import.meta.url), 'utf8');
  const overlaysSrc = readFileSync(new URL('../app/src/components/overlays.tsx', import.meta.url), 'utf8');
  assert.match(pickerSrc, /scrollIntoContainer\(box, item\)/);
  assert.doesNotMatch(pickerSrc, /scrollIntoView/);
  assert.match(ccySrc, /scrollIntoContainer\(box, item\)/);
  assert.doesNotMatch(ccySrc, /scrollIntoView/);
  assert.match(overlaysSrc, /usePopNestedOverlay\(dialog, '\.sheet'\)/);
});
