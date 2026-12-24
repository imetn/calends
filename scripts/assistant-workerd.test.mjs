import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, todayIn } from '../shared/billing.ts';
import { tool, website, withAssistant } from './assistant-fixture.mjs';

test('MCP and assistant over HTTP: create, confirm, read back, switch, and retain partial results on a refused summary', async () => {
  await withAssistant(async ({ origin, api, replies, requests }) => {
    const { token } = await api('mcp/tokens', 'POST', { name: 'Fictional client', scope: 'write' });
    let id = 0;
    const call = async (name, args) => {
      const r = await fetch(origin + '/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(r.status, 200);
      const { result } = await r.json();
      assert.ok(result);
      return result;
    };
    const chat = async (text) => {
      const res = await fetch(origin + '/api/assistant/chat', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-locale': 'zh-CN' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(res.status, 200);
      return (await res.text())
        .split('\n')
        .filter((x) => x.startsWith('data: '))
        .map((x) => JSON.parse(x.slice(6)));
    };
    const today = todayIn('UTC');
    const subscription = 'fixture';
    const create = { ...website('Fictional Web', 60), id: subscription, start: addDays(today, -3) };
    const preview = await call('create_subscription', { ...create, dry_run: true });
    assert.equal(preview.structuredContent.after.remindDays, 60);
    assert.deepEqual((await api('state')).subscriptions, []);
    replies.push(tool('new', 'create_subscription', create), { reasoning_content: 'discard' }, { content: 'Ready' });
    const events = await chat('添加虚构网站，提前 60 天提醒');
    assert.equal(events.at(-1).outcome.drafts, 1);
    assert.equal(requests.length, 3);
    assert.equal(requests.at(-1).tools, undefined);
    assert.doesNotMatch(JSON.stringify(events.at(-1).messages), /discard|Reply briefly/);
    assert.deepEqual((await api('state')).subscriptions, []);
    const draft = events.find((e) => e.type === 'proposal');
    const confirm = { tool: draft.tool, args: draft.args, key: 'test:assistant:1' };
    assert.equal((await api('assistant/apply', 'POST', confirm)).verification.status, 'verified');
    assert.equal((await api('assistant/apply', 'POST', confirm)).replayed, true);
    const [saved] = (await api('state')).subscriptions;
    assert.equal(saved.remindDays, 60);
    assert.equal(saved.url, create.url);
    assert.equal(saved.icon, undefined);
    assert.equal(saved.renewal, undefined);
    const update = (renewal) => call('update_subscription', { subscription, set: { renewal } });
    assert.ok(!(await update('manual')).isError);
    assert.equal((await api('state')).subscriptions[0].renewal, 'manual');
    assert.ok(!(await update('auto')).isError);
    assert.equal((await api('state')).subscriptions[0].renewal, undefined);
    const stop = await call('set_status', { subscription, action: 'cancel', dry_run: true });
    assert.equal(stop.isError, true);
    assert.doesNotMatch(stop.content[0].text, /\bat\b|null|set_status/);
    const change = { subscription, action: 'switch', at: addDays(today, 5), plan: { price: 268, cycle: { unit: 'year', every: 1 } } };
    const switched = await call('change_plan', change);
    assert.ok(!switched.isError, switched.content[0].text);
    const before = (await api('state')).subscriptions;
    assert.equal(before.length, 1);
    assert.deepEqual(
      before[0].phases.map((p) => [p.currency, p.price]),
      [
        ['EUR', 12],
        ['EUR', 268],
      ],
    );
    replies.push(
      tool('a', 'create_subscription', website('Fictional A', 0)),
      tool('b', 'create_subscription', website('Fictional B', 7)),
      tool('bad', 'set_status', { subscription, action: 'cancel' }),
      {},
      { status: 400 },
    );
    const partial = await chat('Add two websites and cancel the old one');
    assert.equal(requests.length, 8);
    assert.equal(requests.at(-1).tools, undefined);
    assert.equal(partial.at(-1).type, 'done');
    assert.equal(partial.at(-1).outcome.status, 'partial');
    assert.equal(partial.at(-1).outcome.drafts, 2);
    assert.deepEqual(
      partial.at(-1).outcome.failures.map((f) => f.id),
      ['bad'],
    );
    assert.deepEqual((await api('state')).subscriptions, before);
  });
});
