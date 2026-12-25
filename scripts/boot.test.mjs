// Exercise the production bootstrap before any React or router code has run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
const origin = 'https://ledger.example.test';
const entry = origin + '/assets/index-abc_DEF-1.js';

function page(t, retries = 0) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Map();
  const root = { childElementCount: 0 };
  let renders;
  let reloads = 0;
  const storage = new Map([['ledger:boot-retry', String(retries)]]);
  const navigator = { onLine: true };
  const browser = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
    document: { getElementById: (id) => (id === 'app' ? root : null), documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false }),
    MutationObserver: class {
      constructor(fn) {
        renders = () => fn([], this);
      }
      observe() {}
      disconnect() {}
    },
    URL,
    setTimeout,
    clearTimeout,
    location: { origin, pathname: '/', search: '', reload: () => reloads++ },
    navigator,
    sessionStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
  };
  runInNewContext(inline, browser);
  return {
    scriptError: (src, type = 'module') => listeners.get('error')?.({ target: { tagName: 'SCRIPT', src, type } }),
    emit: (name) => listeners.get(name)?.({}),
    render() {
      root.childElementCount = 1;
      renders?.();
    },
    navigator,
    storage,
    advance(ms) {
      t.mock.timers.tick(ms);
      return reloads;
    },
  };
}

test('#65: blocked injected scripts and unrelated promise rejections never start boot recovery', (t) => {
  const browser = page(t);
  browser.scriptError('https://static.cloudflareinsights.com/beacon.min.js', '');
  browser.scriptError('https://cdn.example.test/assets/index-foreign.js');
  browser.scriptError(origin + '/analytics.js');
  browser.emit('unhandledrejection');
  assert.equal(browser.advance(6000), 0);
  assert.equal(browser.storage.get('ledger:boot-retry'), '0');
});

test('#65: rendering the sign-in form or the ledger cancels a pending reload and disables further retries', (t) => {
  const browser = page(t);
  browser.scriptError(entry);
  browser.render();
  browser.emit('vite:preloadError');
  assert.equal(browser.advance(6000), 0);
  assert.equal(browser.storage.has('ledger:boot-retry'), false);
});

test('an unavailable application entry schedules only one reload, including under a deployment prefix', (t) => {
  const browser = page(t, 1);
  browser.scriptError(origin + '/nested/assets/index-abc_DEF-1.js');
  browser.scriptError(entry);
  assert.equal(browser.advance(1999), 0);
  assert.equal(browser.advance(1), 1);
  assert.equal(browser.advance(5000), 1);
  assert.equal(browser.storage.get('ledger:boot-retry'), '2');
});

test('a missing initial Vite chunk retries while the page is still blank', (t) => {
  const browser = page(t, 4);
  browser.emit('vite:preloadError');
  assert.equal(browser.advance(4999), 0);
  assert.equal(browser.advance(1), 1);
  assert.equal(browser.storage.get('ledger:boot-retry'), '5');
});

test('boot recovery stops after five attempts', (t) => {
  const browser = page(t, 5);
  browser.scriptError(entry);
  browser.emit('vite:preloadError');
  assert.equal(browser.advance(10000), 0);
});

test('going offline during the retry delay prevents a reload', (t) => {
  const browser = page(t);
  browser.scriptError(entry);
  browser.navigator.onLine = false;
  assert.equal(browser.advance(6000), 0);
});
