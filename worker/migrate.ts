// 启动时自动迁移：每个数据库完成检查后记入 WeakSet，缺哪条补哪条（与 wrangler 的 d1_migrations 表兼容）。
// 按 env.DB 记录：一个进程里挂多个库（托管时每个账本一个库）时各自迁移，互不以为已完成。
// 不跨请求缓存未完成的 Promise：在 Cloudflare Workers (workerd) 中，跨请求 await 另一个请求的 D1 I/O Promise
// 会触发隔离错误，且首个请求被客户端取消（outcome=canceled）时会留下失效 Promise 导致整个 isolate 持续 500。
import type { Env } from './env.ts';
import { MIGRATIONS } from './migrations.gen.ts';
import { upgradePluginSchema } from './plugins/schema.ts';
import { reconcileSync } from './sync-mode.ts';

const migrated = new WeakSet<object>();

export async function ensureMigrated(env: Env): Promise<void> {
  if (migrated.has(env.DB)) return;
  await run(env);
  migrated.add(env.DB);
}

async function run(env: Env): Promise<void> {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
  ).run();
  const readApplied = async () => new Set((await env.DB.prepare('SELECT name FROM d1_migrations').all<{ name: string }>()).results.map((r) => r.name));
  let applied = await readApplied();
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    // 一条迁移里的语句放在同一个 batch 里，要么全成功要么全回滚
    try {
      await env.DB.batch([...m.statements.map((s) => env.DB.prepare(s)), env.DB.prepare('INSERT INTO d1_migrations (name) VALUES (?1)').bind(m.name)]);
    } catch (error) {
      // 并发冷启动或多个 Worker 可能同时读到旧清单：仅当另一事务已提交同名迁移时跳过，其余失败原样抛出。
      applied = await readApplied();
      if (!applied.has(m.name)) throw error;
      continue;
    }
    console.log('[migrate]', m.name);
  }
  // Early 0016 installations lack the insertion-order tie breaker used by receipt pruning.
  const schema = "SELECT sql FROM sqlite_master WHERE type='table' AND name='ledger_command_receipts'";
  const readSchema = async () => (await env.DB.prepare(schema).first<{ sql: string }>())?.sql;
  const sql = await readSchema();
  if (sql && /WITHOUT\s+ROWID/i.test(sql)) {
    const create = MIGRATIONS.find((m) => m.name === '0016_command_receipts.sql')!.statements[0];
    const columns = 'command_id,op_name,payload_hash,generation,checkpoint_json,applied_at';
    try {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO write_cas(ok) SELECT 0 WHERE (${schema}) IS NOT ?1`).bind(sql),
        env.DB.prepare('ALTER TABLE ledger_command_receipts RENAME TO ledger_command_receipts_draft'),
        env.DB.prepare(create),
        env.DB.prepare(`INSERT INTO ledger_command_receipts (${columns}) SELECT ${columns} FROM ledger_command_receipts_draft ORDER BY applied_at, command_id`),
        env.DB.prepare('DROP TABLE ledger_command_receipts_draft'),
      ]);
    } catch (error) {
      // Another cold start may have completed the rebuild first.
      const current = await readSchema();
      if (!current || /WITHOUT\s+ROWID/i.test(current)) throw error;
    }
  }
  // 插件表按需建：这里只给已经有插件表的库补后续结构变更
  await upgradePluginSchema(env);
  // App 同步默认休眠：mode 与触发器不一致时修正（旧版 0009 装过触发器、又没有令牌的库在这里卸掉）
  await reconcileSync(env);
}
