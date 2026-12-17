// Calends 独立宿主机更新器（由 calends-update.service / calends-update.timer 以 root 身份运行在独立 cgroup 中）。
// 安全边界：
// - 只从 calends-update-inbox 读取极简请求（目标版本号或自动更新开关），拒绝符号链接与超大文件；
// - 从不信任应用传入的下载地址、命令参数或环境变量；下载来源固定为官方 Release（仅测试通过 CLI 参数覆盖）；
// - 强制校验 release-manifest.json 的 Ed25519 签名与压缩包 SHA-256，公钥写死在构建产物内；
// - 停服后硬断言进程已停止，再对 SQLite 做分层备份（排除不可变 files/），启动后三层探活，失败自动成对回滚。
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RELEASE_PUBLIC_KEY_PEM } from '../shared/release-key.ts';
import {
  checkUpgradeEligibility,
  isStrictReleaseVersion,
  isUpdateActive,
  MANIFEST_FILENAME,
  MANIFEST_SIG_FILENAME,
  parseReleaseManifest,
  parseUpdatePolicy,
  parseUpdateState,
  releaseAssetUrl,
} from '../shared/update.ts';
import { isNewer, RELEASE_REPO } from '../shared/version.ts';

const DEFAULT_CFG = {
  appDir: '/opt/calends',
  imageDir: '/app',
  updaterDir: '/opt/calends-updater',
  dataDir: '/var/lib/private/calends',
  updateDir: '/var/lib/calends-update',
  inboxFile: '/var/lib/private/calends-update-inbox/request.json',
  envFile: '/etc/calends.env',
  unitName: 'calends.service',
  unitFile: '/etc/systemd/system/calends.service',
  timerName: 'calends-update.timer',
  backupPrefix: '/var/lib/private/calends-backup-',
  failedPrefix: '/var/lib/private/calends-failed-',
  keepBackups: 3,
  releaseUrl: `https://github.com/${RELEASE_REPO}/releases`,
  publicKeyPem: RELEASE_PUBLIC_KEY_PEM,
  healthTimeoutSec: 45,
  pid: 0,
};

const MAX_INBOX_BYTES = 4096;
const MIN_BACKUP_OVERHEAD = 16 * 1024 * 1024;
const MIN_FREE_BYTES = 32 * 1024 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function log(...args) {
  console.log('[calends-updater]', ...args);
}

/** 原子写入 JSON 文件（tmp + fsync + rename），保证应用端随时读取都不会看到半截内容 */
export function writeJsonAtomic(filePath, data, mode = 0o644) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, mode);
  try {
    writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, mode);
  renameSync(tmp, filePath);
}

export function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 严格解析 dotenv 文件：忽略注释和空白，去掉首尾成对引号与行内未加引号注释 */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1);
    } else {
      const hash = val.search(/\s+#/);
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

/** 校验 Ed25519 签名（fail-closed：无公钥、格式错、长度错、验签失败全部拒绝） */
export function verifyEd25519(bytes, sigText, publicKeyPem) {
  const pem = String(publicKeyPem || '').trim();
  if (!pem) return { ok: false, code: 'signature_unconfigured', message: 'Release signing public key is not configured.' };
  const cleanSig = String(sigText || '').trim();
  if (!cleanSig || !/^[A-Za-z0-9+/=]+$/.test(cleanSig)) return { ok: false, code: 'signature_invalid', message: 'Malformed release signature.' };
  const sig = Buffer.from(cleanSig, 'base64');
  if (sig.length !== 64) return { ok: false, code: 'signature_invalid', message: 'Invalid Ed25519 signature length.' };
  try {
    const key = createPublicKey(pem);
    const valid = cryptoVerify(null, Buffer.from(bytes), key, sig);
    return valid ? { ok: true } : { ok: false, code: 'signature_mismatch', message: 'Release manifest signature verification failed.' };
  } catch {
    return { ok: false, code: 'signature_invalid', message: 'Invalid release signing public key.' };
  }
}

/** 从应用收件箱安全读取并立刻删除请求文件（O_NOFOLLOW 防符号链接提权，限制 4KB） */
export function consumeInboxRequest(inboxFile) {
  let fd;
  try {
    fd = openSync(inboxFile, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    // 若被篡改为符号链接（ELOOP），删除后拒绝
    try {
      unlinkSync(inboxFile);
    } catch {
      /* ignore */
    }
    throw new Error(`unsafe inbox file (${e?.code || 'error'})`);
  }
  let raw = '';
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_INBOX_BYTES) throw new Error('inbox request invalid or too large');
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
    try {
      unlinkSync(inboxFile);
    } catch {
      /* ignore */
    }
  }
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object') throw new Error('invalid inbox json');
  if (obj.action === 'policy') {
    if (typeof obj.autoUpdate !== 'boolean') throw new Error('invalid policy request');
    return { action: 'policy', autoUpdate: obj.autoUpdate, requestId: typeof obj.requestId === 'string' ? obj.requestId.slice(0, 64) : undefined };
  }
  if (obj.action === 'upgrade') {
    if (!isStrictReleaseVersion(obj.targetVersion)) throw new Error('invalid targetVersion');
    const requestId = typeof obj.requestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(obj.requestId) ? obj.requestId : `req-${Date.now()}`;
    return { action: 'upgrade', targetVersion: obj.targetVersion, requestId };
  }
  if (obj.action === 'auto-check') {
    const requestId = typeof obj.requestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(obj.requestId) ? obj.requestId : `auto-${Date.now()}`;
    return { action: 'auto-check', requestId };
  }
  throw new Error(`unknown inbox action: ${String(obj.action)}`);
}

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}

function systemctl(args) {
  return runCmd('systemctl', args);
}

/** 读取实际生效的 HOST / PORT / BASE_PATH（先读 systemd Environment，再叠加 /etc/calends.env） */
function loadEffectiveEnv(cfg) {
  const env = {};
  const shown = systemctl(['show', '-p', 'Environment', '--value', cfg.unitName]);
  if (shown.status === 0 && shown.stdout) {
    for (const token of shown.stdout.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []) {
      const parsed = parseEnvFile(token);
      Object.assign(env, parsed);
    }
  }
  if (existsSync(cfg.envFile)) {
    Object.assign(env, parseEnvFile(readFileSync(cfg.envFile, 'utf8')));
  }
  return env;
}

function appUrlFromEnv(env) {
  let host = env.HOST || '';
  if (!host || host === '0.0.0.0' || host === '::') host = '127.0.0.1';
  else if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const port = Number(env.PORT || 8787) || 8787;
  return `http://${host}:${port}`;
}

function readVersionAt(dir) {
  try {
    return readFileSync(join(dir, '.version'), 'utf8').trim();
  } catch {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      return typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    } catch {
      return '';
    }
  }
}

function installedVersion(cfg) {
  return readVersionAt(cfg.appDir);
}

/** 计算数据目录中不应参与账本备份/恢复的顶层目录（始终排除 files/ 以及落在 dataDir 内部的更新器目录） */
export function getExcludedDataEntries(cfg) {
  const excluded = new Set(['files']);
  if (!cfg?.dataDir) return excluded;
  const dataRoot = resolve(cfg.dataDir);
  for (const candidate of [cfg.updateDir, cfg.backupPrefix ? dirname(cfg.backupPrefix) : '', cfg.failedPrefix ? dirname(cfg.failedPrefix) : '']) {
    if (!candidate) continue;
    const rel = relative(dataRoot, resolve(candidate));
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) {
      const top = rel.split(/[/\\]/)[0];
      if (top) excluded.add(top);
    }
  }
  return excluded;
}

/** 递归统计目录大小（排除 files/ 等顶层目录） */
export function dirSizeExcluding(dir, excludeTopLevel = new Set(['files'])) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const walk = (cur, isRoot) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (isRoot && excludeTopLevel.has(entry.name)) continue;
      const p = join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(p, false);
      else if (entry.isFile()) total += statSync(p).size;
    }
  };
  walk(dir, true);
  return total;
}

/** 检查目标数据目录所在分区是否有足够余量（至少 2 倍 DB 体积 + 16 MiB，下限 32 MiB） */
export function checkDiskSpaceForBackup(dataDir, excludeTopLevel = new Set(['files'])) {
  if (!existsSync(dataDir)) return { ok: true, required: 0, available: Infinity };
  const dbBytes = dirSizeExcluding(dataDir, excludeTopLevel);
  const required = Math.max(dbBytes * 2 + MIN_BACKUP_OVERHEAD, MIN_FREE_BYTES);
  const fsInfo = statfsSync(dataDir);
  const available = Number(fsInfo.bavail) * Number(fsInfo.bsize);
  return { ok: available >= required, required, available, dbBytes };
}

function uniqueStamp() {
  return `${nowIso()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 17)}-${process.pid}`;
}

function uniqueDirPath(basePrefix) {
  let candidate = `${basePrefix}${uniqueStamp()}`;
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = `${basePrefix}${uniqueStamp()}-${suffix++}`;
  }
  return candidate;
}

/** 分层备份：完整备份 SQLite 与 setup-token，保留不可变 files/ 与容器更新目录原地不重复拷贝 */
export function backupLedgerData(cfg, fromVersion) {
  if (!existsSync(cfg.dataDir)) return null;
  const excluded = getExcludedDataEntries(cfg);
  const target = uniqueDirPath(`${cfg.backupPrefix}${fromVersion || 'unknown'}-`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    for (const entry of readdirSync(cfg.dataDir)) {
      if (excluded.has(entry)) continue;
      cpSync(join(cfg.dataDir, entry), join(target, entry), { recursive: true, preserveTimestamps: true });
    }
    chmodSync(target, 0o700);
  } catch (e) {
    rmSync(target, { recursive: true, force: true });
    throw e;
  }
  pruneOldBackups(cfg, target);
  return target;
}

function pruneOldBackups(cfg, keepPath) {
  const parent = dirname(cfg.backupPrefix);
  const prefix = cfg.backupPrefix.slice(parent.length + 1);
  if (!existsSync(parent)) return;
  const dirs = readdirSync(parent)
    .filter((name) => name.startsWith(prefix))
    .map((name) => {
      const full = join(parent, name);
      return { full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const d of dirs.slice(cfg.keepBackups)) {
    if (d.full !== keepPath) rmSync(d.full, { recursive: true, force: true });
  }
}

function chownRecursive(targetPath, uid, gid) {
  const st = statSync(targetPath);
  if (st.uid !== uid || st.gid !== gid) chownSync(targetPath, uid, gid);
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      chownRecursive(join(targetPath, entry.name), uid, gid);
    }
  }
}

/** 成对恢复升级前账本快照（仅替换非排除目录，失败版本写入的数据归档至 failed-* 绝不丢弃） */
export function restoreLedgerData(cfg, backupPath) {
  if (!backupPath || !existsSync(backupPath) || !existsSync(cfg.dataDir)) return;
  const excluded = getExcludedDataEntries(cfg);
  const { uid, gid } = statSync(cfg.dataDir);
  const failedDir = uniqueDirPath(cfg.failedPrefix);
  mkdirSync(failedDir, { recursive: true, mode: 0o700 });
  // 先把失败版本写过的文件移走归档，再把备份复制回来；files/ 与容器更新目录原地保留
  for (const entry of readdirSync(cfg.dataDir)) {
    if (excluded.has(entry)) continue;
    renameSync(join(cfg.dataDir, entry), join(failedDir, entry));
  }
  try {
    for (const entry of readdirSync(backupPath)) {
      if (excluded.has(entry)) continue;
      const dst = join(cfg.dataDir, entry);
      cpSync(join(backupPath, entry), dst, { recursive: true, preserveTimestamps: true });
      // DynamicUser 下顶层 DATA 目录属主未变时 systemd 不会递归 chown，必须把恢复出的文件属主改回与 DATA 一致
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        chownRecursive(dst, uid, gid);
      }
    }
  } catch (e) {
    // 若复制失败（极端 ENOSPC），把刚移走的目录移回，确保不留空目录
    for (const entry of readdirSync(failedDir)) {
      const dst = join(cfg.dataDir, entry);
      if (!existsSync(dst)) renameSync(join(failedDir, entry), dst);
    }
    throw e;
  }
  console.error(`[calends-updater] archived failed data to ${failedDir}`);
}

/** 恢复上次意外断电/强杀时停在半路的目录交换 */
function recoverInterrupted(cfg) {
  const prevApp = `${cfg.appDir}.previous`;
  const newApp = `${cfg.appDir}.new`;
  if (!existsSync(join(cfg.appDir, 'docker', 'entrypoint.mjs')) && existsSync(join(prevApp, 'docker', 'entrypoint.mjs'))) {
    rmSync(cfg.appDir, { recursive: true, force: true });
    renameSync(prevApp, cfg.appDir);
  }
  rmSync(newApp, { recursive: true, force: true });
}

/** 停止服务并硬断言它不再运行（绝不吞掉停服失败） */
function stopServiceStrictly(cfg) {
  const stop = systemctl(['stop', cfg.unitName]);
  if (stop.status !== 0) {
    throw new Error(`systemctl stop ${cfg.unitName} failed: ${(stop.stderr || stop.stdout || '').trim()}`);
  }
  for (let i = 0; i < 20; i++) {
    const state = (systemctl(['is-active', cfg.unitName]).stdout || '').trim();
    if (state === 'inactive' || state === 'failed' || state === 'unknown') return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  const finalState = (systemctl(['is-active', cfg.unitName]).stdout || '').trim();
  throw new Error(`service ${cfg.unitName} did not stop (state=${finalState})`);
}

async function fetchWithTimeout(url, timeoutMs = 15_000) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  return res;
}

async function probeAuthInitialized(appUrl) {
  try {
    const res = await fetchWithTimeout(`${appUrl}/api/auth/status`, 3000);
    if (!res.ok) return null;
    const j = await res.json();
    return typeof j?.needsSetup === 'boolean' ? !j.needsSetup : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** 三层探活：1) /healthz 含目标版本号 2) /api/auth/status 未从已初始化退化为 needsSetup 3) 首页返回 <div id="app" */
async function waitHealthy(appUrl, expectedVersion, { wasInitialized, timeoutSec = 45, allowLegacyHealth = false, pid = 0 }) {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastError = 'health check timed out';
  while (Date.now() < deadline) {
    if (pid > 0 && !isProcessAlive(pid)) {
      return { ok: false, code: 'process_exited', message: 'Application process exited unexpectedly during startup.' };
    }
    try {
      const h = await fetchWithTimeout(`${appUrl}/healthz`, 2500);
      if (h.ok) {
        const text = (await h.text()).trim();
        let versionOk = false;
        if (text.startsWith('{')) {
          const j = JSON.parse(text);
          if (j?.ok === true && j?.version === expectedVersion) versionOk = true;
          else lastError = `version mismatch: expected ${expectedVersion}, got ${String(j?.version ?? 'none')}`;
        } else if (allowLegacyHealth && text === 'ok') {
          versionOk = true;
        } else {
          lastError = `unexpected /healthz body: ${text.slice(0, 60)}`;
        }
        if (versionOk) {
          const authRes = await fetchWithTimeout(`${appUrl}/api/auth/status`, 2500);
          if (!authRes.ok) {
            lastError = `/api/auth/status returned ${authRes.status}`;
          } else {
            const authJson = await authRes.json();
            if (wasInitialized === true && authJson?.needsSetup === true) {
              return { ok: false, code: 'ledger_missing', message: 'New version booted with an uninitialized ledger (needsSetup=true).' };
            }
            const homeRes = await fetchWithTimeout(`${appUrl}/`, 2500);
            const homeHtml = homeRes.ok ? await homeRes.text() : '';
            if (homeRes.ok && homeHtml.includes('<div id="app"')) {
              return { ok: true };
            }
            lastError = `root page check failed (status=${homeRes.status})`;
          }
        }
      } else {
        lastError = `/healthz returned ${h.status}`;
      }
    } catch (e) {
      lastError = e?.message || 'connection failed';
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, code: 'health_check_failed', message: lastError };
}

function updateUnitIfManaged(cfg) {
  const bundled = join(cfg.appDir, 'calends.service');
  if (!existsSync(bundled)) return;
  if (existsSync(cfg.unitFile)) {
    const existing = readFileSync(cfg.unitFile, 'utf8');
    // 只有由 Calends 管理的 unit 才同步更新，避免覆盖用户手工改写的陌生服务文件
    if (!existing.includes('Calends')) return;
  }
  cpSync(bundled, cfg.unitFile);
  chmodSync(cfg.unitFile, 0o644);
  systemctl(['daemon-reload']);
}

function refreshUpdaterFromApp(cfg) {
  const bundled = join(cfg.appDir, 'docker', 'updater.mjs');
  if (!existsSync(bundled)) return;
  mkdirSync(cfg.updaterDir, { recursive: true, mode: 0o755 });
  const dst = join(cfg.updaterDir, 'updater.mjs');
  const tmp = `${dst}.tmp.${process.pid}`;
  cpSync(bundled, tmp);
  chmodSync(tmp, 0o755);
  renameSync(tmp, dst);
  let reloaded = false;
  for (const unit of ['calends-update.path', 'calends-update.service', 'calends-update.timer', 'calends-auto-update.service']) {
    const srcUnit = join(cfg.appDir, unit);
    if (!existsSync(srcUnit)) continue;
    cpSync(srcUnit, join('/etc/systemd/system', unit));
    chmodSync(join('/etc/systemd/system', unit), 0o644);
    reloaded = true;
  }
  if (reloaded) systemctl(['daemon-reload']);
}

function statePath(cfg) {
  return join(cfg.updateDir, 'state.json');
}

function policyPath(cfg) {
  return join(cfg.updateDir, 'policy.json');
}

function writeState(cfg, state) {
  writeJsonAtomic(statePath(cfg), { ...state, schema: 1, updatedAt: nowIso() }, 0o644);
}

function readPolicy(cfg) {
  return parseUpdatePolicy(readJsonSafe(policyPath(cfg))) ?? { schema: 1, autoUpdate: false };
}

function applyPolicy(cfg, autoUpdate) {
  const next = { schema: 1, autoUpdate: Boolean(autoUpdate), updatedAt: nowIso() };
  writeJsonAtomic(policyPath(cfg), next, 0o644);
  const act = next.autoUpdate ? ['enable', '--now', cfg.timerName] : ['disable', '--now', cfg.timerName];
  const res = systemctl(act);
  if (res.status !== 0) {
    log(`warning: systemctl ${act.join(' ')} returned ${res.status}: ${(res.stderr || '').trim()}`);
  }
  log(`auto-update policy updated: ${next.autoUpdate}`);
}

async function fetchLatestTagVersion(cfg) {
  const res = await fetchWithTimeout(`${cfg.releaseUrl.replace(/\/+$/, '')}/latest`, 15_000);
  if (!res.ok) throw new Error(`latest check failed (${res.status})`);
  const match = /\/tag\/v?(\d+\.\d+\.\d+)$/.exec(res.url);
  if (match) return match[1];
  // 兼容返回 JSON 的本地测试桩或 GitHub API
  const text = await res.text();
  try {
    const j = JSON.parse(text);
    const v = String(j.tag_name || j.version || '').replace(/^v/, '');
    if (isStrictReleaseVersion(v)) return v;
  } catch {
    /* ignore */
  }
  throw new Error(`cannot resolve latest version from ${res.url}`);
}

async function performUpgrade(cfg, { targetVersion, requestId, trigger }) {
  const fromVersion = installedVersion(cfg) || 'unknown';
  const startedAt = nowIso();
  const baseState = { schema: 1, requestId, trigger, fromVersion, targetVersion, startedAt };
  const setPhase = (phase, extra = {}) => writeState(cfg, { ...baseState, phase, ...extra });

  // 1. 拒绝子路径部署（预构建 tarball 仅服务根路径）
  const effectiveEnv = loadEffectiveEnv(cfg);
  if (effectiveEnv.BASE_PATH && effectiveEnv.BASE_PATH.trim() && effectiveEnv.BASE_PATH.trim() !== '/') {
    setPhase('failed', {
      finishedAt: nowIso(),
      errorCode: 'base_path_unsupported',
      errorMessage: 'BASE_PATH is configured; prebuilt packages only serve the root path.',
    });
    return false;
  }

  recoverInterrupted(cfg);
  setPhase('checking');

  // 2. 拉取并验签 release-manifest.json
  let manifestBytes;
  let sigText;
  try {
    const mRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, MANIFEST_FILENAME, cfg.releaseUrl), 20_000);
    if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
    manifestBytes = Buffer.from(await mRes.arrayBuffer());
    const sRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, MANIFEST_SIG_FILENAME, cfg.releaseUrl), 20_000);
    if (!sRes.ok) throw new Error(`manifest signature HTTP ${sRes.status}`);
    sigText = await sRes.text();
  } catch (e) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: 'manifest_unavailable', errorMessage: `Release manifest not ready: ${e?.message || e}` });
    return false;
  }

  setPhase('verifying');
  const sigCheck = verifyEd25519(manifestBytes, sigText, cfg.publicKeyPem);
  if (!sigCheck.ok) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: sigCheck.code, errorMessage: sigCheck.message });
    return false;
  }

  let manifest;
  try {
    manifest = parseReleaseManifest(JSON.parse(manifestBytes.toString('utf8')));
  } catch {
    manifest = null;
  }
  if (!manifest || manifest.version !== targetVersion) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: 'manifest_invalid', errorMessage: 'Release manifest failed schema or version check.' });
    return false;
  }

  const eligibility = checkUpgradeEligibility(manifest, fromVersion, process.version);
  if (!eligibility.ok) {
    if (eligibility.code === 'already_current') {
      setPhase('succeeded', { finishedAt: nowIso(), writableSince: nowIso() });
      return true;
    }
    const msg =
      eligibility.code === 'manual_upgrade_required'
        ? manifest.manualReason || 'This release requires a manual upgrade.'
        : eligibility.code === 'node_too_old'
          ? `Node ${manifest.node.min}+ is required (found ${process.version}); re-run install.sh to update Node.`
          : `Refusing to downgrade from ${fromVersion} to ${targetVersion}.`;
    setPhase('failed', { finishedAt: nowIso(), errorCode: eligibility.code, errorMessage: msg });
    return false;
  }

  // 3. 下载并校验 tarball SHA-256 与体积
  setPhase('downloading');
  const work = mkdtempSync(join(tmpdir(), 'calends-update-'));
  let backupPath = null;
  let stopped = false;
  let started = false;
  let swapped = false;
  const appUrl = appUrlFromEnv(effectiveEnv);

  try {
    const tbRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, manifest.tarball.file, cfg.releaseUrl), 120_000);
    if (!tbRes.ok) throw Object.assign(new Error(`tarball HTTP ${tbRes.status}`), { code: 'download_failed' });
    const tbBytes = Buffer.from(await tbRes.arrayBuffer());
    if (tbBytes.length !== manifest.tarball.size) {
      throw Object.assign(new Error(`tarball size mismatch: expected ${manifest.tarball.size}, got ${tbBytes.length}`), { code: 'checksum_mismatch' });
    }
    const actualSha = createHash('sha256').update(tbBytes).digest('hex');
    if (actualSha !== manifest.tarball.sha256) {
      throw Object.assign(new Error('tarball SHA-256 mismatch'), { code: 'checksum_mismatch' });
    }

    const tbFile = join(work, manifest.tarball.file);
    const stageDir = join(work, 'app');
    writeFileSync(tbFile, tbBytes);
    mkdirSync(stageDir, { recursive: true });
    const untar = runCmd('tar', ['-xzf', tbFile, '-C', stageDir, '--strip-components=1', '--no-same-owner']);
    if (untar.status !== 0) {
      throw Object.assign(new Error(`tar extract failed: ${(untar.stderr || '').trim()}`), { code: 'extract_failed' });
    }
    if (!existsSync(join(stageDir, 'docker', 'entrypoint.mjs'))) {
      throw Object.assign(new Error('unexpected package layout: missing docker/entrypoint.mjs'), { code: 'extract_failed' });
    }
    writeFileSync(join(stageDir, '.version'), `${targetVersion}\n`);

    // 停服前先检测账本初始化状态与磁盘余量
    const wasInitialized = await probeAuthInitialized(appUrl);
    const disk = checkDiskSpaceForBackup(cfg.dataDir, getExcludedDataEntries(cfg));
    if (!disk.ok) {
      throw Object.assign(
        new Error(`insufficient disk space for backup (need ${Math.ceil(disk.required / 1048576)} MB, available ${Math.floor(disk.available / 1048576)} MB)`),
        { code: 'disk_space_low' },
      );
    }

    const newApp = `${cfg.appDir}.new`;
    const prevApp = `${cfg.appDir}.previous`;
    rmSync(newApp, { recursive: true, force: true });
    cpSync(stageDir, newApp, { recursive: true });
    chmodSync(newApp, 0o755);

    // 4. 严格停服
    setPhase('stopping');
    stopped = true;
    stopServiceStrictly(cfg);

    // 5. 分层备份 SQLite 与 setup-token
    setPhase('backing_up');
    backupPath = backupLedgerData(cfg, fromVersion);

    // 6. 替换程序目录并同步托管 unit
    setPhase('installing', { backupPath: backupPath ?? undefined });
    rmSync(prevApp, { recursive: true, force: true });
    if (existsSync(cfg.appDir)) renameSync(cfg.appDir, prevApp);
    renameSync(newApp, cfg.appDir);
    swapped = true;
    updateUnitIfManaged(cfg);

    // 7. 启动新版本并执行三层探活
    setPhase('starting', { backupPath: backupPath ?? undefined });
    started = true;
    const start = systemctl(['start', cfg.unitName]);
    if (start.status !== 0) {
      throw Object.assign(new Error(`systemctl start failed: ${(start.stderr || '').trim()}`), { code: 'start_failed' });
    }

    setPhase('verifying_health', { backupPath: backupPath ?? undefined });
    const health = await waitHealthy(appUrl, targetVersion, { wasInitialized, timeoutSec: cfg.healthTimeoutSec });
    if (!health.ok) {
      throw Object.assign(new Error(health.message), { code: health.code });
    }

    // 8. 升级成功：清理旧目录并刷新更新器副本
    rmSync(prevApp, { recursive: true, force: true });
    refreshUpdaterFromApp(cfg);
    const doneAt = nowIso();
    setPhase('succeeded', { backupPath: backupPath ?? undefined, writableSince: doneAt, finishedAt: doneAt });
    log(`upgraded ${fromVersion} -> ${targetVersion}`);
    return true;
  } catch (err) {
    const errCode = typeof err?.code === 'string' ? err.code : 'upgrade_failed';
    const errMsg = err?.message || String(err);
    log(`upgrade to ${targetVersion} failed (${errCode}): ${errMsg}`);

    // 仅在停服前失败才直接返回（旧服务从未停止）；停服后无论是否已换目录，都必须恢复并拉起旧服务
    if (!stopped && !swapped && !started) {
      rmSync(`${cfg.appDir}.new`, { recursive: true, force: true });
      setPhase('failed', { backupPath: backupPath ?? undefined, finishedAt: nowIso(), errorCode: errCode, errorMessage: errMsg });
      return false;
    }

    // 成对回滚程序与数据快照，并重新拉起旧版本服务
    try {
      rmSync(`${cfg.appDir}.new`, { recursive: true, force: true });
      try {
        stopServiceStrictly(cfg);
      } catch {
        systemctl(['stop', cfg.unitName]);
      }
      const prevApp = `${cfg.appDir}.previous`;
      if (existsSync(prevApp)) {
        rmSync(cfg.appDir, { recursive: true, force: true });
        renameSync(prevApp, cfg.appDir);
      }
      if (started && backupPath) {
        restoreLedgerData(cfg, backupPath);
      }
      updateUnitIfManaged(cfg);
      systemctl(['start', cfg.unitName]);
      const rollbackHealth = await waitHealthy(appUrl, fromVersion, {
        wasInitialized: null,
        timeoutSec: cfg.healthTimeoutSec,
        allowLegacyHealth: true,
      });
      if (rollbackHealth.ok) {
        setPhase(swapped || started ? 'rolled_back' : 'failed', {
          backupPath: backupPath ?? undefined,
          finishedAt: nowIso(),
          errorCode: errCode,
          errorMessage: errMsg,
        });
        log(`restored previous service ${fromVersion}`);
      } else {
        setPhase('failed', {
          backupPath: backupPath ?? undefined,
          finishedAt: nowIso(),
          errorCode: 'rollback_failed',
          errorMessage: `${errMsg}; rollback health failed: ${rollbackHealth.message}`,
        });
      }
    } catch (rbErr) {
      setPhase('failed', {
        backupPath: backupPath ?? undefined,
        finishedAt: nowIso(),
        errorCode: 'rollback_failed',
        errorMessage: `${errMsg}; rollback error: ${rbErr?.message || rbErr}`,
      });
    }
    return false;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ─── Docker 容器内更新模式（/data/updater/releases 持久化覆盖层 + supervisor 协同） ───

function containerPaths(cfg) {
  const updateDir = cfg.updateDir;
  const releasesDir = join(updateDir, 'releases');
  const currentLink = join(updateDir, 'current');
  const stagedFile = join(updateDir, 'staged.json');
  const backupPrefix = join(updateDir, 'backups', 'pre-update-');
  const failedPrefix = join(updateDir, 'failed', 'failed-');
  return {
    ...cfg,
    releasesDir,
    currentLink,
    stagedFile,
    backupPrefix,
    failedPrefix,
  };
}

function swapSymlinkAtomic(linkPath, target) {
  mkdirSync(dirname(linkPath), { recursive: true });
  const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  symlinkSync(target, tmp);
  renameSync(tmp, linkPath);
}

function removePathSafe(p) {
  try {
    lstatSync(p);
    rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function pruneContainerReleases(releasesDir, keepNames = new Set()) {
  if (!existsSync(releasesDir)) return;
  for (const entry of readdirSync(releasesDir)) {
    if (keepNames.has(entry)) continue;
    rmSync(join(releasesDir, entry), { recursive: true, force: true });
  }
}

function resolveContainerOverlay(cc) {
  try {
    lstatSync(cc.currentLink);
  } catch {
    return null;
  }
  try {
    const resolved = realpathSync(cc.currentLink);
    const releasesReal = realpathSync(cc.releasesDir);
    if (!existsSync(join(resolved, 'docker', 'entrypoint.mjs'))) return null;
    const version = readVersionAt(resolved);
    if (!isStrictReleaseVersion(version)) return null;
    const name = relative(releasesReal, resolved);
    if (!name || name.startsWith('..') || name.includes('/') || name.includes('\\')) return null;
    return { dir: resolved, version, name };
  } catch {
    return null;
  }
}

/**
 * 容器启动引导：
 * 1) 清理中断残留（staging 目录 / 中断的活跃 state）
 * 2) 比较镜像内置版本与持久卷 /data/updater/current 覆盖层版本：谁更新跑谁
 * 3) 当用户拉取了更新的官方镜像时，自动切回镜像内置版并清理过时覆盖层
 */
export function containerBoot(rawCfg) {
  const cc = containerPaths(rawCfg);
  mkdirSync(cc.updateDir, { recursive: true, mode: 0o755 });
  mkdirSync(cc.releasesDir, { recursive: true, mode: 0o755 });
  mkdirSync(dirname(cc.inboxFile), { recursive: true, mode: 0o755 });

  if (!existsSync(policyPath(cc))) {
    writeJsonAtomic(policyPath(cc), { schema: 1, autoUpdate: false, updatedAt: nowIso() }, 0o644);
  }

  // 容器全新启动时先检查是否有未验证完成即被中断的切换：若已切过 current 软链，必须先成对回滚代码与账本，再清理元数据
  const prevState = parseUpdateState(readJsonSafe(statePath(cc)));
  const staged = readJsonSafe(cc.stagedFile);
  if (staged?.swapped) {
    console.error(`[calends-updater] container-boot: recovering interrupted update ${staged.fromVersion || 'unknown'} -> ${staged.targetVersion || 'unknown'}`);
    containerRollback(cc);
    writeState(cc, {
      ...prevState,
      requestId: staged.requestId ?? prevState?.requestId,
      trigger: staged.trigger ?? prevState?.trigger,
      fromVersion: staged.fromVersion ?? prevState?.fromVersion,
      targetVersion: staged.targetVersion ?? prevState?.targetVersion,
      startedAt: staged.startedAt ?? prevState?.startedAt,
      backupPath: staged.backupPath ?? prevState?.backupPath,
      phase: 'rolled_back',
      finishedAt: nowIso(),
      errorCode: 'interrupted',
      errorMessage: 'Update was interrupted by container restart and rolled back.',
    });
  } else if (prevState && isUpdateActive(prevState.phase)) {
    writeState(cc, {
      ...prevState,
      phase: 'failed',
      finishedAt: nowIso(),
      errorCode: 'interrupted',
      errorMessage: 'Update was interrupted by container restart.',
    });
  }
  removePathSafe(cc.stagedFile);

  const imageVersion = readVersionAt(cc.imageDir);
  const overlay = resolveContainerOverlay(cc);
  const useOverlay = Boolean(overlay && (!isStrictReleaseVersion(imageVersion) || isNewer(overlay.version, imageVersion)));

  if (useOverlay && overlay) {
    pruneContainerReleases(cc.releasesDir, new Set([overlay.name]));
    if (!prevState) writeState(cc, { phase: 'idle', fromVersion: overlay.version });
    console.error(`[calends-updater] container-boot: using overlay v${overlay.version} (image v${imageVersion || 'unknown'})`);
    return overlay.dir;
  }

  // 无覆盖层，或用户已拉取更新/同版本镜像：切回镜像内置版并清理过时覆盖层
  removePathSafe(cc.currentLink);
  pruneContainerReleases(cc.releasesDir);
  if (!prevState) writeState(cc, { phase: 'idle', fromVersion: imageVersion || undefined });
  if (overlay) {
    console.error(`[calends-updater] container-boot: image v${imageVersion} supersedes overlay v${overlay.version}; switched back to image`);
  }
  return cc.imageDir;
}

/**
 * 容器阶段 1（零停机准备）：在旧应用仍对外服务时，读取收件箱请求、验签、下载并解压到 /data/updater/releases/<ver>。
 * 返回退出码：0 = 准备就绪可停服切换；10 = 无需更新/仅策略变更（不停服）；1 = 失败（已写 state.json，不停服）。
 */
export async function containerStage(rawCfg) {
  const cc = containerPaths(rawCfg);
  mkdirSync(cc.updateDir, { recursive: true, mode: 0o755 });
  mkdirSync(cc.releasesDir, { recursive: true, mode: 0o755 });

  let req;
  try {
    req = consumeInboxRequest(cc.inboxFile);
  } catch (e) {
    console.error(`[calends-updater] rejected invalid inbox request: ${e?.message || e}`);
    return 10;
  }
  if (!req) return 10;

  if (req.action === 'policy') {
    writeJsonAtomic(policyPath(cc), { schema: 1, autoUpdate: Boolean(req.autoUpdate), updatedAt: nowIso() }, 0o644);
    return 10;
  }

  const fromVersion = readVersionAt(cc.appDir) || 'unknown';
  let targetVersion = '';
  let trigger = 'manual';
  const requestId = req.requestId;

  if (req.action === 'auto-check') {
    trigger = 'auto';
    const policy = readPolicy(cc);
    if (!policy.autoUpdate) return 10;
    if (!isStrictReleaseVersion(fromVersion)) {
      console.error(`[calends-updater] container auto-check skipped: non-semver version "${fromVersion}"`);
      return 10;
    }
    try {
      const latest = await fetchLatestTagVersion(cc);
      if (!isNewer(latest, fromVersion)) {
        console.error(`[calends-updater] container auto-check: already up to date (${fromVersion})`);
        return 10;
      }
      targetVersion = latest;
      console.error(`[calends-updater] container auto-check found newer release ${latest} (current ${fromVersion})`);
    } catch (e) {
      console.error(`[calends-updater] container auto-check failed to query latest release: ${e?.message || e}`);
      return 10;
    }
  } else if (req.action === 'upgrade') {
    targetVersion = req.targetVersion;
  } else {
    return 10;
  }

  const startedAt = nowIso();
  const baseState = { schema: 1, requestId, trigger, fromVersion, targetVersion, startedAt };
  const setPhase = (phase, extra = {}) => writeState(cc, { ...baseState, phase, ...extra });

  // 拒绝子路径部署
  if (process.env.BASE_PATH && process.env.BASE_PATH.trim() && process.env.BASE_PATH.trim() !== '/') {
    setPhase('failed', {
      finishedAt: nowIso(),
      errorCode: 'base_path_unsupported',
      errorMessage: 'BASE_PATH is configured; prebuilt packages only serve the root path.',
    });
    return 1;
  }

  setPhase('checking');

  // 1. 拉取并验签 release-manifest.json
  let manifestBytes;
  let sigText;
  try {
    const mRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, MANIFEST_FILENAME, cc.releaseUrl), 20_000);
    if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
    manifestBytes = Buffer.from(await mRes.arrayBuffer());
    const sRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, MANIFEST_SIG_FILENAME, cc.releaseUrl), 20_000);
    if (!sRes.ok) throw new Error(`manifest signature HTTP ${sRes.status}`);
    sigText = await sRes.text();
  } catch (e) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: 'manifest_unavailable', errorMessage: `Release manifest not ready: ${e?.message || e}` });
    return 1;
  }

  setPhase('verifying');
  const sigCheck = verifyEd25519(manifestBytes, sigText, cc.publicKeyPem);
  if (!sigCheck.ok) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: sigCheck.code, errorMessage: sigCheck.message });
    return 1;
  }

  let manifest;
  try {
    manifest = parseReleaseManifest(JSON.parse(manifestBytes.toString('utf8')));
  } catch {
    manifest = null;
  }
  if (!manifest || manifest.version !== targetVersion) {
    setPhase('failed', { finishedAt: nowIso(), errorCode: 'manifest_invalid', errorMessage: 'Release manifest failed schema or version check.' });
    return 1;
  }

  const eligibility = checkUpgradeEligibility(manifest, fromVersion, process.version);
  if (!eligibility.ok) {
    if (eligibility.code === 'already_current') {
      setPhase('succeeded', { finishedAt: nowIso(), writableSince: nowIso() });
      return 10;
    }
    const msg =
      eligibility.code === 'manual_upgrade_required'
        ? manifest.manualReason || 'This release requires a manual upgrade.'
        : eligibility.code === 'node_too_old'
          ? `Node ${manifest.node.min}+ is required (found ${process.version}); pull the latest Docker image to upgrade.`
          : `Refusing to downgrade from ${fromVersion} to ${targetVersion}.`;
    setPhase('failed', { finishedAt: nowIso(), errorCode: eligibility.code, errorMessage: msg });
    return 1;
  }

  // 2. 下载并校验 tarball
  setPhase('downloading');
  const work = mkdtempSync(join(tmpdir(), 'calends-container-update-'));
  const stagingDir = join(cc.releasesDir, `.staging-${targetVersion}-${process.pid}`);
  const releaseDir = join(cc.releasesDir, targetVersion);
  const appUrl = appUrlFromEnv(process.env);

  try {
    const tbRes = await fetchWithTimeout(releaseAssetUrl(targetVersion, manifest.tarball.file, cc.releaseUrl), 120_000);
    if (!tbRes.ok) throw Object.assign(new Error(`tarball HTTP ${tbRes.status}`), { code: 'download_failed' });
    const tbBytes = Buffer.from(await tbRes.arrayBuffer());
    if (tbBytes.length !== manifest.tarball.size) {
      throw Object.assign(new Error(`tarball size mismatch: expected ${manifest.tarball.size}, got ${tbBytes.length}`), { code: 'checksum_mismatch' });
    }
    const actualSha = createHash('sha256').update(tbBytes).digest('hex');
    if (actualSha !== manifest.tarball.sha256) {
      throw Object.assign(new Error('tarball SHA-256 mismatch'), { code: 'checksum_mismatch' });
    }

    const tbFile = join(work, manifest.tarball.file);
    writeFileSync(tbFile, tbBytes);
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
    const untar = runCmd('tar', ['-xzf', tbFile, '-C', stagingDir, '--strip-components=1', '--no-same-owner']);
    if (untar.status !== 0) {
      throw Object.assign(new Error(`tar extract failed: ${(untar.stderr || '').trim()}`), { code: 'extract_failed' });
    }
    if (!existsSync(join(stagingDir, 'docker', 'entrypoint.mjs')) || !existsSync(join(stagingDir, 'dist', 'index.html'))) {
      throw Object.assign(new Error('unexpected package layout: missing entrypoint or dist'), { code: 'extract_failed' });
    }
    writeFileSync(join(stagingDir, '.version'), `${targetVersion}\n`);

    const wasInitialized = await probeAuthInitialized(appUrl);
    const disk = checkDiskSpaceForBackup(cc.dataDir, getExcludedDataEntries(cc));
    if (!disk.ok) {
      throw Object.assign(
        new Error(`insufficient disk space for backup (need ${Math.ceil(disk.required / 1048576)} MB, available ${Math.floor(disk.available / 1048576)} MB)`),
        { code: 'disk_space_low' },
      );
    }

    rmSync(releaseDir, { recursive: true, force: true });
    renameSync(stagingDir, releaseDir);

    writeJsonAtomic(
      cc.stagedFile,
      {
        schema: 1,
        requestId,
        trigger,
        fromVersion,
        targetVersion,
        startedAt,
        wasInitialized,
        prevAppDir: cc.appDir,
        newAppDir: releaseDir,
        releaseRel: `releases/${targetVersion}`,
        swapped: false,
      },
      0o644,
    );
    setPhase('stopping');
    console.error(`[calends-updater] container-stage ready: ${fromVersion} -> ${targetVersion}`);
    return 0;
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    const errCode = typeof err?.code === 'string' ? err.code : 'upgrade_failed';
    const errMsg = err?.message || String(err);
    console.error(`[calends-updater] container-stage failed (${errCode}): ${errMsg}`);
    setPhase('failed', { finishedAt: nowIso(), errorCode: errCode, errorMessage: errMsg });
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** 容器阶段 2（停服后执行）：备份 SQLite 并原子切换 /data/updater/current 软链 */
export function containerApply(rawCfg) {
  const cc = containerPaths(rawCfg);
  const staged = readJsonSafe(cc.stagedFile);
  if (!staged?.newAppDir || !staged?.targetVersion) {
    throw new Error('missing staged update metadata');
  }
  const baseState = {
    schema: 1,
    requestId: staged.requestId,
    trigger: staged.trigger,
    fromVersion: staged.fromVersion,
    targetVersion: staged.targetVersion,
    startedAt: staged.startedAt,
  };
  writeState(cc, { ...baseState, phase: 'backing_up' });
  const backupPath = backupLedgerData(cc, staged.fromVersion);

  writeState(cc, { ...baseState, phase: 'installing', backupPath: backupPath ?? undefined });
  swapSymlinkAtomic(cc.currentLink, staged.releaseRel);

  writeJsonAtomic(cc.stagedFile, { ...staged, backupPath, swapped: true }, 0o644);
  writeState(cc, { ...baseState, phase: 'starting', backupPath: backupPath ?? undefined });
  return staged.newAppDir;
}

/** 容器阶段 3：等待新版本进程通过三层探活；成功则收尾并清理旧覆盖层 */
export async function containerVerify(rawCfg) {
  const cc = containerPaths(rawCfg);
  const staged = readJsonSafe(cc.stagedFile);
  if (!staged?.targetVersion) return false;
  const baseState = {
    schema: 1,
    requestId: staged.requestId,
    trigger: staged.trigger,
    fromVersion: staged.fromVersion,
    targetVersion: staged.targetVersion,
    startedAt: staged.startedAt,
    backupPath: staged.backupPath ?? undefined,
  };
  writeState(cc, { ...baseState, phase: 'verifying_health' });

  const appUrl = appUrlFromEnv(process.env);
  const health = await waitHealthy(appUrl, staged.targetVersion, {
    wasInitialized: staged.wasInitialized ?? null,
    timeoutSec: cc.healthTimeoutSec,
    pid: cc.pid,
  });

  if (health.ok) {
    pruneContainerReleases(cc.releasesDir, new Set([staged.targetVersion]));
    removePathSafe(cc.stagedFile);
    const doneAt = nowIso();
    writeState(cc, { ...baseState, phase: 'succeeded', writableSince: doneAt, finishedAt: doneAt });
    console.error(`[calends-updater] container upgraded ${staged.fromVersion} -> ${staged.targetVersion}`);
    return true;
  }

  console.error(`[calends-updater] container-verify failed (${health.code}): ${health.message}`);
  writeJsonAtomic(cc.stagedFile, { ...staged, errorCode: health.code, errorMessage: health.message }, 0o644);
  return false;
}

/** 容器阶段 4（回滚）：恢复软链到上一版本、删除坏版本目录、成对恢复 SQLite 账本 */
export function containerRollback(rawCfg) {
  const cc = containerPaths(rawCfg);
  const staged = readJsonSafe(cc.stagedFile);
  if (!staged) return cc.imageDir;

  const prevAppDir = staged.prevAppDir && existsSync(join(staged.prevAppDir, 'docker', 'entrypoint.mjs')) ? staged.prevAppDir : cc.imageDir;
  const prevReal = realpathSync(prevAppDir);
  const imageReal = existsSync(cc.imageDir) ? realpathSync(cc.imageDir) : resolve(cc.imageDir);
  if (prevReal === imageReal) {
    removePathSafe(cc.currentLink);
  } else {
    const relPrev = relative(realpathSync(cc.updateDir), prevReal);
    swapSymlinkAtomic(cc.currentLink, relPrev);
  }

  if (staged.targetVersion) {
    rmSync(join(cc.releasesDir, staged.targetVersion), { recursive: true, force: true });
  }
  if (staged.swapped && staged.backupPath) {
    restoreLedgerData(cc, staged.backupPath);
  }
  return prevAppDir;
}

/** 容器阶段 5（回滚探活）：确认旧版本恢复服务并写入最终状态 */
export async function containerVerifyRollback(rawCfg) {
  const cc = containerPaths(rawCfg);
  const staged = readJsonSafe(cc.stagedFile);
  removePathSafe(cc.stagedFile);
  if (!staged) return false;

  const appUrl = appUrlFromEnv(process.env);
  const errCode = staged.errorCode || 'upgrade_failed';
  const errMsg = staged.errorMessage || 'New version failed health check.';
  const rbHealth = await waitHealthy(appUrl, staged.fromVersion, {
    wasInitialized: null,
    timeoutSec: cc.healthTimeoutSec,
    allowLegacyHealth: true,
    pid: cc.pid,
  });

  const baseState = {
    schema: 1,
    requestId: staged.requestId,
    trigger: staged.trigger,
    fromVersion: staged.fromVersion,
    targetVersion: staged.targetVersion,
    startedAt: staged.startedAt,
    backupPath: staged.backupPath ?? undefined,
    finishedAt: nowIso(),
  };

  if (rbHealth.ok) {
    writeState(cc, { ...baseState, phase: 'rolled_back', errorCode: errCode, errorMessage: errMsg });
    console.error(`[calends-updater] container rolled back to ${staged.fromVersion}`);
    return true;
  }
  writeState(cc, {
    ...baseState,
    phase: 'failed',
    errorCode: 'rollback_failed',
    errorMessage: `${errMsg}; rollback health failed: ${rbHealth.message}`,
  });
  return false;
}

function parseCli(argv) {
  const [cmd, ...rest] = argv;
  const cfg = { ...DEFAULT_CFG };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = rest[i + 1];
    if (a === '--release-url' && next) {
      cfg.releaseUrl = next;
      i++;
    } else if (a === '--public-key-file' && next) {
      cfg.publicKeyPem = readFileSync(next, 'utf8');
      i++;
    } else if (a === '--app-dir' && next) {
      cfg.appDir = next;
      i++;
    } else if (a === '--image-dir' && next) {
      cfg.imageDir = next;
      i++;
    } else if (a === '--data-dir' && next) {
      cfg.dataDir = next;
      i++;
    } else if (a === '--update-dir' && next) {
      cfg.updateDir = next;
      i++;
    } else if (a === '--inbox-file' && next) {
      cfg.inboxFile = next;
      i++;
    } else if (a === '--env-file' && next) {
      cfg.envFile = next;
      i++;
    } else if (a === '--health-timeout' && next) {
      cfg.healthTimeoutSec = Math.max(5, Number(next) || 45);
      i++;
    } else if (a === '--pid' && next) {
      cfg.pid = Math.max(0, Number(next) || 0);
      i++;
    }
  }
  return { cmd, cfg };
}

async function main() {
  const { cmd, cfg } = parseCli(process.argv.slice(2));
  mkdirSync(cfg.updateDir, { recursive: true, mode: 0o755 });

  if (cmd === 'container-boot') {
    const activeDir = containerBoot(cfg);
    process.stdout.write(`${activeDir}\n`);
    return;
  }

  if (cmd === 'container-stage') {
    const code = await containerStage(cfg);
    if (code !== 0) process.exit(code);
    return;
  }

  if (cmd === 'container-apply') {
    const newDir = containerApply(cfg);
    process.stdout.write(`${newDir}\n`);
    return;
  }

  if (cmd === 'container-verify') {
    const ok = await containerVerify(cfg);
    if (!ok) process.exit(1);
    return;
  }

  if (cmd === 'container-rollback') {
    const prevDir = containerRollback(cfg);
    process.stdout.write(`${prevDir}\n`);
    return;
  }

  if (cmd === 'container-verify-rollback') {
    const ok = await containerVerifyRollback(cfg);
    if (!ok) process.exit(1);
    return;
  }

  if (cmd === 'init') {
    if (!existsSync(policyPath(cfg))) {
      writeJsonAtomic(policyPath(cfg), { schema: 1, autoUpdate: false, updatedAt: nowIso() }, 0o644);
    }
    if (!existsSync(statePath(cfg))) {
      writeState(cfg, { phase: 'idle', fromVersion: installedVersion(cfg) || undefined });
    }
    // 根据既有 policy 同步定时器状态
    const pol = readPolicy(cfg);
    systemctl(pol.autoUpdate ? ['enable', '--now', cfg.timerName] : ['disable', '--now', cfg.timerName]);
    return;
  }

  if (cmd === 'status') {
    const state = parseUpdateState(readJsonSafe(statePath(cfg)));
    const policy = readPolicy(cfg);
    console.log(JSON.stringify({ installed: installedVersion(cfg), policy, state }, null, 2));
    return;
  }

  if (cmd === 'handle-inbox') {
    let req;
    try {
      req = consumeInboxRequest(cfg.inboxFile);
    } catch (e) {
      log(`rejected invalid inbox request: ${e?.message || e}`);
      return;
    }
    if (!req) return;
    if (req.action === 'policy') {
      applyPolicy(cfg, req.autoUpdate);
      return;
    }
    if (req.action === 'upgrade') {
      const ok = await performUpgrade(cfg, { targetVersion: req.targetVersion, requestId: req.requestId, trigger: 'manual' });
      if (!ok) process.exitCode = 1;
      return;
    }
    return;
  }

  if (cmd === 'auto-check') {
    const policy = readPolicy(cfg);
    if (!policy.autoUpdate) return;
    const current = installedVersion(cfg);
    if (!isStrictReleaseVersion(current)) {
      log(`auto-check skipped: non-semver installed version "${current}"`);
      return;
    }
    let latest;
    try {
      latest = await fetchLatestTagVersion(cfg);
    } catch (e) {
      log(`auto-check failed to query latest release: ${e?.message || e}`);
      return;
    }
    if (!isNewer(latest, current)) {
      log(`auto-check: already up to date (${current})`);
      return;
    }
    log(`auto-check found newer release ${latest} (current ${current})`);
    const ok = await performUpgrade(cfg, { targetVersion: latest, requestId: `auto-${Date.now()}`, trigger: 'auto' });
    if (!ok) process.exitCode = 1;
    return;
  }

  console.error('Usage: updater.mjs <init|status|handle-inbox|auto-check> [options]');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 忽略 SIGPIPE/SIGHUP 等，确保升级与回滚中途不被终端断开打断
  process.on('SIGHUP', () => {});
  void main().catch((e) => {
    console.error('[calends-updater] fatal:', e);
    process.exit(1);
  });
}
