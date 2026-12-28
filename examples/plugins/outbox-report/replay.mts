import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { receive } from './receive.mts';

// An in-process POST fixture. Each process signs its delivery independently.
const secret = randomBytes(32).toString('hex');
const id = '11111111-1111-4111-8111-111111111111';
const event = 'ledger.changed';
const charges = ['a', 'b', 'c'].map((subscriptionId, i) => ({
  amount: 8,
  currency: 'USD',
  date: '2026-11-03',
  projected: i === 2,
  subscriptionId,
}));
const payload = { at: '2026-11-03T17:00:00.000Z', data: { charges, chargesTruncated: false }, detail: { rev: 7 }, event };
const body = JSON.stringify({ data: { event, id, payload }, type: 'outbox' });
const timestamp = String(Math.floor(Date.now() / 1000));
const nonce = randomBytes(16).toString('hex');
const signature = createHmac('sha256', secret).update(`${timestamp}.${nonce}.${body}`).digest('hex');
const headers = new Headers({
  'x-calends-plugin-id': 'outbox-report',
  'x-calends-timestamp': timestamp,
  'x-calends-nonce': nonce,
  'x-calends-signature': `sha256=${signature}`,
});

assert.equal((await receive(headers, body + ' ', secret)).status, 401);
const reply = await receive(headers, body, secret);
assert.equal(reply.status, 202);
assert.deepEqual(await reply.json(), { accepted: id });
console.log('Accepted', id);
