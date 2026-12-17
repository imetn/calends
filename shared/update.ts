/**
 * 自托管应用内更新的共享协议：发布清单校验、任务状态结构与自动更新策略。
 * 纯逻辑模块，不依赖浏览器或 Node API，供前端、Worker 与独立更新器共用。
 */
import type { CfUpdaterConfigView } from './cf-update.ts';
import { compareVersions, isNewer, parseVersion, RELEASE_REPO } from './version.ts';

export const MANIFEST_FILENAME = 'release-manifest.json';
export const MANIFEST_SIG_FILENAME = 'release-manifest.json.sig';

export interface ReleaseManifest {
  schema: 1;
  version: string;
  publishedAt: string;
  tarball: {
    file: string;
    sha256: string;
    size: number;
  };
  node: {
    min: string;
  };
  minRollbackVersion?: string;
  manualUpgradeRequired?: boolean;
  manualReason?: string;
}

export type UpdatePhase =
  | 'idle'
  | 'queued'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'stopping'
  | 'backing_up'
  | 'installing'
  | 'starting'
  | 'verifying_health'
  | 'succeeded'
  | 'rolled_back'
  | 'failed';

export type UpdateTrigger = 'manual' | 'auto';

export interface UpdateStateRecord {
  schema: 1;
  phase: UpdatePhase;
  requestId?: string;
  trigger?: UpdateTrigger;
  fromVersion?: string;
  targetVersion?: string;
  startedAt?: string;
  updatedAt: string;
  finishedAt?: string;
  backupPath?: string;
  writableSince?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface UpdatePolicy {
  schema: 1;
  autoUpdate: boolean;
  updatedAt?: string;
}

export type UpdateUnavailableReason = 'unsupported_runtime' | 'updater_not_installed' | 'base_path_unsupported' | 'cf_not_configured';

export interface UpdateStatusResponse {
  supported: boolean;
  runtime: string;
  version: string;
  autoUpdate: boolean;
  state: UpdateStateRecord | null;
  reason?: UpdateUnavailableReason;
  /** Cloudflare 直更配置与回滚信息（仅 runtime === 'cloudflare' 时附带，不含明文 Token） */
  cf?: CfUpdaterConfigView;
  /** 存在正在分步推进中的 Cloudflare 更新会话时为 true，前端据此继续调用 /api/update/step */
  stepPending?: boolean;
}

export const ACTIVE_UPDATE_PHASES = new Set<UpdatePhase>([
  'queued',
  'checking',
  'downloading',
  'verifying',
  'stopping',
  'backing_up',
  'installing',
  'starting',
  'verifying_health',
]);

/** 已停服或尚未完成探活（仍可能触发账本回滚）的阶段：此时必须拒绝账本写入，避免已确认的修改在回滚时丢失 */
export const WRITE_BLOCKING_PHASES = new Set<UpdatePhase>(['stopping', 'backing_up', 'installing', 'starting', 'verifying_health']);

const ALL_PHASES = new Set<UpdatePhase>([...ACTIVE_UPDATE_PHASES, 'idle', 'succeeded', 'rolled_back', 'failed']);

/** 只接受严格的稳定版本号 x.y.z（不含 v 前缀、预发布后缀或构建元数据） */
export function isStrictReleaseVersion(input: unknown): input is string {
  if (typeof input !== 'string') return false;
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(input)) return false;
  const v = parseVersion(input);
  return !!v && v.pre.length === 0;
}

export function isUpdateActive(phase: UpdatePhase | undefined | null): boolean {
  return !!phase && ACTIVE_UPDATE_PHASES.has(phase);
}

export function isUpdateWriteBlocked(phase: UpdatePhase | undefined | null): boolean {
  return !!phase && WRITE_BLOCKING_PHASES.has(phase);
}

/** 构造官方 GitHub Release 资产下载地址；版本号必须先通过严格校验 */
export function releaseAssetUrl(version: string, file: string, baseUrl = `https://github.com/${RELEASE_REPO}/releases`): string {
  if (!isStrictReleaseVersion(version)) throw new Error(`invalid release version: ${version}`);
  if (!/^[a-zA-Z0-9._-]+$/.test(file) || file.includes('..')) throw new Error(`invalid release asset: ${file}`);
  return `${baseUrl.replace(/\/+$/, '')}/download/v${version}/${file}`;
}

export function parseReleaseManifest(raw: unknown): ReleaseManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1) return null;
  if (!isStrictReleaseVersion(m.version)) return null;
  if (typeof m.publishedAt !== 'string' || !m.publishedAt.trim()) return null;
  if (!m.tarball || typeof m.tarball !== 'object') return null;
  const tb = m.tarball as Record<string, unknown>;
  const expectedFile = `calends-${m.version}.tar.gz`;
  if (tb.file !== expectedFile) return null;
  if (typeof tb.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(tb.sha256)) return null;
  if (typeof tb.size !== 'number' || !Number.isInteger(tb.size) || tb.size <= 0) return null;
  if (!m.node || typeof m.node !== 'object') return null;
  const node = m.node as Record<string, unknown>;
  if (!isStrictReleaseVersion(node.min)) return null;

  const out: ReleaseManifest = {
    schema: 1,
    version: m.version,
    publishedAt: m.publishedAt,
    tarball: { file: expectedFile, sha256: tb.sha256, size: tb.size },
    node: { min: node.min },
  };
  if (m.minRollbackVersion !== undefined) {
    if (!isStrictReleaseVersion(m.minRollbackVersion)) return null;
    out.minRollbackVersion = m.minRollbackVersion;
  }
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

export function parseUpdateState(raw: unknown): UpdateStateRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) return null;
  if (typeof r.phase !== 'string' || !ALL_PHASES.has(r.phase as UpdatePhase)) return null;
  if (typeof r.updatedAt !== 'string' || !r.updatedAt) return null;
  const out: UpdateStateRecord = { schema: 1, phase: r.phase as UpdatePhase, updatedAt: r.updatedAt };
  if (typeof r.requestId === 'string' && r.requestId.length <= 128) out.requestId = r.requestId;
  if (r.trigger === 'manual' || r.trigger === 'auto') out.trigger = r.trigger;
  if (typeof r.fromVersion === 'string' && r.fromVersion.length <= 64) out.fromVersion = r.fromVersion;
  if (typeof r.targetVersion === 'string' && r.targetVersion.length <= 64) out.targetVersion = r.targetVersion;
  if (typeof r.startedAt === 'string') out.startedAt = r.startedAt;
  if (typeof r.finishedAt === 'string') out.finishedAt = r.finishedAt;
  if (typeof r.backupPath === 'string' && r.backupPath.length <= 512) out.backupPath = r.backupPath;
  if (typeof r.writableSince === 'string') out.writableSince = r.writableSince;
  if (typeof r.errorCode === 'string' && r.errorCode.length <= 128) out.errorCode = r.errorCode;
  if (typeof r.errorMessage === 'string') out.errorMessage = r.errorMessage.slice(0, 500);
  return out;
}

export function parseUpdatePolicy(raw: unknown): UpdatePolicy | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || typeof r.autoUpdate !== 'boolean') return null;
  const out: UpdatePolicy = { schema: 1, autoUpdate: r.autoUpdate };
  if (typeof r.updatedAt === 'string') out.updatedAt = r.updatedAt;
  return out;
}

/** 校验某个发布清单是否允许从当前版本/Node 版本直接升级（禁止降级、拦截破坏性手动升级与旧 Node） */
export function checkUpgradeEligibility(
  manifest: ReleaseManifest,
  currentVersion: string,
  nodeVersion?: string,
): { ok: true } | { ok: false; code: 'already_current' | 'downgrade_forbidden' | 'manual_upgrade_required' | 'node_too_old' } {
  const cmp = compareVersions(manifest.version, currentVersion);
  if (cmp === 0) return { ok: false, code: 'already_current' };
  if (cmp === null || !isNewer(manifest.version, currentVersion)) return { ok: false, code: 'downgrade_forbidden' };
  if (manifest.manualUpgradeRequired) return { ok: false, code: 'manual_upgrade_required' };
  if (nodeVersion) {
    const cleanNode = nodeVersion.replace(/^v/, '');
    const nodeCmp = compareVersions(cleanNode, manifest.node.min);
    if (nodeCmp === null || nodeCmp < 0) return { ok: false, code: 'node_too_old' };
  }
  return { ok: true };
}
