// 插件表的按需建表与结构升级：从没装过插件的库里没有任何插件表。
// 核心 kv 里的 plugins:* 键记插件平台自己的状态（版本号、当前主题、市场缓存），不触发账本 rev，也不进 App 同步；
// plugins:rev 这一行与插件表在同一个事务里出现，它不存在（版本号读作 0）就表示表还没建，任何读写都不能碰插件表。
// 表建好后不再删除：全部卸载只清数据，免得与正在进行的安装、备份交错。
import type { Env } from '../env.ts';
import { PLUGIN_MIGRATIONS } from '../migrations.gen.ts';

export const metaKey = (key: string) => `plugins:${key}`;
export const REV_KEY = metaKey('rev');
export const DATA_REV_KEY = metaKey('data_rev');
export const THEME_KEY = metaKey('active_theme');
export const OUTBOX_REV_KEY = metaKey('outbox_rev');
const SCHEMA_KEY = metaKey('schema');

/** plugin_rev：插件元数据每改一次加一；0 表示插件表还没建 */
export async function getPluginRev(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT CAST(value AS INTEGER) AS rev FROM kv WHERE key = '${REV_KEY}'`).first<{ rev: number }>();
  return row?.rev ?? 0;
}

/**
 * 建表语句，放在第一次写入插件数据的那个 batch 最前面：失败时连同建表一起回滚，不留半套表。
 * 版本号行先插入：两个请求同时首次安装时，后到的主键冲突、整批回滚，调用方重读后按已建表处理。
 */
export const pluginSchemaStmts = (env: Env): D1PreparedStatement[] => [
  env.DB.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('${REV_KEY}', '0', datetime('now'))`),
  env.DB.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('${SCHEMA_KEY}', ?1, datetime('now'))`).bind(String(PLUGIN_MIGRATIONS.length)),
  ...PLUGIN_MIGRATIONS.flatMap((m) => m.statements.map((s) => env.DB.prepare(s))),
];

/** 事务守卫：插件表在读取之后被别处建好时让整批回滚（用核心的 write_cas，此时还没有插件表可用） */
export const stillWithoutSchemaStmt = (env: Env): D1PreparedStatement =>
  env.DB.prepare(`INSERT INTO write_cas (ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM kv WHERE key = '${REV_KEY}')`);

/**
 * 在「表还没建」的前提下写入；前提在提交前被别处的首次安装推翻时，重新准备并再写一次。
 * run 必须能整段重跑，并返回它是否以「还没建表」为前提。
 */
export async function retryIfSchemaAppeared<T>(env: Env, run: (rev: number) => Promise<T>): Promise<T> {
  const rev = await getPluginRev(env);
  try {
    return await run(rev);
  } catch (e) {
    if (rev !== 0) throw e;
    const now = await getPluginRev(env).catch(() => 0);
    if (now === 0) throw e;
    return run(now);
  }
}

/** 启动迁移的一部分：已有插件表的库补上后续结构变更；没有插件表的库什么都不做 */
export async function upgradePluginSchema(env: Env, migrations = PLUGIN_MIGRATIONS): Promise<void> {
  const read = async () => {
    const row = await env.DB.prepare(`SELECT CAST(value AS INTEGER) AS v FROM kv WHERE key = '${SCHEMA_KEY}'`).first<{ v: number }>();
    return row?.v;
  };
  let version = await read();
  while (version !== undefined && version < migrations.length) {
    const m = migrations[version];
    const next = version + 1;
    try {
      await env.DB.batch([
        ...m.statements.map((s) => env.DB.prepare(s)),
        env.DB.prepare(`UPDATE kv SET value = ?1, updated_at = datetime('now') WHERE key = '${SCHEMA_KEY}'`).bind(String(next)),
      ]);
      console.log('[migrate:plugins]', m.name);
      version = next;
    } catch (error) {
      // 并发冷启动：另一个实例已经升到这一步时继续，其余失败原样抛出
      const now = await read();
      if (now === undefined || now < next) throw error;
      version = now;
    }
  }
}
