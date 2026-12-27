import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { splitSql } from '../scripts/migrations.mjs';
import { MIGRATIONS, PLUGIN_MIGRATIONS } from '../worker/migrations.gen.ts';
import type { Env } from '../worker/env.ts';

// BEGIN/END must stay together, regardless of newlines, comments or quoted semicolons.
test('migration splitter preserves multiline triggers, CASE expressions and quoted/comment semicolons', () => {
  const sql = `
    CREATE TABLE items (id TEXT, value TEXT);
    CREATE TABLE log (value TEXT);
    /* ; END; */ CREATE TRIGGER changed AFTER INSERT ON items
    BEGIN
      -- END; inside a comment is not a trigger terminator.
      INSERT INTO log VALUES (CASE WHEN NEW.value = 'a;''b' THEN 'END;' ELSE NEW.value END);
      INSERT INTO log VALUES ('second;statement');
    END;
    INSERT INTO items VALUES ('one', 'a;''b'); SELECT * FROM log;
  `;
  const statements = splitSql(sql);
  assert.equal(statements.length, 5);
  const db = new DatabaseSync(':memory:');
  try {
    for (const statement of statements.slice(0, -1)) db.prepare(statement).run();
    assert.deepEqual(
      db
        .prepare(statements.at(-1)!)
        .all()
        .map((r) => r.value),
      ['END;', 'second;statement'],
    );
    for (const m of MIGRATIONS) {
      assert.deepEqual(m.statements, splitSql(readFileSync(new URL(`../worker/migrations/${m.name}`, import.meta.url), 'utf8')));
    }
  } finally {
    db.close();
  }
});

test('ensureMigrated applies fresh/upgrade databases and shares Wrangler migration tracking', async () => {
  for (const mode of ['fresh', 'upgrade', 'wrangler']) {
    const db = new DatabaseSync(':memory:');
    const applied = mode === 'fresh' ? [] : mode === 'upgrade' ? MIGRATIONS.slice(0, -1) : MIGRATIONS;
    db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
    for (const m of applied) {
      // Simulate the raw SQL input consumed by wrangler migrations apply.
      db.exec(readFileSync(new URL(`../worker/migrations/${m.name}`, import.meta.url), 'utf8'));
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
    }
    if (mode !== 'fresh') db.exec("INSERT INTO subscriptions (id, data) VALUES ('fixture', '{}')");
    let batches = 0;
    const prepare = (sql: string) => {
      let args: string[] = [];
      const query = {
        bind(...values: string[]) {
          args = values;
          return query;
        },
        async all() {
          return { results: db.prepare(sql).all(...args) };
        },
        async first() {
          return db.prepare(sql).get(...args) ?? null;
        },
        async run() {
          return db.prepare(sql).run(...args);
        },
      };
      return query;
    };
    const env = {
      DB: {
        prepare,
        async batch(statements: Array<ReturnType<typeof prepare>>) {
          batches++;
          db.exec('BEGIN');
          try {
            for (const statement of statements) await statement.run();
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        },
      },
    } as unknown as Env;
    try {
      // Each module represents a new Worker isolate, whose migration check is memoized.
      const { ensureMigrated } = await import(`../worker/migrate.ts?migration-test=${mode}`);
      await ensureMigrated(env);
      assert.equal(batches, MIGRATIONS.length - applied.length, mode);
      assert.equal(db.prepare('SELECT count(*) AS n FROM d1_migrations').get()!.n, MIGRATIONS.length);
      // 0007 的 rev 触发器 12 个 + 0009_files 的 files rev 触发器 3 个；App 同步默认休眠（worker/sync-mode.ts），启用时才装同步触发器。
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get()!.n, 15);
      assert.equal(db.prepare("SELECT value FROM sync_meta WHERE key = 'mode'").get()!.value, 'off');
      const rev = () => Number(db.prepare("SELECT value FROM kv WHERE key = 'rev'").get()!.value);
      const head = () => Number(db.prepare('SELECT seq FROM sync_head').get()!.seq);
      const before = rev();
      db.exec("INSERT INTO methods (id, data) VALUES ('fictional', '{}')");
      assert.equal(rev(), before + 1);
      // Dormant sync: ledger writes leave the sync tables untouched.
      assert.equal(head(), 0, mode);
      assert.equal(db.prepare('SELECT count(*) AS n FROM sync_objects').get()!.n, 0);
      if (mode !== 'fresh') assert.equal(db.prepare('SELECT id FROM subscriptions').get()!.id, 'fixture');
      await ensureMigrated(env);
      assert.equal(batches, MIGRATIONS.length - applied.length, mode);
    } finally {
      db.close();
    }
  }
});

test('ensureMigrated never shares an in-flight Promise across requests (canceled cold start & concurrent races)', async () => {
  const { ensureMigrated } = await import('../worker/migrate.ts?migration-test=isolation');

  // 1) Simulate a canceled cold-start request whose first D1 call never settles:
  //    a second request on the same env.DB must run independently and succeed instead of hanging/poisoning the isolate.
  let prepareCalls = 0;
  let stallFirst = true;
  const db1 = new DatabaseSync(':memory:');
  db1.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) {
    db1.exec(readFileSync(new URL(`../worker/migrations/${m.name}`, import.meta.url), 'utf8'));
    db1.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  }
  const env1 = {
    DB: {
      prepare(sql: string) {
        prepareCalls++;
        const isStalled = stallFirst;
        stallFirst = false;
        let args: string[] = [];
        const q = {
          bind(...values: string[]) {
            args = values;
            return q;
          },
          async all() {
            return { results: db1.prepare(sql).all(...args) };
          },
          async first() {
            return db1.prepare(sql).get(...args) ?? null;
          },
          async run() {
            if (isStalled) return new Promise(() => {});
            return db1.prepare(sql).run(...args);
          },
        };
        return q;
      },
      async batch() {
        throw new Error('no batch expected for already-migrated DB');
      },
    },
  } as unknown as Env;

  try {
    // Fire canceled/stalled request #1 (never settles) without awaiting it.
    void ensureMigrated(env1);
    // Request #2 must NOT await request #1's in-flight Promise; it completes independently.
    await ensureMigrated(env1);
    const callsAfterDone = prepareCalls;
    // Request #3 hits the WeakSet fast path with zero DB calls.
    await ensureMigrated(env1);
    assert.equal(prepareCalls, callsAfterDone);
  } finally {
    db1.close();
  }

  // 2) Concurrent cold start on a fresh DB: both run independently; racing batch conflict re-reads d1_migrations and succeeds.
  const db2 = new DatabaseSync(':memory:');
  let batchAttempts = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let readCount = 0;
  const env2 = {
    DB: {
      prepare(sql: string) {
        let args: string[] = [];
        const q = {
          bind(...values: string[]) {
            args = values;
            return q;
          },
          async all() {
            const res = { results: db2.prepare(sql).all(...args) };
            // Hold both concurrent cold-start callers after reading the empty migration list so both race on batch().
            if (sql.includes('SELECT name FROM d1_migrations') && readCount < 2) {
              readCount++;
              if (readCount === 2) releaseGate();
              await gate;
            }
            return res;
          },
          async first() {
            return db2.prepare(sql).get(...args) ?? null;
          },
          runSync() {
            return db2.prepare(sql).run(...args);
          },
          async run() {
            return db2.prepare(sql).run(...args);
          },
        };
        return q;
      },
      async batch(statements: Array<{ runSync: () => unknown }>) {
        batchAttempts++;
        db2.exec('BEGIN');
        try {
          for (const statement of statements) statement.runSync();
          db2.exec('COMMIT');
        } catch (error) {
          db2.exec('ROLLBACK');
          throw error;
        }
      },
    },
  } as unknown as Env;

  try {
    await Promise.all([ensureMigrated(env2), ensureMigrated(env2)]);
    assert.ok(batchAttempts > MIGRATIONS.length, 'both concurrent cold-start callers ran independently and resolved the race');
    assert.equal(db2.prepare('SELECT count(*) AS n FROM d1_migrations').get()!.n, MIGRATIONS.length);
  } finally {
    db2.close();
  }

  // 3) Transient failure does not poison future calls; genuine non-race SQL error is rethrown.
  let failOnce = true;
  const env3 = {
    DB: {
      prepare(sql: string) {
        let args: string[] = [];
        const q = {
          bind(...values: string[]) {
            args = values;
            return q;
          },
          async all() {
            return { results: MIGRATIONS.map((m) => ({ name: m.name })) };
          },
          async first() {
            return null;
          },
          async run() {
            if (failOnce) {
              failOnce = false;
              throw new Error('transient D1 error');
            }
            void sql;
            void args;
            return {};
          },
        };
        return q;
      },
      async batch() {},
    },
  } as unknown as Env;

  await assert.rejects(() => ensureMigrated(env3), /transient D1 error/);
  await ensureMigrated(env3);
});

test('core migrations create no plugin tables; plugin migrations are separate, add no triggers and never alter core tables', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const objects = (type: string) =>
      db
        .prepare('SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name')
        .all(type, 'sqlite_%')
        .map((r) => String(r.name));
    for (const m of MIGRATIONS) db.exec(readFileSync(new URL(`../worker/migrations/${m.name}`, import.meta.url), 'utf8'));
    // 不用插件的库：没有任何插件表或索引
    for (const type of ['table', 'index']) assert.equal(objects(type).filter((n) => n.startsWith('plugin')).length, 0, type);
    assert.equal(MIGRATIONS.at(-1)?.name, '0016_command_receipts.sql');
    assert.deepEqual(
      db
        .prepare("SELECT name FROM pragma_table_info('ledger_command_receipts') ORDER BY cid")
        .all()
        .map((r) => r.name),
      ['command_id', 'op_name', 'payload_hash', 'generation', 'checkpoint_json', 'applied_at'],
    );
    const triggers = objects('trigger');
    // v1.101.0 基线 15 个
    assert.equal(triggers.length, 15);
    const coreTables = objects('table');
    const definitions = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'plugin%' ORDER BY name").all();
    const coreDefinitions = definitions();
    assert.ok(db.prepare("SELECT 1 AS x FROM pragma_table_info('files') WHERE name = 'receipt_group'").get());
    // 插件结构版本按条数记：编号必须从 0001 连续递增，只能往后加
    PLUGIN_MIGRATIONS.forEach((m, i) => assert.ok(m.name.startsWith(`${String(i + 1).padStart(4, '0')}_`), m.name));
    for (const m of PLUGIN_MIGRATIONS) {
      const sql = readFileSync(new URL(`../worker/plugins/migrations/${m.name}`, import.meta.url), 'utf8');
      assert.doesNotMatch(sql, /CREATE\s+TRIGGER/i, m.name);
      for (const st of m.statements) db.exec(st);
    }
    assert.deepEqual(objects('trigger'), triggers);
    assert.deepEqual(definitions(), coreDefinitions);
    assert.deepEqual(
      objects('table').filter((n) => !coreTables.includes(n)),
      ['plugin_blobs', 'plugin_data', 'plugin_outbox', 'plugin_proposals', 'plugin_public_snapshots', 'plugin_secrets', 'plugins'],
    );
  } finally {
    db.close();
  }
});
