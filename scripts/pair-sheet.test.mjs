import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import { extractUiFunction } from './ui-test-source.ts';

const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: 'fragment' };

function loadFn(name, deps) {
  const code = transformSync(name + '.tsx', extractUiFunction(new URL('../app/src/views/MobileAppSection.tsx', import.meta.url), name), {
    lang: 'tsx',
    jsx: { runtime: 'classic' },
    reactCompiler: false,
  }).code.replace(/export /g, '');
  return new Function('React', ...Object.keys(deps), code + ';return ' + name)(React, ...Object.values(deps));
}

function walk(node, out = []) {
  if (node == null || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return out;
  }
  if (typeof node === 'object') {
    out.push(node);
    walk(node.props?.children, out);
    walk(node.props?.foot, out);
  }
  return out;
}

function renderPairSheet({ mobile, manual = false, expired = false }) {
  let stateIdx = 0;
  const pair = { code: 'XA44-XU2U-AJVJ', deadline: expired ? 1000 : 301000 };
  const states = [pair, 1000, manual, undefined];
  const deps = {
    isMobilePairingDevice: () => mobile,
    useMemo: (fn) => fn(),
    useState: (init) => {
      const idx = stateIdx++;
      const fallback = typeof init === 'function' ? init() : init;
      return [idx in states ? states[idx] : fallback, () => undefined];
    },
    useRef: (v) => ({ current: v }),
    useEffect: () => undefined,
    useEffectEvent: (fn) => fn,
    serverUrl: () => 'https://calends.example.com',
    pairingHttpWarning: () => undefined,
    location: { protocol: 'https:', hostname: 'calends.example.com' },
    performance: { now: () => 1000 },
    copyText: async () => true,
    run: async (fn) => fn(),
    api: async () => ({ code: pair.code, ttlMs: 300000 }),
    t: (k) => k,
    Sheet: 'Sheet',
    QrCode: 'QrCode',
    PairCopyRow: 'PairCopyRow',
    ArrowUpRight: 'ArrowUpRight',
    Icon: 'Icon',
  };
  const PairSheet = loadFn('PairSheet', deps);
  return walk(PairSheet({ onClose: () => undefined, onConnected: () => undefined, onAdvanced: () => undefined, mobile }));
}

test('isMobilePairingDevice detects phones/tablets including iPadOS desktop UA and excludes desktop OSes', () => {
  const isMobilePairingDevice = loadFn('isMobilePairingDevice', {});
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 }), true);
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9)', platform: 'Linux armv8l', maxTouchPoints: 5 }), true);
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 5.0)', platform: '', maxTouchPoints: 5 }), true);
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), true);
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
  assert.equal(isMobilePairingDevice({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', maxTouchPoints: 0 }), false);
});

test('PairSheet keeps QR on top on mobile with Open in Calends below, hides Open button on desktop, adds pairing link in manual mode, and removes Android promo', () => {
  const mobileNodes = renderPairSheet({ mobile: true });
  const qrIdx = mobileNodes.findIndex((n) => n.type === 'QrCode');
  const openIdx = mobileNodes.findIndex((n) => n.type === 'a' && n.props?.className?.includes('pair-open-btn'));
  assert.ok(qrIdx >= 0, 'QR code stays visible on mobile');
  assert.ok(openIdx > qrIdx, 'Open in Calends renders below QR code on mobile');
  assert.equal(mobileNodes[openIdx].props.href, 'calends://connect?server=https%3A%2F%2Fcalends.example.com&code=XA44-XU2U-AJVJ');
  assert.equal(mobileNodes[openIdx].props['aria-disabled'], undefined);
  assert.equal(
    mobileNodes.some((n) => JSON.stringify(n).includes('androidInDevelopment')),
    false,
  );

  const expiredMobileNodes = renderPairSheet({ mobile: true, expired: true });
  const expiredLink = expiredMobileNodes.find((n) => n.type === 'a' && n.props?.className?.includes('pair-open-btn'));
  assert.equal(expiredLink.props.href, undefined);
  assert.equal(expiredLink.props['aria-disabled'], true);

  const desktopNodes = renderPairSheet({ mobile: false });
  assert.ok(desktopNodes.some((n) => n.type === 'QrCode'));
  assert.equal(
    desktopNodes.some((n) => n.type === 'a' && n.props?.className?.includes('pair-open-btn')),
    false,
  );

  const manualNodes = renderPairSheet({ mobile: false, manual: true });
  const copyRows = manualNodes.filter((n) => n.type === 'PairCopyRow');
  assert.deepEqual(
    copyRows.map((n) => n.props.label),
    ['settings.security.apps.server', 'settings.security.apps.code', 'settings.security.apps.link'],
  );
  assert.equal(copyRows[2].props.value, 'calends://connect?server=https%3A%2F%2Fcalends.example.com&code=XA44-XU2U-AJVJ');
});
