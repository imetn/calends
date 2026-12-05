// 实时同步协议 v1 的常量、判定与消息校验（shared/live-protocol.ts）：App、自部署与托管共用，值与形状锁定
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LIVE_HEARTBEAT_SEC,
  LIVE_PROTOCOL_VERSION,
  LIVE_WS_CLOSE,
  SSE_HEARTBEAT_SEC,
  parseLiveCapability,
  parseLiveServerMessage,
  shouldSyncOnPoke,
} from './live-protocol.ts';

test('协议常量锁定', () => {
  assert.equal(LIVE_PROTOCOL_VERSION, 1);
  assert.equal(LIVE_HEARTBEAT_SEC, 30);
  assert.equal(SSE_HEARTBEAT_SEC, 25);
  assert.deepEqual(LIVE_WS_CLOSE, { NORMAL: 1000, RESTART: 1012, REVOKED: 4401, SYNC_DISABLED: 4409, GONE: 4410, TOO_MANY: 4429 });
});

test('shouldSyncOnPoke：无 cookie、代际变化或序号更新才同步', () => {
  const head = { gen: 'g1', seq: 5 };
  assert.equal(shouldSyncOnPoke(null, head), true);
  assert.equal(shouldSyncOnPoke(undefined, head), true);
  assert.equal(shouldSyncOnPoke({ gen: 'g0', seq: 9 }, head), true, '代际变了即使序号更小也要整份重拉');
  assert.equal(shouldSyncOnPoke({ gen: 'g1', seq: 4 }, head), true);
  assert.equal(shouldSyncOnPoke({ gen: 'g1', seq: 5 }, head), false);
  assert.equal(shouldSyncOnPoke({ gen: 'g1', seq: 6 }, head), false, '本地已领先（刚同步完）不重复同步');
});

test('parseLiveCapability：只认 v1、ws/sse、以 / 开头的路径', () => {
  assert.deepEqual(parseLiveCapability({ v: 1, transport: 'sse', path: '/api/sync/v1/live' }), { v: 1, transport: 'sse', path: '/api/sync/v1/live' });
  assert.deepEqual(parseLiveCapability({ v: 1, transport: 'ws', path: '/live', extra: true }), { v: 1, transport: 'ws', path: '/live' });
  for (const bad of [
    null,
    undefined,
    'sse',
    [],
    { v: 2, transport: 'sse', path: '/x' },
    { v: '1', transport: 'sse', path: '/x' },
    { v: 1, transport: 'poll', path: '/x' },
    { v: 1, transport: 'sse', path: '' },
    { v: 1, transport: 'sse', path: 'api/live' },
    { v: 1, transport: 'sse', path: 'https://evil.example/live' },
    { v: 1, transport: 'sse' },
  ])
    assert.equal(parseLiveCapability(bad), null, JSON.stringify(bad));
});

test('parseLiveServerMessage：hi / changed / bye，其余忽略', () => {
  assert.deepEqual(parseLiveServerMessage({ t: 'hi', v: 1, gen: 'g', seq: 0, hb: 25 }), { t: 'hi', v: 1, gen: 'g', seq: 0, hb: 25 });
  assert.deepEqual(parseLiveServerMessage({ t: 'changed', gen: 'g', seq: 3 }), { t: 'changed', gen: 'g', seq: 3 });
  for (const reason of ['revoked', 'gone', 'sync_disabled', 'replaced']) assert.deepEqual(parseLiveServerMessage({ t: 'bye', reason }), { t: 'bye', reason });
  for (const bad of [
    null,
    'changed',
    { t: 'hi', v: 2, gen: 'g', seq: 0, hb: 25 },
    { t: 'hi', v: 1, gen: 'g', seq: 0 },
    { t: 'hi', v: 1, gen: 'g', seq: 0, hb: 0 },
    { t: 'changed', gen: '', seq: 1 },
    { t: 'changed', gen: 'g', seq: -1 },
    { t: 'changed', gen: 'g', seq: 1.5 },
    { t: 'changed', gen: 'g', seq: '1' },
    { t: 'bye', reason: 'later' },
    { t: 'ping' },
  ])
    assert.equal(parseLiveServerMessage(bad), null, JSON.stringify(bad));
});
