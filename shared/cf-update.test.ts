import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { cfAssetHash, packCfAssets, readWranglerSettings } from '../scripts/package-cf.mjs';
import { signManifestBytes } from '../scripts/release-manifest.mjs';
import {
  buildInheritedBindings,
  deleteCfUpdaterConfig,
  rollbackCfUpdate,
  saveCfUpdaterConfig,
  scheduledCfUpdate,
  setCfAutoUpdate,
  startCfUpdate,
  stepCfUpdate,
  verifyEd25519WebCrypto,
  viewCfUpdateStatus,
} from '../worker/cf-updater.ts';
import type { Env } from '../worker/env.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { exportAll } from '../worker/backup.ts';
import { checkCfUpgradeEligibility, isValidCfAccountId, isValidCfScriptName, parseCfReleaseManifest } from './cf-update.ts';
import { parseRelease } from './version.ts';

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const SCRIPT_NAME = 'calends-test';

function makeEnv(work: string): { env: Env; close: () => void } {
  const db = openD1(join(work, 'ledger.sqlite'));
  const env = {
    DB: db as unknown as D1Database,
    ASSETS: { fetch: () => Promise.resolve(new Response('ok')) } as unknown as Fetcher,
    RUNTIME: 'cloudflare',
    APP_VERSION: '1.95.0',
  } as Env;
  return { env, close: () => db.close() };
}

test('Cloudflare 发布清单解析、资格校验、Account/Script 校验与资产就绪标记', () => {
  assert.equal(isValidCfAccountId(ACCOUNT_ID), true);
  assert.equal(isValidCfAccountId('short'), false);
  assert.equal(isValidCfScriptName('calends-prod'), true);
  assert.equal(isValidCfScriptName('../bad'), false);

  const valid = parseCfReleaseManifest({
    schema: 1,
    version: '1.96.0',
    publishedAt: '2026-12-17T08:00:00Z',
    compatibilityDate: '2026-10-01',
    compatibilityFlags: ['nodejs_compat'],
    worker: { file: 'calends-cf-worker-1.96.0.mjs', sha256: 'a'.repeat(64), size: 1024 },
    assets: {
      packFile: 'calends-cf-assets-1.96.0.bin',
      packSha256: 'b'.repeat(64),
      packSize: 100,
      config: { not_found_handling: 'single-page-application', run_worker_first: true },
      files: {
        '/index.html': { hash: 'c'.repeat(32), sha256: 'd'.repeat(64), size: 50, offset: 0, contentType: 'text/html; charset=utf-8' },
      },
    },
  });
  assert.ok(valid);
  assert.deepEqual(checkCfUpgradeEligibility(valid, '1.95.0'), { ok: true });
  assert.deepEqual(checkCfUpgradeEligibility(valid, '1.96.0'), { ok: false, code: 'already_current' });
  assert.deepEqual(checkCfUpgradeEligibility(valid, '1.97.0'), { ok: false, code: 'downgrade_forbidden' });

  // 越界偏移或非法路径必须拒绝
  assert.equal(
    parseCfReleaseManifest({
      ...valid,
      assets: {
        ...valid.assets,
        files: { '/index.html': { hash: 'c'.repeat(32), sha256: 'd'.repeat(64), size: 101, offset: 0, contentType: 'text/html' } },
      },
    }),
    null,
  );
  assert.equal(
    parseCfReleaseManifest({
      ...valid,
      assets: {
        ...valid.assets,
        files: { '/../evil': { hash: 'c'.repeat(32), sha256: 'd'.repeat(64), size: 10, offset: 0, contentType: 'text/plain' } },
      },
    }),
    null,
  );

  // parseRelease 独立识别 cfManifestReady
  const rel = parseRelease({
    tag_name: 'v1.96.0',
    html_url: 'https://github.com/imetn/calends/releases/tag/v1.96.0',
    assets: [{ name: 'cf-release-manifest.json' }, { name: 'cf-release-manifest.json.sig' }],
  });
  assert.equal(rel?.manifestReady, false);
  assert.equal(rel?.cfManifestReady, true);
});

test('packCfAssets 计算 BLAKE3 32 位哈希、精确切片偏移，且读取 wrangler.jsonc 配置正确', async () => {
  const work = mkdtempSync(join(tmpdir(), 'calends-cf-pack-'));
  try {
    const distDir = join(work, 'dist');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<div id="app">v1.96.0</div>');
    writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("1.96.0");');
    writeFileSync(join(distDir, 'assets', 'app.js.map'), '{"ignored":true}');

    const packPath = join(work, 'calends-cf-assets-1.96.0.bin');
    const packed = await packCfAssets({ distDir, outPackPath: packPath });
    assert.deepEqual(Object.keys(packed.files).sort(), ['/assets/app.js', '/index.html']);

    const packBytes = readFileSync(packPath);
    assert.equal(packBytes.length, packed.packSize);
    for (const [urlPath, entry] of Object.entries(packed.files)) {
      const slice = packBytes.subarray(entry.offset, entry.offset + entry.size);
      assert.equal(entry.hash, cfAssetHash(slice, urlPath));
      assert.equal(entry.sha256, createHash('sha256').update(slice).digest('hex'));
    }

    const wr = readWranglerSettings(new URL('../wrangler.jsonc', import.meta.url));
    assert.match(wr.compatibilityDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(wr.compatibilityFlags.includes('nodejs_compat'));
    assert.equal(wr.assetsConfig.run_worker_first, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Web Crypto Ed25519 验签与绑定继承（保留 D1/R2/Email/Vars，密钥交由 keep_bindings）', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const payload = Buffer.from('{"hello":"calends"}');
  const sig = signManifestBytes(payload, privateKey);

  assert.deepEqual(await verifyEd25519WebCrypto(payload, sig, publicKey), { ok: true });
  assert.equal((await verifyEd25519WebCrypto(Buffer.from('{"hello":"tampered"}'), sig, publicKey)).ok, false);
  assert.equal((await verifyEd25519WebCrypto(payload, sig, '')).ok, false);

  const inherited = buildInheritedBindings([
    { name: 'DB', type: 'd1', id: 'db-uuid' },
    { name: 'FILES', type: 'r2_bucket', bucket_name: 'calends-files' },
    { name: 'SITE_URL', type: 'plain_text', text: 'https://calends.example' },
    { name: 'SETUP_TOKEN', type: 'secret_text' },
    { name: 'ASSETS', type: 'assets' },
  ]);
  assert.deepEqual(inherited.keep_bindings, ['secret_text', 'secret_key']);
  assert.equal(
    inherited.bindings.some((b) => b.name === 'SETUP_TOKEN'),
    false,
    '密钥不能以明文放进 bindings，必须交给 keep_bindings',
  );
  assert.equal(
    inherited.bindings.some((b) => b.name === 'DB' && b.id === 'db-uuid'),
    true,
  );
  assert.equal(
    inherited.bindings.some((b) => b.name === 'FILES' && b.bucket_name === 'calends-files'),
    true,
  );
  assert.equal(
    inherited.bindings.some((b) => b.name === 'ASSETS' && b.type === 'assets'),
    true,
  );
});

test('Cloudflare 全链路分步更新、Range 切片校验、绑定继承、一键回滚、定时自动更新与凭据隔离', async () => {
  const work = mkdtempSync(join(tmpdir(), 'calends-cf-flow-'));
  const { env, close } = makeEnv(work);
  try {
    await ensureMigrated(env);

    // 构造真实签名发行包（v1.96.0）
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const distDir = join(work, 'dist');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<div id="app">1.96.0</div>');
    writeFileSync(join(distDir, 'assets', 'main.js'), 'export default "1.96.0";');
    const packPath = join(work, 'calends-cf-assets-1.96.0.bin');
    const packed = await packCfAssets({ distDir, outPackPath: packPath });
    const packBytes = readFileSync(packPath);
    const workerBytes = Buffer.from('export default { fetch(){ return new Response("1.96.0"); } };');
    const manifestObj = {
      schema: 1,
      version: '1.96.0',
      publishedAt: '2026-12-17T08:00:00Z',
      compatibilityDate: '2026-10-01',
      compatibilityFlags: ['nodejs_compat'],
      worker: {
        file: 'calends-cf-worker-1.96.0.mjs',
        sha256: createHash('sha256').update(workerBytes).digest('hex'),
        size: workerBytes.length,
      },
      assets: {
        packFile: 'calends-cf-assets-1.96.0.bin',
        packSha256: packed.packSha256,
        packSize: packed.packSize,
        config: { not_found_handling: 'single-page-application', run_worker_first: true },
        files: packed.files,
      },
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`);
    const manifestSig = signManifestBytes(manifestBytes, privateKey);

    // 模拟 Cloudflare API 与支持 Range 的 GitHub Releases
    let activeVersionId = 'ver-1950';
    let deployedVersions: string[] = [];
    let uploadedMetadata: Record<string, unknown> | null = null;
    const uploadedAssetHashes: string[] = [];
    const changedHash = packed.files['/index.html'].hash;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const headers = new Headers(init?.headers);

      // GitHub Release 模拟
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v1.96.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/v1.96.0/cf-release-manifest.json')) return new Response(manifestBytes, { status: 200 });
      if (url.endsWith('/v1.96.0/cf-release-manifest.json.sig')) return new Response(manifestSig, { status: 200 });
      if (url.endsWith('/v1.96.0/calends-cf-worker-1.96.0.mjs')) return new Response(workerBytes, { status: 200 });
      if (url.endsWith('/v1.96.0/calends-cf-assets-1.96.0.bin')) {
        const range = headers.get('range');
        assert.ok(range?.startsWith('bytes='), '应通过 HTTP Range 切片拉取变更资源');
        const [start, end] = range.slice(6).split('-').map(Number);
        return new Response(packBytes.subarray(start, end + 1), { status: 206 });
      }

      // Cloudflare API 模拟
      const auth = headers.get('authorization');
      if (url.includes('/workers/assets/upload')) {
        assert.equal(auth, 'Bearer upload-session-jwt');
        const form = init?.body as FormData;
        for (const [k] of form.entries()) uploadedAssetHashes.push(k);
        return Response.json({ success: true, result: { jwt: 'completion-jwt-1960' } });
      }
      if (auth !== 'Bearer scoped-worker-token') {
        return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/deployments`) && method === 'GET') {
        return Response.json({ success: true, result: { deployments: [{ id: 'dep-1', versions: [{ version_id: activeVersionId, percentage: 100 }] }] } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/assets-upload-session`) && method === 'POST') {
        // 仅回传 1 个变更文件（模拟 1,367 个图标里只有 index.html 变动）
        return Response.json({ success: true, result: { jwt: 'upload-session-jwt', buckets: [[changedHash]] } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/versions/${activeVersionId}`) && method === 'GET') {
        return Response.json({
          success: true,
          result: {
            id: activeVersionId,
            resources: {
              bindings: [
                { name: 'DB', type: 'd1', id: 'd1-fictional-id' },
                { name: 'SITE_URL', type: 'plain_text', text: 'https://calends.example' },
                { name: 'SETUP_TOKEN', type: 'secret_text' },
                { name: 'ASSETS', type: 'assets' },
              ],
              script_runtime: { compatibility_date: '2026-10-01', compatibility_flags: ['nodejs_compat'] },
            },
          },
        });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/versions`) && method === 'POST') {
        const form = init?.body as FormData;
        const metaPart = form.get('metadata') as Blob;
        uploadedMetadata = JSON.parse(await metaPart.text());
        return Response.json({ success: true, result: { id: 'ver-1960' } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/deployments`) && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { versions: Array<{ version_id: string }> };
        activeVersionId = body.versions[0].version_id;
        deployedVersions.push(activeVersionId);
        return Response.json({ success: true, result: { id: `dep-${deployedVersions.length}` } });
      }
      return new Response('unexpected url: ' + url, { status: 404 });
    };

    const opts = { releaseUrl: 'https://mock.invalid/releases', cfApiBase: 'https://api.mock.invalid/client/v4', publicKeyPem: publicKey, fetchFn: mockFetch };

    // 1. 未配置时返回 cf_not_configured
    const initial = await viewCfUpdateStatus(env, '1.95.0');
    assert.equal(initial.supported, false);
    assert.equal(initial.reason, 'cf_not_configured');

    // 2. 错误 Token 在保存前实时拦截
    const badSave = await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: 'wrong-token' }, opts);
    assert.equal(badSave.ok, false);

    // 3. 合法单 Worker Token 校验通过并保存，永不回传明文，且不进完整备份
    const saved = await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: 'scoped-worker-token' }, opts);
    assert.equal(saved.ok, true);
    const statusAfterSave = await viewCfUpdateStatus(env, '1.95.0');
    assert.equal(statusAfterSave.supported, true);
    assert.equal(JSON.stringify(statusAfterSave).includes('scoped-worker-token'), false, '状态响应绝不可含明文 Token');
    const backup = await exportAll(env);
    assert.equal(JSON.stringify(backup).includes('scoped-worker-token'), false, '完整备份绝不可含 Cloudflare Token');

    // 4. 分步执行手动一键更新：start -> step(上传变更切片) -> step(建版本+切流)
    const started = await startCfUpdate(env, { targetVersion: '1.96.0', currentVersion: '1.95.0' }, opts);
    assert.equal(started.ok, true);
    assert.equal(started.state.phase, 'downloading');

    const step1 = await stepCfUpdate(env, opts);
    assert.equal(step1.ok, true);
    assert.deepEqual(uploadedAssetHashes, [changedHash]);
    assert.equal(step1.state.phase, 'installing');

    const step2 = await stepCfUpdate(env, opts);
    assert.equal(step2.ok, true);
    assert.equal(step2.done, true);
    assert.equal(step2.state.phase, 'succeeded');
    assert.equal(activeVersionId, 'ver-1960');
    assert.ok(uploadedMetadata);
    assert.deepEqual(uploadedMetadata.keep_bindings, ['secret_text', 'secret_key']);
    assert.equal((uploadedMetadata.assets as { jwt: string }).jwt, 'completion-jwt-1960');

    // 5. 一键回滚切回 ver-1950
    const rb = await rollbackCfUpdate(env, '1.96.0', opts);
    assert.equal(rb.ok, true);
    assert.equal(activeVersionId, 'ver-1950');

    // 6. 开启自动更新后，Cron 触发多步自动升级到 1.96.0
    await setCfAutoUpdate(env, true);
    await scheduledCfUpdate(env, '1.95.0', Date.now(), opts);
    // 第 1 次 tick 执行 start + 等待下一次 tick 推进发布（这里手动推进到完成）
    await scheduledCfUpdate(env, '1.95.0', Date.now() + 15 * 60_000, opts);
    assert.equal(activeVersionId, 'ver-1960');
    const afterAuto = await viewCfUpdateStatus(env, '1.96.0');
    assert.equal(afterAuto.state?.phase, 'succeeded');
    assert.equal(afterAuto.state?.trigger, 'auto');

    // 7. 清除配置后恢复未配置状态
    await deleteCfUpdaterConfig(env);
    assert.equal((await viewCfUpdateStatus(env, '1.96.0')).supported, false);
  } finally {
    close();
    rmSync(work, { recursive: true, force: true });
  }
});
