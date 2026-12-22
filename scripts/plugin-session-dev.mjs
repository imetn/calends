// 插件会话验证页的服务：只挂两个真实的引导页接口，其余 /api/ 一律 404，绝不代理到任何后端。
// 用法：node scripts/plugin-session-dev.mjs [--prod]  （端口用 PORT 覆盖）
// --prod 先按生产模式构建到临时目录再起服务：性能只以它为准，开发构建的 React 会慢几倍。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer, preview } from 'vite';

const BOOT = new Set(['/api/plugins/sandbox-boot', '/api/plugins/worker-host']);
const { pluginPreAuth } = await import('../worker/plugins/routes.ts');

async function boot(req, res, next) {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  if (!pathname.startsWith('/api/')) return next();
  try {
    const response = BOOT.has(pathname) ? await pluginPreAuth(new Request(`http://localhost${pathname}`), {}, pathname, false) : null;
    if (!response) {
      res.statusCode = 404;
      return res.end('not found');
    }
    res.statusCode = response.status;
    for (const [k, v] of response.headers) res.setHeader(k, v);
    res.end(await response.text());
  } catch (e) {
    next(e);
  }
}
const bootPages = {
  name: 'plugin-session-boot',
  configureServer: (server) => void server.middlewares.use(boot),
  configurePreviewServer: (server) => void server.middlewares.use(boot),
};

const configFile = fileURLToPath(new URL('../app/vite.config.ts', import.meta.url));
const listen = { port: Number(process.env.PORT) || 5199, strictPort: true };
if (process.argv.includes('--prod')) {
  const outDir = mkdtempSync(join(tmpdir(), 'plugin-session-'));
  // Vite 也会响应退出信号并先行退出，只有 exit 里的同步删除一定跑得到
  process.on('exit', () => rmSync(outDir, { recursive: true, force: true }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit());
  const input = fileURLToPath(new URL('../app/dev/plugin-session.html', import.meta.url));
  await build({ configFile, logLevel: 'warn', build: { outDir, emptyOutDir: true, rollupOptions: { input } } });
  await preview({ configFile, plugins: [bootPages], build: { outDir }, preview: listen });
} else {
  const server = await createServer({ configFile, plugins: [bootPages], server: listen });
  await server.listen();
}
console.log(`http://localhost:${listen.port}/dev/plugin-session.html`);
