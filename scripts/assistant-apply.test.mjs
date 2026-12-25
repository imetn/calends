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
import { readFileSync } from 'node:fs';
import { sha256 } from '../worker/auth.ts';
import { canonical } from '../shared/assistant-result.ts';
import { apply, applyErrorStatus, ApplyUncertainError, ASSISTANT_TOOLS } from '../worker/ai/assistant.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState, upsert } from '../worker/store.ts';
import { WriteConflict, withWriteGuard } from '../worker/write-guard.ts';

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

test('写入抛错但改动已落地：读回证明已提交，返回成功，同键重试不重复写入', async () => {
  const tool = ASSISTANT_TOOLS.find((x) => x.name === 'record_payment');
  const original = tool.run;
  tool.run = async (args, ctx) => {
    const r = await original(args, ctx);
    if (args.dry_run === false) throw new Error('summary failed after commit');
    return r;
  };
  try {
    const r = await apply(env, { ...pay(15), key: 'card-post' });
    assert.equal(r.verification.status, 'verified');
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

const slotOf = async (key) => `assistant-apply:${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).toString('hex')}`;
const slotState = async (key) => {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1')
    .bind(await slotOf(key))
    .first();
  return row ? JSON.parse(row.value).state : undefined;
};
/** 让 record_payment 的真实写入换成 hook（dry_run 预览照旧） */
async function withWrite(hook, fn) {
  const tool = ASSISTANT_TOOLS.find((x) => x.name === 'record_payment');
  const original = tool.run;
  tool.run = async (args, ctx) => (args.dry_run === false ? hook(() => original(args, ctx)) : original(args, ctx));
  try {
    return await fn();
  } finally {
    tool.run = original;
  }
}
const bumpRev = () => env.DB.prepare("UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev'").run();

test('写入失败且期间别处推进了版本号、改动未落地：报告不确定（503），不存 done、不返回成功', async () => {
  await withWrite(
    async () => {
      await bumpRev(); // 汇率任务、同步或外部 MCP 的并发提交
      throw new Error('write rolled back');
    },
    () => assert.rejects(apply(env, { ...pay(17), key: 'card-concurrent' }), (e) => e instanceof ApplyUncertainError && applyErrorStatus(e) === 503),
  );
  assert.equal((await payments(17)).length, 0);
  assert.equal(await slotState('card-concurrent'), 'pending');
});

test('写入抛错后版本号或读回读不到：报告不确定（503）', async () => {
  const db = env.DB;
  let broken = null;
  env.DB = new Proxy(db, {
    get(target, prop) {
      if (broken === 'rev' && prop === 'prepare')
        return (sql) => (sql.includes('AS rev') ? { first: () => Promise.reject(new Error('rev unavailable')) } : target.prepare(sql));
      if (broken === 'state' && prop === 'batch') return () => Promise.reject(new Error('read-back unavailable'));
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  try {
    for (const [mode, amount] of [
      ['rev', 18],
      ['state', 19],
    ])
      await withWrite(
        async (write) => {
          await write();
          broken = mode;
          throw new Error('failed after write');
        },
        () => assert.rejects(apply(env, { ...pay(amount), key: `card-${mode}` }), (e) => applyErrorStatus(e) === 503),
      ).finally(() => (broken = null));
  } finally {
    env.DB = db;
  }
});

test('withWriteGuard 下的并发冲突：WriteConflict 不误判为 503，释放幂等键并自动重算一次', async () => {
  let hits = 0;
  const res = await withWrite(
    async (write) => {
      if (hits++ === 0) await bumpRev();
      return write();
    },
    () => withWriteGuard(env, () => apply(env, { ...pay(20), key: 'card-guard-retry' })),
  );
  assert.equal(hits, 2);
  assert.equal(res.verification.status, 'verified');
  assert.equal((await payments(20)).length, 1);
  assert.equal(await slotState('card-guard-retry'), 'done');

  // 两次都冲突时抛出 WriteConflict，且释放幂等键（未写入）
  await withWrite(
    async (write) => {
      await bumpRev();
      return write();
    },
    () =>
      assert.rejects(
        withWriteGuard(env, () => apply(env, { ...pay(21), key: 'card-guard-409' })),
        (e) => e instanceof WriteConflict,
      ),
  );
  assert.equal((await payments(21)).length, 0);
  assert.equal(await slotState('card-guard-409'), undefined);
});

test('apply 异常的状态码：未写入为 400，结果未知为 503；接口按此映射', () => {
  assert.equal(applyErrorStatus(new Error('validation')), 400);
  assert.equal(applyErrorStatus(new ApplyUncertainError('unknown')), 503);
  const index = readFileSync(new URL('../worker/index.ts', import.meta.url), 'utf8');
  assert.equal(
    index.match(/await apply\(env,[\s\S]*?return bad\(e instanceof Error \? e\.message : String\(e\), applyErrorStatus\(e\)\);/g)?.length,
    2,
    '网页端与同步端 /assistant/apply 都必须按 applyErrorStatus 映射状态码',
  );
});

test('a concurrent change before the last review releases the reservation when this card never wrote', async () => {
  const key = 'reviewed-race';
  const op = pay(785);
  const tool = ASSISTANT_TOOLS.find((x) => x.name === op.tool);
  const before = (await loadState(env, false)).subscriptions.find((s) => s.id === 's1');
  let fingerprint;
  await tool.run(
    { ...op.args, dry_run: true },
    {
      env,
      overlay: new Map(),
      access: { client: 'assistant', scope: 'write' },
      review: async (effect) => {
        fingerprint = await sha256(canonical([op.tool, effect]));
      },
    },
  );
  assert.ok(fingerprint);
  const request = { ...op, args: { ...op.args, _review: fingerprint }, key };
  await withWrite(
    async (run) => {
      await upsert(env, 'subscriptions', 's1', { ...before, name: 'Another name' });
      await bumpRev();
      return run();
    },
    () => assert.rejects(apply(env, request), (err) => applyErrorStatus(err) === 400 && !(err instanceof ApplyUncertainError)),
  );
  assert.equal(await slotState(key), undefined);
  assert.equal((await payments(785)).length, 0);
  await upsert(env, 'subscriptions', 's1', before);
  assert.equal((await apply(env, request)).verification.status, 'verified');
  assert.equal((await payments(785)).length, 1);
});
