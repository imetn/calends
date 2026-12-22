import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { sha256Bytes, sha256Pure } from './sha256.ts';

const want = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('纯计算版与系统实现一致：各种长度（含补位边界）与大文件', () => {
  for (let n = 0; n <= 260; n++) {
    const b = new Uint8Array(randomBytes(n));
    assert.equal(sha256Pure(b), want(b), `长度 ${n}`);
  }
  const big = new Uint8Array(randomBytes(1_000_003));
  assert.equal(sha256Pure(big), want(big));
});

test('没有 crypto.subtle（局域网 HTTP）时照样能算，且结果相同', async (t) => {
  const b = new TextEncoder().encode('fictional plugin asset');
  assert.equal(await sha256Bytes(b), want(b));
  t.mock.getter(globalThis, 'crypto', () => ({}) as Crypto);
  assert.equal(await sha256Bytes(b), want(b));
});
