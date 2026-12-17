/**
 * Cloudflare Workers 应用内更新的共享协议：CF 专用发布清单解析、资产索引校验与配置视图。
 * 纯逻辑模块，不依赖浏览器、Node 或 Cloudflare 运行时 API。
 */
import { isStrictReleaseVersion } from './update.ts';
import { compareVersions, isNewer } from './version.ts';

export const CF_MANIFEST_FILENAME = 'cf-release-manifest.json';
export const CF_MANIFEST_SIG_FILENAME = 'cf-release-manifest.json.sig';

export interface CfAssetEntry {
  /** Cloudflare Static Assets 所需的 32 位十六进制 BLAKE3 哈希 */
  hash: string;
  /** 原始文件字节的 64 位十六进制 SHA-256，供 Worker 原生 Web Crypto 逐块验真 */
  sha256: string;
  /** 文件字节长度 */
  size: number;
  /** 在未压缩 packFile 中的起始字节偏移（配合 HTTP Range 切片拉取） */
  offset: number;
  /** 上传到 Cloudflare Assets 时的 Content-Type */
  contentType: string;
}

export interface CfAssetsConfig {
  html_handling?: string;
  not_found_handling?: string;
  run_worker_first?: boolean;
}

export interface CfReleaseManifest {
  schema: 1;
  version: string;
  publishedAt: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  worker: {
    file: string;
    sha256: string;
    size: number;
  };
  assets: {
    packFile: string;
    packSha256: string;
    packSize: number;
    config: CfAssetsConfig;
    files: Record<string, CfAssetEntry>;
  };
  manualUpgradeRequired?: boolean;
  manualReason?: string;
}

export interface CfUpdaterConfigView {
  configured: boolean;
  accountId: string;
  scriptName: string;
  hasToken: boolean;
  autoUpdate: boolean;
  previousVersionId?: string;
  previousVersion?: string;
  lastAutoCheckAt?: string;
}

export function isValidCfAccountId(input: unknown): input is string {
  return typeof input === 'string' && /^[a-f0-9]{32}$/i.test(input.trim());
}

export function isValidCfScriptName(input: unknown): input is string {
  return typeof input === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(input.trim());
}

export function parseCfReleaseManifest(raw: unknown): CfReleaseManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1) return null;
  if (!isStrictReleaseVersion(m.version)) return null;
  if (typeof m.publishedAt !== 'string' || !m.publishedAt.trim()) return null;
  if (typeof m.compatibilityDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(m.compatibilityDate)) return null;
  if (!Array.isArray(m.compatibilityFlags) || !m.compatibilityFlags.every((f) => typeof f === 'string' && /^[a-z0-9_+-]+$/i.test(f))) return null;

  if (!m.worker || typeof m.worker !== 'object') return null;
  const w = m.worker as Record<string, unknown>;
  const expectedWorkerFile = `calends-cf-worker-${m.version}.mjs`;
  if (w.file !== expectedWorkerFile) return null;
  if (typeof w.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(w.sha256)) return null;
  if (typeof w.size !== 'number' || !Number.isInteger(w.size) || w.size <= 0) return null;

  if (!m.assets || typeof m.assets !== 'object') return null;
  const a = m.assets as Record<string, unknown>;
  const expectedPackFile = `calends-cf-assets-${m.version}.bin`;
  if (a.packFile !== expectedPackFile) return null;
  if (typeof a.packSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.packSha256)) return null;
  if (typeof a.packSize !== 'number' || !Number.isInteger(a.packSize) || a.packSize < 0) return null;
  if (!a.config || typeof a.config !== 'object') return null;
  const cfgRaw = a.config as Record<string, unknown>;
  const config: CfAssetsConfig = {};
  if (cfgRaw.html_handling !== undefined) {
    if (typeof cfgRaw.html_handling !== 'string') return null;
    config.html_handling = cfgRaw.html_handling;
  }
  if (cfgRaw.not_found_handling !== undefined) {
    if (typeof cfgRaw.not_found_handling !== 'string') return null;
    config.not_found_handling = cfgRaw.not_found_handling;
  }
  if (cfgRaw.run_worker_first !== undefined) {
    if (typeof cfgRaw.run_worker_first !== 'boolean') return null;
    config.run_worker_first = cfgRaw.run_worker_first;
  }

  if (!a.files || typeof a.files !== 'object' || Array.isArray(a.files)) return null;
  const files: Record<string, CfAssetEntry> = {};
  for (const [path, entryRaw] of Object.entries(a.files as Record<string, unknown>)) {
    if (!path.startsWith('/') || path.includes('..') || path.includes('\\')) return null;
    if (!entryRaw || typeof entryRaw !== 'object') return null;
    const e = entryRaw as Record<string, unknown>;
    if (typeof e.hash !== 'string' || !/^[a-f0-9]{32}$/.test(e.hash)) return null;
    if (typeof e.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.sha256)) return null;
    if (typeof e.size !== 'number' || !Number.isInteger(e.size) || e.size < 0) return null;
    if (typeof e.offset !== 'number' || !Number.isInteger(e.offset) || e.offset < 0 || e.offset + e.size > a.packSize) return null;
    if (typeof e.contentType !== 'string' || !e.contentType.trim()) return null;
    files[path] = { hash: e.hash, sha256: e.sha256, size: e.size, offset: e.offset, contentType: e.contentType };
  }

  const out: CfReleaseManifest = {
    schema: 1,
    version: m.version,
    publishedAt: m.publishedAt,
    compatibilityDate: m.compatibilityDate,
    compatibilityFlags: [...m.compatibilityFlags],
    worker: { file: expectedWorkerFile, sha256: w.sha256, size: w.size },
    assets: { packFile: expectedPackFile, packSha256: a.packSha256, packSize: a.packSize, config, files },
  };
  if (m.manualUpgradeRequired !== undefined) {
    if (typeof m.manualUpgradeRequired !== 'boolean') return null;
    out.manualUpgradeRequired = m.manualUpgradeRequired;
  }
  if (m.manualReason !== undefined) {
    if (typeof m.manualReason !== 'string') return null;
    out.manualReason = m.manualReason.slice(0, 500);
  }
  return out;
}

export function checkCfUpgradeEligibility(
  manifest: CfReleaseManifest,
  currentVersion: string,
): { ok: true } | { ok: false; code: 'already_current' | 'downgrade_forbidden' | 'manual_upgrade_required' } {
  const cmp = compareVersions(manifest.version, currentVersion);
  if (cmp === 0) return { ok: false, code: 'already_current' };
  if (cmp === null || !isNewer(manifest.version, currentVersion)) return { ok: false, code: 'downgrade_forbidden' };
  if (manifest.manualUpgradeRequired) return { ok: false, code: 'manual_upgrade_required' };
  return { ok: true };
}
