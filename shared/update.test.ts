import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RELEASE_PUBLIC_KEY_PEM } from './release-key.ts';
import {
  checkUpgradeEligibility,
  isStrictReleaseVersion,
  isUpdateActive,
  isUpdateWriteBlocked,
  parseReleaseManifest,
  parseUpdatePolicy,
  parseUpdateState,
  releaseAssetUrl,
} from './update.ts';
import { parseRelease } from './version.ts';
import { generateManifest, signManifestBytes, verifyManifestBytes } from '../scripts/release-manifest.mjs';
import {
  backupLedgerData,
  consumeInboxRequest,
  containerBoot,
  getExcludedDataEntries,
  parseEnvFile,
  restoreLedgerData,
  verifyEd25519,
} from '../docker/updater.mjs';

test('严格稳定版本号与资源地址校验', () => {
  assert.equal(isStrictReleaseVersion('1.92.0'), true);
  assert.equal(isStrictReleaseVersion('0.1.0'), true);
  for (const bad of ['v1.92.0', '1.92.0-rc.1', '1.92.0+build', '1.92', '../1.0.0', '', 123]) {
    assert.equal(isStrictReleaseVersion(bad), false, String(bad));
  }
  assert.equal(releaseAssetUrl('1.92.0', 'release-manifest.json'), 'https://github.com/imetn/calends/releases/download/v1.92.0/release-manifest.json');
  assert.throws(() => releaseAssetUrl('1.92.0-rc.1', 'release-manifest.json'));
  assert.throws(() => releaseAssetUrl('1.92.0', '../evil.tar.gz'));
});

test('发布清单解析与升级资格校验（禁止降级、拦截手动升级与旧 Node）', () => {
  const valid = parseReleaseManifest({
    schema: 1,
    version: '1.92.0',
    publishedAt: '2026-12-12T06:00:00Z',
    tarball: { file: 'calends-1.92.0.tar.gz', sha256: 'a'.repeat(64), size: 12345 },
    node: { min: '24.0.0' },
  });
  assert.ok(valid);
  assert.deepEqual(checkUpgradeEligibility(valid, '1.91.0', 'v24.11.0'), { ok: true });
  assert.deepEqual(checkUpgradeEligibility(valid, '1.92.0', 'v24.11.0'), { ok: false, code: 'already_current' });
  assert.deepEqual(checkUpgradeEligibility(valid, '1.93.0', 'v24.11.0'), { ok: false, code: 'downgrade_forbidden' });
  assert.deepEqual(checkUpgradeEligibility(valid, '1.91.0', 'v22.9.0'), { ok: false, code: 'node_too_old' });

  const manual = parseReleaseManifest({ ...valid, manualUpgradeRequired: true, manualReason: 'Breaking schema change' });
  assert.ok(manual);
  assert.deepEqual(checkUpgradeEligibility(manual, '1.91.0', 'v24.11.0'), { ok: false, code: 'manual_upgrade_required' });

  // 文件名与版本号不匹配、sha256 非法或 schema 不对一律拒绝
  assert.equal(parseReleaseManifest({ ...valid, tarball: { ...valid.tarball, file: 'calends-1.91.0.tar.gz' } }), null);
  assert.equal(parseReleaseManifest({ ...valid, tarball: { ...valid.tarball, sha256: 'not-hex' } }), null);
  assert.equal(parseReleaseManifest({ ...valid, schema: 2 }), null);
});

test('GitHub release 资产检测：只有同时附带清单和签名才标记 manifestReady', () => {
  const base = { tag_name: 'v1.92.0', html_url: 'https://github.com/imetn/calends/releases/tag/v1.92.0' };
  assert.equal(parseRelease(base)?.manifestReady, undefined);
  assert.equal(parseRelease({ ...base, assets: [{ name: 'calends-1.92.0.tar.gz' }] })?.manifestReady, false);
  assert.equal(parseRelease({ ...base, assets: [{ name: 'release-manifest.json' }] })?.manifestReady, false);
  assert.equal(parseRelease({ ...base, assets: [{ name: 'release-manifest.json' }, { name: 'release-manifest.json.sig' }] })?.manifestReady, true);
});

test('任务状态与策略解析', () => {
  const s = parseUpdateState({ schema: 1, phase: 'downloading', targetVersion: '1.92.0', updatedAt: '2026-12-12T06:00:00Z' });
  assert.ok(s);
  assert.equal(isUpdateActive(s.phase), true);
  assert.equal(isUpdateActive('succeeded'), false);
  assert.equal(isUpdateActive('rolled_back'), false);
  assert.equal(isUpdateWriteBlocked('downloading'), false);
  assert.equal(isUpdateWriteBlocked('stopping'), true);
  assert.equal(isUpdateWriteBlocked('verifying_health'), true);
  assert.equal(isUpdateWriteBlocked('succeeded'), false);
  assert.equal(parseUpdateState({ schema: 1, phase: 'unknown', updatedAt: 'x' }), null);
  assert.deepEqual(parseUpdatePolicy({ schema: 1, autoUpdate: true }), { schema: 1, autoUpdate: true });
  assert.equal(parseUpdatePolicy({ schema: 1, autoUpdate: 'yes' }), null);
});

test('Ed25519 发布清单生成、签名与 fail-closed 验签', () => {
  const work = mkdtempSync(join(tmpdir(), 'calends-manifest-test-'));
  try {
    const tb = join(work, 'calends-1.92.0.tar.gz');
    writeFileSync(tb, 'fictional-tarball-content');
    const manifest = generateManifest({ tarballPath: tb, version: '1.92.0' });
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const sig = signManifestBytes(bytes, privateKey);

    assert.deepEqual(verifyManifestBytes(bytes, sig, publicKey), { ok: true });
    assert.deepEqual(verifyEd25519(bytes, sig, publicKey), { ok: true });
    // 篡改任一字节立即失败
    const tampered = Buffer.from(bytes.toString('utf8').replace('1.92.0', '1.92.1'));
    assert.equal(verifyManifestBytes(tampered, sig, publicKey).ok, false);
    assert.equal(verifyEd25519(tampered, sig, publicKey).ok, false);
    // 公钥为空时 fail-closed 拒绝
    assert.equal(verifyManifestBytes(bytes, sig, '').ok, false);
    assert.equal(verifyEd25519(bytes, sig, '').code, 'signature_unconfigured');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('更新器安全边界：dotenv 解析、防符号链接收件箱与分层备份恢复（不动 files/）', () => {
  assert.deepEqual(parseEnvFile('# comment\nHOST="127.0.0.1"\nPORT=8787 # inline\nBASE_PATH=\n'), {
    HOST: '127.0.0.1',
    PORT: '8787',
    BASE_PATH: '',
  });

  const work = mkdtempSync(join(tmpdir(), 'calends-updater-unit-'));
  try {
    // 1. 合法升级请求：读取后立即删除，忽略多余字段
    const inbox = join(work, 'request.json');
    writeFileSync(inbox, JSON.stringify({ action: 'upgrade', targetVersion: '1.92.0', requestId: 'req1', releaseUrl: 'https://evil.example' }));
    assert.deepEqual(consumeInboxRequest(inbox), { action: 'upgrade', targetVersion: '1.92.0', requestId: 'req1' });
    assert.equal(existsSync(inbox), false);

    // 2. 符号链接请求必须被拒绝并清理
    const secret = join(work, 'secret.txt');
    writeFileSync(secret, '{"action":"policy","autoUpdate":true}');
    symlinkSync(secret, inbox);
    assert.throws(() => consumeInboxRequest(inbox), /unsafe inbox file/);
    assert.equal(existsSync(inbox), false);

    // 3. 分层备份与回滚：SQLite 备份并恢复，files/ 附件原封不动
    const dataDir = join(work, 'data');
    mkdirSync(join(dataDir, 'v3'), { recursive: true });
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    writeFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'v1-data');
    writeFileSync(join(dataDir, 'setup-token'), 'tok-1');
    writeFileSync(join(dataDir, 'files', 'blob-abc'), 'immutable-attachment');

    const cfg = {
      dataDir,
      backupPrefix: join(work, 'backup-'),
      failedPrefix: join(work, 'failed-'),
      keepBackups: 3,
    };
    const backupPath = backupLedgerData(cfg, '1.91.0');
    assert.ok(backupPath);
    assert.equal(readFileSync(join(backupPath, 'v3', 'ledger.sqlite'), 'utf8'), 'v1-data');
    assert.equal(existsSync(join(backupPath, 'files')), false, '分层备份不得重复复制 files/');

    // 模拟新版本启动写坏数据库后回滚
    writeFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'v2-corrupted');
    restoreLedgerData(cfg, backupPath);
    assert.equal(readFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'utf8'), 'v1-data');
    assert.equal(readFileSync(join(dataDir, 'files', 'blob-abc'), 'utf8'), 'immutable-attachment');

    // 4. auto-check 收件箱动作可被正确消费
    writeFileSync(inbox, JSON.stringify({ action: 'auto-check', requestId: 'auto_1' }));
    assert.deepEqual(consumeInboxRequest(inbox), { action: 'auto-check', requestId: 'auto_1' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('内置发布公钥有效，Docker 容器启动引导与分层备份严格隔离 updater/', () => {
  assert.ok(RELEASE_PUBLIC_KEY_PEM.includes('BEGIN PUBLIC KEY'));
  assert.equal(createPublicKey(RELEASE_PUBLIC_KEY_PEM).asymmetricKeyType, 'ed25519');

  const work = mkdtempSync(join(tmpdir(), 'calends-container-boot-'));
  try {
    const imageDir = join(work, 'app');
    const dataDir = join(work, 'data');
    const updateDir = join(dataDir, 'updater');
    const inboxFile = join(updateDir, 'inbox', 'request.json');
    mkdirSync(join(imageDir, 'docker'), { recursive: true });
    writeFileSync(join(imageDir, 'docker', 'entrypoint.mjs'), '// img');
    writeFileSync(join(imageDir, '.version'), '1.93.1\n');
    mkdirSync(join(dataDir, 'v3'), { recursive: true });
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    writeFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'container-v1');
    writeFileSync(join(dataDir, 'files', 'doc-1'), 'keep-me');

    const cfg = {
      imageDir,
      dataDir,
      updateDir,
      inboxFile,
      backupPrefix: join(updateDir, 'backups', 'pre-update-'),
      failedPrefix: join(updateDir, 'failed', 'failed-'),
      keepBackups: 3,
    };

    // 1. 排除列表包含 files 与 updater，备份与恢复都不会碰它们
    const excluded = getExcludedDataEntries(cfg);
    assert.equal(excluded.has('files'), true);
    assert.equal(excluded.has('updater'), true);

    // 2. 首次启动无覆盖层 -> 返回镜像目录并初始化 policy/state
    assert.equal(containerBoot(cfg), imageDir);
    assert.equal(JSON.parse(readFileSync(join(updateDir, 'policy.json'), 'utf8')).autoUpdate, false);

    // 3. 备份与恢复在 /data/updater 内不产生递归拷贝
    const bp = backupLedgerData(cfg, '1.93.1');
    assert.ok(bp);
    assert.equal(existsSync(join(bp, 'updater')), false);
    assert.equal(existsSync(join(bp, 'files')), false);
    writeFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'corrupted');
    restoreLedgerData(cfg, bp);
    assert.equal(readFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'utf8'), 'container-v1');
    assert.equal(readFileSync(join(dataDir, 'files', 'doc-1'), 'utf8'), 'keep-me');
    assert.equal(existsSync(join(updateDir, 'policy.json')), true);

    // 4. 有更新的覆盖层（1.95.0 > 1.93.1）且存在中断状态 -> 清理中断状态并优先启动覆盖层
    const relNew = join(updateDir, 'releases', '1.95.0');
    const relStale = join(updateDir, 'releases', '1.94.0');
    mkdirSync(join(relNew, 'docker'), { recursive: true });
    mkdirSync(join(relStale, 'docker'), { recursive: true });
    writeFileSync(join(relNew, 'docker', 'entrypoint.mjs'), '// 1.95.0');
    writeFileSync(join(relNew, '.version'), '1.95.0\n');
    symlinkSync('releases/1.95.0', join(updateDir, 'current'));
    writeFileSync(
      join(updateDir, 'state.json'),
      JSON.stringify({ schema: 1, phase: 'downloading', targetVersion: '1.95.0', updatedAt: '2026-12-17T00:00:00Z' }),
    );
    writeFileSync(join(updateDir, 'staged.json'), '{"stale":true}');

    assert.equal(containerBoot(cfg), realpathSync(relNew));
    assert.equal(existsSync(relStale), false, '应清理不再使用的旧覆盖层');
    assert.equal(existsSync(join(updateDir, 'staged.json')), false);
    const interrupted = JSON.parse(readFileSync(join(updateDir, 'state.json'), 'utf8'));
    assert.equal(interrupted.phase, 'failed');
    assert.equal(interrupted.errorCode, 'interrupted');

    // 5. 回归：containerApply 切换 current 后但在探活完成前容器重启 -> containerBoot 必须先成对回滚代码与账本，不能把未验包当成现行版本
    const badRel = join(updateDir, 'releases', '1.95.1');
    mkdirSync(join(badRel, 'docker'), { recursive: true });
    writeFileSync(join(badRel, 'docker', 'entrypoint.mjs'), '// broken 1.95.1');
    writeFileSync(join(badRel, '.version'), '1.95.1\n');
    const preInterruptBackup = backupLedgerData(cfg, '1.95.0');
    assert.ok(preInterruptBackup);
    rmSync(join(updateDir, 'current'), { force: true });
    symlinkSync('releases/1.95.1', join(updateDir, 'current'));
    writeFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'partial-migration-1.95.1');
    writeFileSync(
      join(updateDir, 'staged.json'),
      JSON.stringify({
        schema: 1,
        requestId: 'req-interrupted',
        trigger: 'manual',
        fromVersion: '1.95.0',
        targetVersion: '1.95.1',
        startedAt: '2026-12-17T01:00:00Z',
        prevAppDir: realpathSync(relNew),
        newAppDir: badRel,
        releaseRel: 'releases/1.95.1',
        backupPath: preInterruptBackup,
        swapped: true,
      }),
    );
    writeFileSync(
      join(updateDir, 'state.json'),
      JSON.stringify({ schema: 1, phase: 'verifying_health', fromVersion: '1.95.0', targetVersion: '1.95.1', updatedAt: '2026-12-17T01:00:10Z' }),
    );

    assert.equal(containerBoot(cfg), realpathSync(relNew), '应回滚回已验证的 1.95.0 而不是继续启动未验证的 1.95.1');
    assert.equal(existsSync(badRel), false, '未验证的坏版本目录应被删除');
    assert.equal(existsSync(join(updateDir, 'staged.json')), false);
    assert.equal(readFileSync(join(dataDir, 'v3', 'ledger.sqlite'), 'utf8'), 'container-v1', '中断前备份的 SQLite 账本必须完整恢复');
    const recoveredState = JSON.parse(readFileSync(join(updateDir, 'state.json'), 'utf8'));
    assert.equal(recoveredState.phase, 'rolled_back');
    assert.equal(recoveredState.errorCode, 'interrupted');

    // 6. 用户拉取了更新镜像（1.96.0 > 1.95.0）-> 自动切回镜像内置版并清理旧覆盖层
    writeFileSync(join(imageDir, '.version'), '1.96.0\n');
    assert.equal(containerBoot(cfg), imageDir);
    assert.equal(existsSync(join(updateDir, 'current')), false);
    assert.equal(existsSync(relNew), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
