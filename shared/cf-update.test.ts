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

    // 5. 若外部通过 Wrangler 部署了其他版本，回滚必须拒绝（409），不覆盖外部改动
    activeVersionId = 'ver-external';
    const rbRefused = await rollbackCfUpdate(env, '1.96.0', opts);
    assert.equal(rbRefused.ok, false);
    assert.equal(rbRefused.status, 409);

    // 6. 恢复线上版本为 ver-1960 后，一键回滚切回 ver-1950，并写入 skippedVersion 防止自动更新重新装回
    activeVersionId = 'ver-1960';
    const rb = await rollbackCfUpdate(env, '1.96.0', opts);
    assert.equal(rb.ok, true);
    assert.equal(activeVersionId, 'ver-1950');
    assert.equal((await viewCfUpdateStatus(env, '1.95.0')).cf?.previousVersionId, undefined);

    // 7. 开启自动更新后，已回滚的 1.96.0 不会被自动更新重新装回（即便已超过 6 小时）
    await setCfAutoUpdate(env, true);
    const tSkip = Date.UTC(2026, 11, 17, 12, 0, 0);
    await scheduledCfUpdate(env, '1.95.0', tSkip, opts);
    assert.equal(activeVersionId, 'ver-1950', '已回滚的 1.96.0 不能在 6 小时后被自动更新撤销回滚');

    // 8. 先在设置页存入明文令牌，随后配置 Worker Secret CF_UPDATE_API_TOKEN：读取状态时自动清空 D1 残留令牌，且新保存绝不落盘
    const rawBefore = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind('cf_updater_config').first<{ value: string }>();
    assert.equal(rawBefore?.value.includes('scoped-worker-token'), true);
    env.CF_UPDATE_API_TOKEN = 'scoped-worker-token';
    await viewCfUpdateStatus(env, '1.95.0', tSkip);
    const rawScrubbed = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind('cf_updater_config').first<{ value: string }>();
    assert.equal(rawScrubbed?.value.includes('scoped-worker-token'), false, '配置 Secret 后应主动清理 D1 中残留的旧明文令牌');

    await deleteCfUpdaterConfig(env);
    assert.equal((await viewCfUpdateStatus(env, '1.96.0')).supported, false);
    const savedEnv = await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: '', autoUpdate: true }, opts);
    assert.equal(savedEnv.ok, true);
    const rawKv = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind('cf_updater_config').first<{ value: string }>();
    assert.ok(rawKv);
    assert.equal(rawKv.value.includes('scoped-worker-token'), false, '配置了 CF_UPDATE_API_TOKEN Secret 时绝不可把令牌写入 D1');

    // 验证默认 GitHub 路径走 github.com/imetn/calends/releases/latest 跳转（不消耗 api.github.com 60次/小时限额）
    let hitReleasesLatest = false;
    const defaultGhFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url.includes('api.github.com'), false, 'Cron 自动检查不得请求未认证的 api.github.com');
      if (url === 'https://github.com/imetn/calends/releases/latest') {
        hitReleasesLatest = true;
        const r = new Response('', { status: 200 });
        Object.defineProperty(r, 'url', { value: 'https://github.com/imetn/calends/releases/tag/v1.96.0' });
        return r;
      }
      return mockFetch(input, init);
    };
    await scheduledCfUpdate(env, '1.95.0', tSkip + 7 * 3600_000, { cfApiBase: opts.cfApiBase, publicKeyPem: publicKey, fetchFn: defaultGhFetch });
    assert.equal(hitReleasesLatest, true);
    assert.equal(activeVersionId, 'ver-1960');
    const afterAuto = await viewCfUpdateStatus(env, '1.96.0', tSkip + 7 * 3600_000);
    assert.equal(afterAuto.state?.phase, 'succeeded');
    assert.equal(afterAuto.state?.trigger, 'auto');

    // 9. 清除配置后恢复未配置状态
    await deleteCfUpdaterConfig(env);
    assert.equal((await viewCfUpdateStatus(env, '1.96.0')).supported, false);
  } finally {
    close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('Cloudflare 自动更新：超过 30 个变更资产在会话过期前完成，且部署期间删除/修改配置不被旧快照覆盖', async () => {
  const work = mkdtempSync(join(tmpdir(), 'calends-cf-reg-'));
  const { env, close } = makeEnv(work);
  try {
    await ensureMigrated(env);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const distDir = join(work, 'dist');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<div id="app">1.96.0</div>');
    // 构造 35 个差异资源（超过单次 10 文件、3 个 15 分钟 tick 的旧极限）
    for (let i = 0; i < 35; i++) {
      writeFileSync(join(distDir, 'assets', `chunk-${String(i).padStart(2, '0')}.js`), `export const n = ${i};`);
    }
    const packPath = join(work, 'calends-cf-assets-1.96.0.bin');
    const packed = await packCfAssets({ distDir, outPackPath: packPath });
    const packBytes = readFileSync(packPath);
    const workerBytes = Buffer.from('export default { fetch(){ return new Response("1.96.0"); } };');
    const allHashes = Object.values(packed.files).map((f) => f.hash);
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

    let activeVersionId = 'ver-1950';
    let validToken = 'tok-v1';
    const uploadedSet = new Set<string>();
    let onDeployInFlight: (() => Promise<void>) | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const headers = new Headers(init?.headers);

      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v1.96.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/v1.96.0/cf-release-manifest.json')) return new Response(manifestBytes, { status: 200 });
      if (url.endsWith('/v1.96.0/cf-release-manifest.json.sig')) return new Response(manifestSig, { status: 200 });
      if (url.endsWith('/v1.96.0/calends-cf-worker-1.96.0.mjs')) return new Response(workerBytes, { status: 200 });
      if (url.endsWith('/v1.96.0/calends-cf-assets-1.96.0.bin')) {
        const range = headers.get('range');
        assert.ok(range?.startsWith('bytes='));
        const [start, end] = range.slice(6).split('-').map(Number);
        return new Response(packBytes.subarray(start, end + 1), { status: 206 });
      }
      if (url.includes('/workers/assets/upload')) {
        const form = init?.body as FormData;
        for (const [k] of form.entries()) uploadedSet.add(k);
        const allDone = allHashes.every((h) => uploadedSet.has(h));
        return Response.json({ success: true, result: allDone ? { jwt: 'completion-jwt-35' } : {} });
      }
      if (headers.get('authorization') !== `Bearer ${validToken}`) {
        return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/deployments`) && method === 'GET') {
        return Response.json({ success: true, result: { deployments: [{ id: 'dep-1', versions: [{ version_id: activeVersionId, percentage: 100 }] }] } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/assets-upload-session`) && method === 'POST') {
        const missing = allHashes.filter((h) => !uploadedSet.has(h));
        return Response.json({ success: true, result: { jwt: 'upload-jwt-35', buckets: missing.length ? [missing] : [] } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/versions/${activeVersionId}`) && method === 'GET') {
        return Response.json({
          success: true,
          result: {
            id: activeVersionId,
            resources: {
              bindings: [
                { name: 'DB', type: 'd1', id: 'db-1' },
                { name: 'ASSETS', type: 'assets' },
              ],
            },
          },
        });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/versions`) && method === 'POST') {
        return Response.json({ success: true, result: { id: 'ver-1960' } });
      }
      if (url.endsWith(`/scripts/${SCRIPT_NAME}/deployments`) && method === 'POST') {
        if (onDeployInFlight) {
          const hook = onDeployInFlight;
          onDeployInFlight = null;
          await hook();
        }
        const body = JSON.parse(String(init?.body)) as { versions: Array<{ version_id: string }> };
        activeVersionId = body.versions[0].version_id;
        return Response.json({ success: true, result: { id: 'dep-2' } });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 404 });
    };

    const opts = { releaseUrl: 'https://mock.invalid/releases', cfApiBase: 'https://api.mock.invalid/client/v4', publicKeyPem: publicKey, fetchFn: mockFetch };
    await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: validToken, autoUpdate: true }, opts);

    // 回归 0：刚发版但清单还在构建（404）时，60 分钟宽限期内不写失败状态也不消耗冷却；超过 60 分钟则进入正常 6 小时冷却避免无限重试
    const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
    let manifestReadyNow = false;
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v1.96.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (!manifestReadyNow && url.endsWith('/v1.96.0/cf-release-manifest.json')) {
        return new Response('not found', { status: 404 });
      }
      return mockFetch(input, init);
    };
    const gatedOpts = { ...opts, fetchFn: gatedFetch };
    await scheduledCfUpdate(env, '1.95.0', t0, gatedOpts);
    const after404 = await viewCfUpdateStatus(env, '1.95.0', t0);
    assert.equal(after404.state, null, '清单 404 不应覆盖成 failed 状态');
    assert.equal(after404.cf?.lastAutoCheckAt, undefined, '清单 404 在 60 分钟宽限期内不应消耗 6 小时冷却');
    // 超过 60 分钟清单仍 404：应记入 lastAutoCheckAt 避免每 15 分钟无限重试
    await scheduledCfUpdate(env, '1.95.0', t0 + 61 * 60_000, gatedOpts);
    const afterGrace = await viewCfUpdateStatus(env, '1.95.0', t0 + 61 * 60_000);
    assert.ok(afterGrace.cf?.lastAutoCheckAt, '超过 60 分钟宽限后应记入冷却时间');

    // 回归 1：冷却结束后清单就绪，36 个变更资产按 Free Plan 6 文件/步 在 3 次 Cron tick（30 分钟）内完成，远低于 50 分钟会话有效期
    manifestReadyNow = true;
    const tReady = t0 + 8 * 3600_000;
    await scheduledCfUpdate(env, '1.95.0', tReady, gatedOpts);
    assert.equal(uploadedSet.size, 12, '首轮 Cron 启动后应推进 2 批共 12 个资源');
    await scheduledCfUpdate(env, '1.95.0', tReady + 15 * 60_000, gatedOpts);
    assert.equal(uploadedSet.size, 30, '第二轮 Cron 应推进 3 批共 30 个资源');
    await scheduledCfUpdate(env, '1.95.0', tReady + 30 * 60_000, gatedOpts);
    assert.equal(uploadedSet.size, allHashes.length);
    assert.equal(activeVersionId, 'ver-1960');
    assert.equal((await viewCfUpdateStatus(env, '1.96.0', tReady + 30 * 60_000)).state?.phase, 'succeeded');

    // 回归 1.5：并发调用 stepCfUpdate 必须由租约互斥拦截（返回 409），绝不重复切流或覆盖结果
    activeVersionId = 'ver-1950';
    const startedConcurrent = await startCfUpdate(env, { targetVersion: '1.96.0', currentVersion: '1.95.0' }, { ...opts, nowMs: tReady + 35 * 60_000 });
    assert.equal(startedConcurrent.ok, true);
    let concurrentStatus = 0;
    onDeployInFlight = async () => {
      const r2 = await stepCfUpdate(env, { ...opts, nowMs: tReady + 35 * 60_000 });
      assert.equal(r2.ok, false);
      concurrentStatus = r2.status;
    };
    const r1 = await stepCfUpdate(env, { ...opts, nowMs: tReady + 35 * 60_000 });
    assert.equal(r1.ok, true);
    assert.equal(concurrentStatus, 409, '并发步进应收到 409 互斥拒绝');

    // 回归 2：最终切流请求在途时，用户并发关闭自动更新并轮换令牌，部署完成后新设置与新令牌必须保留
    activeVersionId = 'ver-1950';
    const started1 = await startCfUpdate(env, { targetVersion: '1.96.0', currentVersion: '1.95.0' }, { ...opts, nowMs: tReady + 40 * 60_000 });
    assert.equal(started1.ok, true);
    onDeployInFlight = async () => {
      validToken = 'tok-v2';
      await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: 'tok-v2', autoUpdate: false }, opts);
    };
    const deployed1 = await stepCfUpdate(env, { ...opts, nowMs: tReady + 40 * 60_000 });
    assert.equal(deployed1.ok, true);
    const afterModify = await viewCfUpdateStatus(env, '1.96.0', tReady + 40 * 60_000);
    assert.equal(afterModify.autoUpdate, false, '部署期间关闭的自动更新不能被旧快照恢复为 true');
    assert.equal(afterModify.cf?.previousVersionId, 'ver-1950', '同一 Worker 的回滚元数据仍应写入');
    // 验证存储的新令牌未退回旧令牌（回滚请求使用 tok-v2 才能通过鉴权）
    const rbCheck = await rollbackCfUpdate(env, '1.96.0', opts);
    assert.equal(rbCheck.ok, true);

    // 回归 3：最终切流请求在途时，用户清除了配置，部署完成后绝不能复活已删除凭据与自动更新开关
    activeVersionId = 'ver-1950';
    await setCfAutoUpdate(env, true);
    const started2 = await startCfUpdate(env, { targetVersion: '1.96.0', currentVersion: '1.95.0' }, { ...opts, nowMs: tReady + 45 * 60_000 });
    assert.equal(started2.ok, true);
    onDeployInFlight = async () => {
      await deleteCfUpdaterConfig(env);
    };
    const deployed2 = await stepCfUpdate(env, { ...opts, nowMs: tReady + 45 * 60_000 });
    assert.equal(deployed2.ok, true);
    const afterDelete = await viewCfUpdateStatus(env, '1.96.0', tReady + 45 * 60_000);
    assert.equal(afterDelete.supported, false);
    assert.equal(afterDelete.reason, 'cf_not_configured');
    assert.equal(afterDelete.autoUpdate, false);
    assert.equal(afterDelete.cf?.hasToken, false);
    assert.equal(afterDelete.state, null);

    // 回归 3.5：自动会话续期遇到永久错误（如令牌被吊销返回 403）必须立刻落盘 failed，不能在后续 tick 无限重试
    await saveCfUpdaterConfig(env, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, token: validToken, autoUpdate: true }, opts);
    uploadedSet.clear();
    const tRenewStart = tReady + 60 * 60_000;
    const startedRenew = await startCfUpdate(env, { targetVersion: '1.96.0', currentVersion: '1.95.0', trigger: 'auto' }, { ...opts, nowMs: tRenewStart });
    assert.equal(startedRenew.ok, true);
    // 46 分钟后触发续期，同时模拟令牌已被吊销（CF 返回 403）
    validToken = 'revoked-token';
    await scheduledCfUpdate(env, '1.95.0', tRenewStart + 46 * 60_000, opts);
    const afterRevokedRenew = await viewCfUpdateStatus(env, '1.95.0', tRenewStart + 46 * 60_000);
    assert.equal(afterRevokedRenew.state?.phase, 'failed', '续期遇到 403 永久错误应立刻转为 failed');
    assert.equal(afterRevokedRenew.stepPending, false, '转为 failed 后不得保留活跃会话继续无限重试');

    // 回归 4：前端 Settings.tsx 重开弹窗时自动续传 Cloudflare 未完成会话、遇到 409 短等重试并在出错时对账服务端状态
    const settingsSrc = readFileSync(new URL('../app/src/views/Settings.tsx', import.meta.url), 'utf8');
    assert.match(settingsSrc, /if \(!info\?\.supported \|\| !isCloudflare \|\| !info\.stepPending/);
    assert.match(settingsSrc, /const reconcileUpdateStatus = async/);
    assert.match(settingsSrc, /status === 409/);
  } finally {
    close();
    rmSync(work, { recursive: true, force: true });
  }
});
