// 把 SQL 打包进 Worker；与 wrangler d1 migrations apply 共用解析器和 d1_migrations 表。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { unstable_splitSqlQuery as splitSql } from 'wrangler';

// Wrangler follows SQLite statement completeness, including multiline trigger BEGIN…END bodies.
export { splitSql };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const load = (path) => {
    const dir = new URL(path, import.meta.url);
    return readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, statements: splitSql(readFileSync(new URL(name, dir), 'utf8')) }));
  };
  const core = load('../worker/migrations/');
  // 插件表按需建（worker/plugins/schema.ts），不进 wrangler 的迁移目录
  const plugins = load('../worker/plugins/migrations/');
  const decl = (name, items) => `export const ${name}: Array<{ name: string; statements: string[] }> = ${JSON.stringify(items, null, 2)};\n`;
  writeFileSync(
    new URL('../worker/migrations.gen.ts', import.meta.url),
    `// 由 scripts/migrations.mjs 生成，请勿手改\n${decl('MIGRATIONS', core)}${decl('PLUGIN_MIGRATIONS', plugins)}`,
  );
  console.log(`migrations: ${core.length} + ${plugins.length}`);
}
