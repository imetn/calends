#!/usr/bin/env node
// 打 Cloudflare Workers 应用内更新专用发布包：
// 1) calends-cf-worker-<ver>.mjs：wrangler deploy --dry-run --minify 产出的单文件 Worker 包
// 2) calends-cf-assets-<ver>.bin：dist/ 全部静态资源的未压缩拼接包（供 Worker 通过 HTTP Range 切片直传变化文件）
// 3) cf-release-manifest.json：包含 Worker SHA-256、全部静态资源的 Cloudflare BLAKE3 32位哈希、SHA-256、偏移量与 MIME 类型
// 用法：node scripts/package-cf.mjs [repoDir]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash as blake3Hash } from 'blake3-wasm';
import { parseCfReleaseManifest } from '../shared/cf-update.ts';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export function contentTypeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/** 与 Wrangler hashFile 完全一致：blake3(base64(bytes) + extWithoutDot).slice(0, 32) */
export function cfAssetHash(bytes, filePath) {
  const ext = extname(filePath).slice(1);
  return Buffer.from(blake3Hash(Buffer.from(bytes).toString('base64') + ext))
    .toString('hex')
    .slice(0, 32);
}

/** 从带注释的 wrangler.jsonc 中提取 compatibility_date、compatibility_flags 与 assets 配置 */
export function readWranglerSettings(wranglerPath) {
  const raw = readFileSync(wranglerPath, 'utf8');
  // 去掉 // 单行注释与 /* */ 块注释以及尾随逗号
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1');
  const parsed = JSON.parse(stripped);
  const assets = parsed.assets ?? {};
  const config = {};
  if (typeof assets.html_handling === 'string') config.html_handling = assets.html_handling;
  if (typeof assets.not_found_handling === 'string') config.not_found_handling = assets.not_found_handling;
  if (typeof assets.run_worker_first === 'boolean') config.run_worker_first = assets.run_worker_first;
  return {
    compatibilityDate: String(parsed.compatibility_date || '2026-10-01'),
    compatibilityFlags: Array.isArray(parsed.compatibility_flags) ? parsed.compatibility_flags.map(String) : ['nodejs_compat'],
    assetsConfig: config,
  };
}

function listFilesSorted(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesSorted(full, base));
    else if (entry.isFile()) {
      const rel = relative(base, full).split('\\').join('/');
      // 跳过 sourcemap 或系统隐藏文件，与 Cloudflare Assets 上传一致
      if (rel.endsWith('.map') || entry.name === '.DS_Store') continue;
      out.push({ full, urlPath: `/${posix.normalize(rel)}` });
    }
  }
  return out.sort((a, b) => a.urlPath.localeCompare(b.urlPath));
}

/** 打包 dist/ 为未压缩 .bin 并生成资产索引（支持直接单测） */
export async function packCfAssets({ distDir, outPackPath }) {
  const entries = listFilesSorted(distDir);
  const files = {};
  const packSha = createHash('sha256');
  const ws = createWriteStream(outPackPath);
  let offset = 0;

  try {
    for (const { full, urlPath } of entries) {
      const bytes = readFileSync(full);
      const size = bytes.length;
      const hash = cfAssetHash(bytes, urlPath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const contentType = contentTypeForPath(urlPath);
      files[urlPath] = { hash, sha256, size, offset, contentType };
      packSha.update(bytes);
      if (!ws.write(bytes)) {
        await new Promise((resolve) => ws.once('drain', resolve));
      }
      offset += size;
    }
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.end(resolve);
    });
  } catch (err) {
    ws.destroy();
    throw err;
  }

  return {
    packSha256: packSha.digest('hex'),
    packSize: offset,
    files,
  };
}

async function main() {
  const repo = process.argv[2] ?? process.cwd();
  if (existsSync(join(repo, 'local'))) {
    console.error('local/ exists: run this from a clean checkout so personal files stay out of the Cloudflare release bundle');
    process.exit(1);
  }
  for (const k of ['BASE_PATH', 'CALENDS_LOCAL']) {
    if (process.env[k]) {
      console.error(`${k} is set: unset it so the Cloudflare release bundle matches the published root-path build`);
      process.exit(1);
    }
  }

  const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const distDir = join(repo, 'dist');
  if (!existsSync(join(distDir, 'index.html'))) {
    console.error('dist/index.html missing: run npm run build first');
    process.exit(1);
  }

  const outDir = join(repo, 'build', 'release');
  mkdirSync(outDir, { recursive: true });

  // 1. 使用 Wrangler 真实打包（与 wrangler deploy 一致的 workerd + nodejs_compat 产物）
  const tmpOut = mkdtempSync(join(tmpdir(), 'calends-cf-bundle-'));
  let workerBytes;
  try {
    const res = spawnSync('npx', ['wrangler', 'deploy', '--config', join(repo, 'wrangler.jsonc'), '--dry-run', '--minify', '--outdir', tmpOut], {
      cwd: repo,
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      console.error(res.stderr || res.stdout || 'wrangler dry-run bundle failed');
      process.exit(res.status ?? 1);
    }
    const bundled = join(tmpOut, 'index.js');
    if (!existsSync(bundled)) {
      console.error(`expected ${bundled} from wrangler dry-run`);
      process.exit(1);
    }
    workerBytes = readFileSync(bundled);
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }

  const workerFile = `calends-cf-worker-${version}.mjs`;
  const workerPath = join(outDir, workerFile);
  writeFileSync(workerPath, workerBytes);
  const workerSha256 = createHash('sha256').update(workerBytes).digest('hex');

  // 2. 打包静态资源为未压缩 .bin + 索引
  const packFile = `calends-cf-assets-${version}.bin`;
  const packPath = join(outDir, packFile);
  const packed = await packCfAssets({ distDir, outPackPath: packPath });

  // 3. 写出 cf-release-manifest.json 并做 schema 校验
  const wr = readWranglerSettings(join(repo, 'wrangler.jsonc'));
  const manifest = parseCfReleaseManifest({
    schema: 1,
    version,
    publishedAt: new Date().toISOString(),
    compatibilityDate: wr.compatibilityDate,
    compatibilityFlags: wr.compatibilityFlags,
    worker: { file: workerFile, sha256: workerSha256, size: statSync(workerPath).size },
    assets: {
      packFile,
      packSha256: packed.packSha256,
      packSize: packed.packSize,
      config: wr.assetsConfig,
      files: packed.files,
    },
  });
  if (!manifest) {
    console.error('Generated cf-release-manifest.json failed schema validation');
    process.exit(1);
  }
  const manifestPath = join(outDir, 'cf-release-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `packaged CF bundle v${version}: worker=${(workerBytes.length / 1024 / 1024).toFixed(2)} MiB, assets=${Object.keys(packed.files).length} files (${(packed.packSize / 1024 / 1024).toFixed(2)} MiB)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
