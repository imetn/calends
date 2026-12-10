// 助手确认草稿（/api/assistant/apply 背后的 apply()）：在临时数据库上验证幂等键与提交前/提交后错误的区分。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import mcpMsgs from '../shared/locales/en/mcp.json' with { type: 'json' };
import { apply, ApplyUncertainError, ASSISTANT_TOOLS } from '../worker/ai/assistant.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState, upsert } from '../worker/store.ts';

let dir;
let env;
const sub = {
  id: 's1',
  name: 'Fictional Cloud',
  category: 'Software',
  tags: [],
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
};
const pay = (amount) => ({ tool: 'record_payment', args: { subscription: 's1', date: '2026-02-01', amount, allow_duplicate: true } });
const payments = async (amount) => ((await loadState(env, false)).subscriptions.find((s) => s.id === 's1').payments ?? []).filter((p) => p.amount === amount);

before(async () => {
  setLocale('en', [flatten('core', core), flatten('server', server), flatten('mcp', mcpMsgs)]);
  dir = mkdtempSync(join(tmpdir(), 'calends-assistant-apply-'));
  env = { DB: openD1(join(dir, 'test.sqlite')) };
  await ensureMigrated(env);
  await upsert(env, 'subscriptions', 's1', sub);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('同一张卡带同一个幂等键再确认：返回第一次的结果，不再写第二笔', async () => {
  const first = await apply(env, { ...pay(11), key: 'chat1:turn1:call1' });
  assert.equal(first.verification.status, 'verified');
  const again = await apply(env, { ...pay(11), key: 'chat1:turn1:call1' });
  assert.equal(again.replayed, true);
  assert.equal(again.verification.status, 'verified');
  assert.equal((await payments(11)).length, 1);
  // 另一张卡（不同键）照常写入
  await apply(env, { ...pay(11), key: 'chat1:turn1:call2' });
  assert.equal((await payments(11)).length, 2);
});

test('幂等记录过期后被清理；键必须是非空字符串', async () => {
  await apply(env, { ...pay(12), key: 'old-card' }, Date.now() - 8 * 86_400_000);
  const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'assistant-apply:%'").first()).n;
  const before = await count();
  await apply(env, { ...pay(13), key: 'fresh-card' });
  assert.equal(await count(), before, 'the expired record is pruned while the new one is added');
  await assert.rejects(apply(env, { ...pay(13), key: '' }), /key/);
  await assert.rejects(apply(env, { ...pay(13), key: 42 }), /key/);
});

test('提交前失败：抛出可重试的普通错误并释放幂等键，修正后同一键可以再确认', async () => {
  await assert.rejects(
    apply(env, { tool: 'record_payment', args: { subscription: 'missing', amount: 14 }, key: 'card-pre' }),
    (e) => !(e instanceof ApplyUncertainError),
  );
  const ok = await apply(env, { ...pay(14), key: 'card-pre' });
  assert.equal(ok.replayed, undefined);
  assert.equal((await payments(14)).length, 1);
});

test('提交后才抛错：仍返回成功且标为未核对，同键重试不重复写入', async () => {
  const tool = ASSISTANT_TOOLS.find((x) => x.name === 'record_payment');
  const original = tool.run;
  tool.run = async (args, ctx) => {
    const r = await original(args, ctx);
    if (args.dry_run === false) throw new Error('summary failed after commit');
    return r;
  };
  try {
    const r = await apply(env, { ...pay(15), key: 'card-post' });
    assert.equal(r.verification.status, 'unverified');
    const again = await apply(env, { ...pay(15), key: 'card-post' });
    assert.equal(again.replayed, true);
  } finally {
    tool.run = original;
  }
  assert.equal((await payments(15)).length, 1);
});

test('同一键仍在保存或结果未知：报告不确定（503），不让前端重试', async () => {
  await env.DB.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now'))")
    .bind(
      `assistant-apply:${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('card-busy'))).toString('hex')}`,
      JSON.stringify({ state: 'pending', tool: 'record_payment', exp: Date.now() + 60_000 }),
    )
    .run();
  await assert.rejects(apply(env, { ...pay(16), key: 'card-busy' }), (e) => e instanceof ApplyUncertainError);
  assert.equal((await payments(16)).length, 0);
});
