// 容器入口：单个 Node 进程内打开数据库并迁移 → 准备初始化令牌 → 对外提供 Worker → 每 15 分钟触发一次定时任务（提醒；整点另做汇率维护）。
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import worker from '../worker/index.ts';
import { dockerLiveHub } from '../worker/live.ts';
import { normalizeBasePath } from '../shared/base.ts';
import { isUpdateActive, isUpdateWriteBlocked, parseUpdatePolicy, parseUpdateState } from '../shared/update.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { warmFxOnBoot } from '../worker/fx.ts';
import { disasterRecovery } from '../worker/sync.ts';
import { createAssets } from './assets.mjs';
import { openD1 } from './d1.mjs';
import { openR2 } from './r2.mjs';
import { proxyTrust } from './client-ip.mjs';
import { createFront } from './front.mjs';
import { createSmtpBinding, parseSmtpConfig } from './smtp.mjs';

// Cloudflare 上的 Worker 永远是 UTC；账务日期不能随容器的 TZ 变化
process.env.TZ = 'UTC';

const PORT = Number(process.env.PORT || 8787);
const DATA = process.env.DATA_DIR || '/data';
const BASE = normalizeBasePath(process.env.BASE_PATH);
const log = (...a) => console.log('[calends]', ...a);

// 数据文件沿用早期版本（wrangler 本地模式）的位置和文件名：升级无需迁移数据，换回旧镜像也能读
const DB_DIR = join(DATA, 'v3', 'd1', 'miniflare-D1DatabaseObject');
const DB_FILE = join(DB_DIR, '9ba2b04bf514d9facfd57ed57d849e77241a7adc99d1c1545d06688b43d84248.sqlite');
// 只供物理还原后离线执行一次。不能在挂错卷时新建空库，也不能启动 HTTP 或定时任务。
if (process.argv.includes('--after-volume-restore')) {
  if (!existsSync(DB_FILE)) throw new Error('No restored database in DATA_DIR');
  const restored = openD1(DB_FILE);
  try {
    const env = { DB: restored };
    if (!(await restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subscriptions'").first())) throw new Error('Missing ledger tables');
    await ensureMigrated(env);
    await disasterRecovery(env);
    log('Restored ledger ready. Previous sync installations retired.');
  } finally {
    restored.close();
  }
  process.exit(0);
}
mkdirSync(DB_DIR, { recursive: true });
// 目录里有别的账本却找不到约定的文件时停下，绝不能悄悄新建一个空账本
const others = readdirSync(DB_DIR).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
if (!existsSync(DB_FILE) && others.length) {
  console.error(`[calends] expected database ${DB_FILE} but found ${others.join(', ')}; refusing to start with an empty ledger`);
  process.exit(1);
}
// 令牌文件是数据库建好之后才写的：它在而数据库不在，说明账本被移走或卷挂错了
const tokenFile = join(DATA, 'setup-token');
if (!existsSync(DB_FILE) && existsSync(tokenFile)) {
  console.error(
    `[calends] ${tokenFile} exists but database ${DB_FILE} is missing; refusing to start with an empty ledger. Check the volume, or delete the token file to start over`,
  );
  process.exit(1);
}

// 1. 数据库与迁移（幂等）；失败就退出，不带着旧结构继续服务
const db = openD1(DB_FILE);

// 2. 初始化令牌：环境变量优先；否则首次启动时生成并保存在数据目录，设好密码后就用不到了
let setupToken = process.env.SETUP_TOKEN;
if (!setupToken) {
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(18).toString('base64url') + '\n', { mode: 0o600 });
  setupToken = readFileSync(tokenFile, 'utf8').trim();
}

// 3. 传给 Worker 的绑定和变量
const assetsDir = process.env.ASSETS_DIR || fileURLToPath(new URL('../dist', import.meta.url));
// 文件中心的内容放在数据卷里，随 /data 一起持久化与备份
const env = { DB: db, ASSETS: createAssets(assetsDir), FILES: openR2(join(DATA, 'files')), SETUP_TOKEN: setupToken };
for (const k of [
  'SITE_URL',
  'OWNER_PASSCODE',
  'BASE_PATH',
  'CALENDS_APP_PROMO',
  'CALENDS_TELEMETRY',
  'DO_NOT_TRACK',
  'FILES_LIMIT_MB',
  'MAIL_FROM',
  'MAIL_FROM_NAME',
  // 插件目录与 GitHub 分发：install.sh 与 Docker 都经这里透传，Cloudflare 走 wrangler 变量与 Secrets
  'PLUGIN_REGISTRY_URL',
  'PLUGIN_REGISTRY_PUBLIC_KEY',
  'PLUGIN_OFFICIAL_REGISTRY_URL',
  'PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY',
  'PLUGIN_COMMUNITY_INDEX_URL',
  'PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY',
  'GITHUB_TOKEN',
]) {
  if (process.env[k]) env[k] = process.env[k];
}
// 可选原生 SMTP：读取后立即清除环境变量里的明文密码；配置有误时只禁用邮件并记录脱敏诊断，不阻塞账本启动
const smtpParsed = parseSmtpConfig(process.env);
delete process.env.SMTP_PASS;
let smtpBinding;
if (smtpParsed.status === 'configured') {
  smtpBinding = createSmtpBinding(smtpParsed.config);
  env.EMAIL = smtpBinding;
  env.MAIL_FROM = smtpParsed.from;
  if (smtpParsed.fromName) env.MAIL_FROM_NAME = smtpParsed.fromName;
  log(`SMTP email ready (${smtpParsed.config.host}:${smtpParsed.config.port}, ${smtpParsed.config.tls})`);
} else if (smtpParsed.status === 'invalid') {
  env.EMAIL_ERROR = smtpParsed.error;
  log(`SMTP email disabled: ${smtpParsed.error}`);
}
// 运行方式只用来在设置页给出升级命令；没有标记的 Node 安装（Docker、自己解压的压缩包）只给文档
env.RUNTIME = process.env.CALENDS_RUNTIME || 'node';
env.APP_VERSION = pkg.version;

// 更新器桥接：
// - systemd 模式：应用只读状态/策略文件，仅向独立收件箱写入极简请求，由宿主机 calends-update.service 执行
// - Docker 容器模式（CALENDS_SUPERVISED=1）：由同容器 supervisor.sh 守护，写收件箱并发送 SIGUSR1 触发零停机预拉取与切换
const updateDir = process.env.CALENDS_UPDATE_DIR;
const updateInbox = process.env.CALENDS_UPDATE_INBOX;
const supervised = process.env.CALENDS_SUPERVISED === '1';
const supervisorPid = supervised ? Number(process.env.CALENDS_SUPERVISOR_PID || process.ppid) : 0;
let writeInboxFn = null;
let signalSupervisorFn = null;

if (updateDir && updateInbox && existsSync(updateDir)) {
  const readJson = (file) => {
    try {
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    } catch {
      return null;
    }
  };
  const writeJsonAtomic = (file, payload) => {
    mkdirSync(updateDir, { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, file);
  };
  const writeInbox = (payload) => {
    mkdirSync(updateInbox, { recursive: true });
    const tmp = join(updateInbox, `.request-${process.pid}-${Date.now()}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o644 });
    renameSync(tmp, join(updateInbox, 'request.json'));
  };
  const signalSupervisor = () => {
    // 容器内 supervisor.sh 通常就是 PID 1，因此合法范围是 >= 1（仅排除 0 与负数）
    if (supervised && Number.isInteger(supervisorPid) && supervisorPid >= 1) {
      try {
        process.kill(supervisorPid, 'SIGUSR1');
      } catch (e) {
        log('failed to signal update supervisor:', e);
      }
    }
  };
  writeInboxFn = writeInbox;
  signalSupervisorFn = signalSupervisor;
  env.UPDATER = {
    read() {
      const state = parseUpdateState(readJson(join(updateDir, 'state.json')));
      const policy = parseUpdatePolicy(readJson(join(updateDir, 'policy.json')));
      return { autoUpdate: policy?.autoUpdate ?? false, state };
    },
    requestUpgrade(targetVersion) {
      const requestId = randomBytes(8).toString('hex');
      const requestedAt = new Date().toISOString();
      const queuedState = {
        schema: 1,
        phase: 'queued',
        requestId,
        trigger: 'manual',
        fromVersion: pkg.version,
        targetVersion,
        startedAt: requestedAt,
        updatedAt: requestedAt,
      };
      if (supervised) writeJsonAtomic(join(updateDir, 'state.json'), queuedState);
      writeInbox({ action: 'upgrade', targetVersion, requestId, requestedAt });
      signalSupervisor();
      return { requestId, state: queuedState };
    },
    async setAutoUpdate(enabled) {
      const requestedAt = new Date().toISOString();
      if (supervised) {
        writeJsonAtomic(join(updateDir, 'policy.json'), { schema: 1, autoUpdate: enabled, updatedAt: requestedAt });
        return enabled;
      }
      const requestId = randomBytes(8).toString('hex');
      writeInbox({ action: 'policy', autoUpdate: enabled, requestId, requestedAt });
      const waitMs = Math.max(100, Number(process.env.CALENDS_POLICY_WAIT_MS) || 3000);
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const policy = parseUpdatePolicy(readJson(join(updateDir, 'policy.json')));
        if (policy && policy.autoUpdate === enabled) return enabled;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error('Timed out waiting for updater to persist auto-update policy');
    },
  };
}

const pending = new Set();
const ctx = {
  waitUntil(p) {
    const task = Promise.resolve(p)
      .catch((e) => console.error('[calends] background task failed:', e))
      .finally(() => pending.delete(task));
    pending.add(task);
  },
  passThroughOnException() {},
};
// 与 workerd 一样，后台任务的漏网错误只记录，不带垮整个账本服务
process.on('unhandledRejection', (e) => console.error('[calends] unhandled rejection:', e));

await ensureMigrated(env);

// 4. 对外提供服务；还没设密码时把初始化令牌打在日志里
const statusUrl = `http://127.0.0.1:${PORT}${BASE}/api/auth/status`;
const status = await (await worker.fetch(new Request(statusUrl), env, ctx)).json();
let stopping = false;
const server = createFront({
  handle: (req) => worker.fetch(req, env, ctx),
  healthy: () => Boolean(db.ping()),
  version: pkg.version,
  isStopping: () => stopping || isUpdateWriteBlocked(env.UPDATER?.read().state?.phase),
  trust: proxyTrust(process.env.TRUST_PROXY, (item) => log(`TRUST_PROXY: ignoring "${item}", expected an IP or CIDR`)),
}).listen(PORT, process.env.HOST || '0.0.0.0');
log(`listening on port ${PORT} — open ${BASE}/ in your browser`);
if (status.needsSetup) {
  log(`first run: create your password at ${BASE}/ with this setup token:`);
  log(`    ${setupToken}`);
  log(`(also saved in ${tokenFile}; you can set SETUP_TOKEN yourself instead)`);
}

// 5. 定时任务：每 15 分钟触发一次（与 Cloudflare 上的配置一致）
const CRON = '*/15 * * * *';
let timer;
function scheduleNext() {
  const now = new Date();
  const next = new Date(now);
  next.setUTCMinutes((Math.floor(now.getUTCMinutes() / 15) + 1) * 15, 0, 0);
  timer = setTimeout(async () => {
    // 算进后台任务：停止时尽量等它发完，否则提醒已送达却记成发送中，下一轮会重复发
    const run = Promise.resolve()
      .then(() => worker.scheduled({ cron: CRON, scheduledTime: next.getTime(), noRetry() {} }, env, ctx))
      .catch((e) => log('scheduled run failed:', e));
    ctx.waitUntil(run);
    await run;
    if (!stopping) scheduleNext();
  }, next - now);
}
scheduleNext();

// 启动或休眠唤醒后后台自检汇率：未到整点也尽快摆脱内置兜底表并补齐历史日
let bootFxTimer;
const bootFxDelay = Number(process.env.CALENDS_BOOT_FX_DELAY_MS ?? 5000);
if (Number.isFinite(bootFxDelay) && bootFxDelay > 0) {
  bootFxTimer = setTimeout(() => {
    if (stopping) return;
    const job = warmFxOnBoot(env)
      .then((wrote) => (wrote && dockerLiveHub.size ? dockerLiveHub.notifyIfChanged(env) : undefined))
      .catch((e) => log('boot fx warm-up failed:', e));
    ctx.waitUntil(job);
  }, bootFxDelay);
  bootFxTimer.unref?.();
}

// Docker 容器自动更新检查：仅在 supervisor 守护且用户打开开关时定期通知 supervisor 执行 auto-check
let autoUpdateTimer;
if (supervised && env.UPDATER && writeInboxFn && signalSupervisorFn) {
  const customInterval = Number(process.env.CALENDS_AUTO_UPDATE_INTERVAL_MS);
  const intervalMs = Number.isFinite(customInterval) && customInterval >= 1000 ? customInterval : 6 * 60 * 60 * 1000;
  const firstDelayMs = Number.isFinite(customInterval) && customInterval >= 1000 ? customInterval : (15 + Math.floor(Math.random() * 30)) * 60 * 1000;
  const scheduleAutoCheck = (delay) => {
    autoUpdateTimer = setTimeout(() => {
      if (stopping) return;
      try {
        const cur = env.UPDATER.read();
        if (cur.autoUpdate && !isUpdateActive(cur.state?.phase)) {
          writeInboxFn({
            action: 'auto-check',
            requestId: `auto-${randomBytes(6).toString('hex')}`,
            requestedAt: new Date().toISOString(),
          });
          signalSupervisorFn();
        }
      } catch (e) {
        log('auto-update check trigger failed:', e);
      }
      if (!stopping) scheduleAutoCheck(intervalMs);
    }, delay);
    autoUpdateTimer.unref?.();
  };
  scheduleAutoCheck(firstDelayMs);
}

// 6. 停止时拒绝新写请求，等在途请求和后台任务收尾，主动刷盘 WAL 后再关库
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  clearTimeout(bootFxTimer);
  clearTimeout(autoUpdateTimer);
  // 实时提醒的长连接不会自己结束：先关掉（不发 bye），App 稍后重连。响应写完、连接变空闲要几个事件循环，
  // 稍后再收一次空闲连接，server.close 才不用等满 10 秒
  dockerLiveHub.closeAll();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeIdleConnections();
    setTimeout(() => server.closeIdleConnections(), 100).unref();
    setTimeout(resolve, 10_000).unref();
  });
  await Promise.race([Promise.all(pending), new Promise((resolve) => setTimeout(resolve, 8000))]);
  smtpBinding?.close();
  try {
    db.checkpoint();
  } catch (e) {
    log('WAL checkpoint before close failed:', e);
  }
  db.close();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
