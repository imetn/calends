// 插件数据的备份与恢复：没有任何插件数据时完整备份保持 v4、不出现 plugins 段（与 v1.101.0 逐字节相同）；
// 有插件数据时升到 v6，带上已装插件（清单与配置）、扩展数据、kv、未删除的集合记录与当前主题。资源内容、回滚槽位与用量账本不进备份，
// 恢复到资源不全的部署时插件标成 missing_assets 并停用，不会半残地跑起来。密钥只在用户勾选时随加密自动备份走。
import {
  COLLECTION_ID_RE,
  PLUGIN_ID_RE,
  PLUGIN_RECORD_ID_RE,
  isLocalId,
  sanitizeValue,
  validateCapabilities,
  validateCollections,
  validateJsonSchema,
  validatePluginManifest,
  type Issue,
  type PluginCapabilities,
  type PluginManifest,
} from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { isOfficialBundle, officialBundle } from './catalog.ts';
import {
  PLUGIN_RECORD_MAX_BYTES,
  PLUGIN_RECORD_MAX_ROWS,
  RECORD_MAX_BYTES,
  TOTAL_RECORD_MAX_BYTES,
  TOTAL_RECORD_MAX_ROWS,
  indexValuesLenient,
  isRecordVersion,
} from './records.ts';
import { DATA_REV_KEY, OUTBOX_REV_KEY, REV_KEY, THEME_KEY, getPluginRev, pluginSchemaStmts, stillWithoutSchemaStmt } from './schema.ts';
import {
  ENTITY_MAX_BYTES,
  HOST_CONFIG_KEYS,
  KV_PLUGIN_MAX_BYTES,
  KV_VALUE_MAX_BYTES,
  OWNED_TABLES,
  PluginAssetStore,
  SECRET_KEY_RE,
  SECRET_MAX,
  bumpPluginDataRevStmt,
  bumpPluginRevStmt,
  effectiveConfig,
  forgetRegistry,
  isValidSecretValue,
  manifestValid,
  webhookFieldKeys,
  withoutHostGrants,
  pluginFromRow,
  pluginRowsStmt,
  asSourceType,
  type ActiveTheme,
  type InstalledPlugin,
  type PluginRow,
  type PluginStatus,
} from './store.ts';

export interface BackupPlugins {
  installed: Array<Omit<InstalledPlugin, 'sourceType' | 'etag'> & { sourceType: string }>;
  entities: Array<{
    pluginId: string;
    entityType: string;
    entityId: string;
    version: number;
    schemaVer: number;
    data: Record<string, unknown>;
    updatedAt: string;
  }>;
  kv: Array<{ pluginId: string; key: string; value: unknown; updatedAt: string }>;
  /** 未删除的集合记录；没有记录时不出现（较早的 v6 备份也没有这个字段） */
  records?: Array<{
    pluginId: string;
    collection: string;
    recordId: string;
    version: number;
    schemaVer: number;
    data: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  }>;
  activeTheme: ActiveTheme | null;
}

type RecordBackupRow = {
  plugin_id: string;
  collection: string;
  record_id: string;
  version: number;
  schema_ver: number;
  data: string;
  created_at: string;
  updated_at: string;
};
export interface BackupPluginSecret {
  pluginId: string;
  key: string;
  value: string;
}

/**
 * 与账本同一个 batch 读插件数据的语句，以及把结果整理成备份段（没有插件时返回 undefined）。
 * rev 为 0 表示插件表还没建；导出途中恰好首次安装时由 exportAll 的前后版本复核发现并重读。
 */
export function exportPluginSection(env: Env, rev: number): { stmts: D1PreparedStatement[]; read(rows: D1Result[]): BackupPlugins | undefined } {
  if (rev === 0) return { stmts: [], read: () => undefined };
  return {
    stmts: [
      pluginRowsStmt(env),
      // 只导出已装插件的数据：万一有孤儿行，零插件实例照样逐字节保持 v4
      env.DB.prepare(
        "SELECT plugin_id, collection AS entity_type, record_id AS entity_id, version, schema_ver, data, updated_at FROM plugin_data WHERE kind = 'entity' AND plugin_id IN (SELECT id FROM plugins) ORDER BY plugin_id, collection, record_id",
      ),
      env.DB.prepare(
        "SELECT plugin_id, record_id AS key, data AS value, updated_at FROM plugin_data WHERE kind = 'kv' AND plugin_id IN (SELECT id FROM plugins) ORDER BY plugin_id, record_id",
      ),
      env.DB.prepare(`SELECT value FROM kv WHERE key = '${THEME_KEY}'`),
      env.DB.prepare(
        "SELECT plugin_id, collection, record_id, version, schema_ver, data, created_at, updated_at FROM plugin_data WHERE kind = 'record' AND deleted_at IS NULL AND plugin_id IN (SELECT id FROM plugins) ORDER BY plugin_id, collection, record_id",
      ),
    ],
    read(rows) {
      const [p, e, k, theme, rec] = rows as [
        D1Result<PluginRow>,
        D1Result<{ plugin_id: string; entity_type: string; entity_id: string; version: number; schema_ver: number; data: string; updated_at: string }>,
        D1Result<{ plugin_id: string; key: string; value: string; updated_at: string }>,
        D1Result<{ value: string }>,
        D1Result<RecordBackupRow>,
      ];
      if (!p?.results.length) return undefined;
      let activeTheme: ActiveTheme | null = null;
      try {
        activeTheme = theme?.results[0] ? (JSON.parse(theme.results[0].value) as ActiveTheme) : null;
      } catch {
        activeTheme = null;
      }
      return {
        installed: p.results.map((r) => {
          const { etag: _etag, ...x } = pluginFromRow(r);
          return x;
        }),
        entities: e.results.map((r) => ({
          pluginId: r.plugin_id,
          entityType: r.entity_type,
          entityId: r.entity_id,
          version: r.version,
          schemaVer: r.schema_ver,
          data: JSON.parse(r.data),
          updatedAt: r.updated_at,
        })),
        kv: k.results.map((r) => ({ pluginId: r.plugin_id, key: r.key, value: JSON.parse(r.value), updatedAt: r.updated_at })),
        ...(rec?.results.length
          ? {
              records: rec.results.map((r) => ({
                pluginId: r.plugin_id,
                collection: r.collection,
                recordId: r.record_id,
                version: r.version,
                schemaVer: r.schema_ver,
                data: JSON.parse(r.data) as Record<string, unknown>,
                createdAt: r.created_at,
                updatedAt: r.updated_at,
              })),
            }
          : {}),
        activeTheme,
      };
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const KV_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const GITHUB_REF_RE = /^github:[a-z0-9_.-]+\/[a-z0-9_.-]+@[A-Za-z0-9._+-]{1,64}$/;
const ENTITY_ID_RE = /^[\w-]{1,100}$/;
const enc = new TextEncoder();
const fail = (): never => {
  throw new Error('invalid plugins section in backup');
};
const CONFIG_MAX_BYTES = 16 * 1024;

/** 备份里的配置对象：先去掉不得随备份带回的键（宿主开关不占配置额度），再按安装时同样的值规则（键名、深度、数值）与 16 KiB 上限核对；不合格整份拒收 */
function backupConfig(raw: unknown, strip: Iterable<string>): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) return fail();
  const kept = { ...raw };
  for (const k of strip) delete kept[k];
  const issues: Issue[] = [];
  const clean = sanitizeValue(kept, '$', 1, issues);
  if (issues.length || !isObj(clean) || enc.encode(JSON.stringify(clean)).byteLength > CONFIG_MAX_BYTES) return fail();
  return clean;
}

/**
 * 清单按现行规则不成立（旧格式）时不拒收整份备份：只留身份、授权与集合声明，记录与索引照常恢复。
 * `retired` 不是清单字段，保证这份残缺清单一直判为无效，装上新版前不能启用。
 */
function retiredManifest(raw: unknown): PluginManifest {
  if (!isObj(raw) || !str(raw.id, 64) || !PLUGIN_ID_RE.test(raw.id) || !str(raw.name) || !str(raw.version, 64)) return fail();
  if (raw.tier !== 1 && raw.tier !== 2 && raw.tier !== 3) return fail();
  const caps = validateCapabilities(raw.capabilities);
  if (!caps.ok) return fail();
  const declared = isObj(raw.contributes) ? raw.contributes.collections : undefined;
  const collections = declared === undefined ? undefined : validateCollections(declared);
  return {
    id: raw.id,
    name: raw.name,
    version: raw.version,
    tier: raw.tier,
    api: str(raw.api, 64) ? raw.api : '',
    capabilities: caps.value,
    contributes: { ...(collections?.ok && collections.value.length ? { collections: collections.value } : {}), retired: true },
  } as unknown as PluginManifest;
}

/** 校验备份里的插件段：清单、扩展数据（大小与 Schema）及 KV（键名、单值与每插件 1 MiB 配额）全量复核，任何一处不合格整份备份拒收 */
export function parsePluginSection(raw: unknown, secrets: unknown): { plugins?: BackupPlugins; pluginSecrets?: BackupPluginSecret[] } {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw) || !Array.isArray(raw.installed) || !Array.isArray(raw.entities) || !Array.isArray(raw.kv)) fail();
  const r = raw as Record<string, unknown[]> & { activeTheme?: unknown };
  const installed = r.installed.map((x) => {
    if (!isObj(x)) return fail();
    const m = validatePluginManifest(x.manifest);
    let manifest: PluginManifest;
    if (m.ok) {
      const { risk: _risk, ...rest } = m.value;
      manifest = rest as PluginManifest;
    } else manifest = retiredManifest(x.manifest);
    if (manifest.id !== x.id) return fail();
    const status: PluginStatus = (['enabled', 'disabled', 'missing_assets', 'error'] as const).includes(x.status as PluginStatus)
      ? (x.status as PluginStatus)
      : 'disabled';
    // 来源配置与安装包一样不得预设宿主开关与 Webhook 渠道字段（目标地址只能由用户亲手填写）
    // 旧清单认不出哪些键是 Webhook 渠道，来源配置整个丢掉
    const sourceConfig = m.ok ? backupConfig(x.sourceConfig, [...HOST_CONFIG_KEYS, ...webhookFieldKeys(manifest)]) : {};
    // 来源按白名单收：official 只在清单与内置官方包完全一致且 sourceConfig 为空（与内置包一致）时保留，伪造的一律降为 local；
    // registry 要带回合法的目录地址，github 要带回固定 tag 的 github:owner/repo@tag
    const claimed = asSourceType(x.sourceType);
    const sourceRef =
      claimed === 'registry' && str(x.sourceRef, 500) && x.sourceRef.startsWith('https://')
        ? x.sourceRef
        : claimed === 'github' && str(x.sourceRef, 500) && GITHUB_REF_RE.test(x.sourceRef)
          ? x.sourceRef
          : undefined;
    const sourceType =
      claimed === 'official'
        ? isOfficialBundle(manifest.id, manifest) && Object.keys(sourceConfig).length === 0
          ? 'official'
          : 'local'
        : sourceRef
          ? claimed
          : 'local';
    return {
      id: manifest.id,
      version: manifest.version,
      tier: manifest.tier,
      status,
      manifest,
      sourceType,
      ...((sourceType === 'registry' || sourceType === 'github') && sourceRef ? { sourceRef } : {}),
      sourceConfig,
      // 事件投递与 MCP 授权不随备份恢复：恢复后要用户重新打开
      userConfig: withoutHostGrants(backupConfig(x.userConfig, HOST_CONFIG_KEYS)),
      // 授权按清单重算：备份里手改的授权不被采信
      grantedCaps: manifest.capabilities as PluginCapabilities,
      installedAt: str(x.installedAt) ? x.installedAt : new Date().toISOString(),
      updatedAt: str(x.updatedAt) ? x.updatedAt : new Date().toISOString(),
    } satisfies BackupPlugins['installed'][number];
  });
  if (new Set(installed.map((p) => p.id)).size !== installed.length || installed.length > 20) fail();
  const byId = new Map(installed.map((p) => [p.id, p]));
  const entities = r.entities.map((x) => {
    if (
      !isObj(x) ||
      !str(x.pluginId, 64) ||
      x.entityType !== 'subscription' ||
      !str(x.entityId, 100) ||
      !ENTITY_ID_RE.test(x.entityId) ||
      !isObj(x.data) ||
      !(x.version === 0 || isRecordVersion(x.version)) ||
      (x.schemaVer !== undefined && !isRecordVersion(x.schemaVer))
    )
      return fail();
    const serialized = JSON.stringify(x.data);
    if (enc.encode(serialized).byteLength > ENTITY_MAX_BYTES) return fail();
    // 升级可能改过分区的 Schema，旧数据留在库里：对得上的按 Schema 重建，对不上的原样带回，不因此拒收整本账
    const issues: Issue[] = [];
    // 与保存时同一套规则：每个分区的值各自从第 1 层量深度，外面这层分区映射不算
    const data: Record<string, unknown> = {};
    for (const [section, value] of Object.entries(x.data)) {
      if (!isLocalId(section)) return fail();
      data[section] = sanitizeValue(value, '$', 1, issues);
    }
    if (issues.length) return fail();
    for (const section of byId.get(x.pluginId)?.manifest.contributes.editorSections ?? []) {
      const checked = Object.hasOwn(data, section.id) ? validateJsonSchema(section.schema, data[section.id]) : undefined;
      if (checked?.ok) data[section.id] = checked.value;
    }
    return {
      pluginId: x.pluginId,
      entityType: x.entityType,
      entityId: x.entityId,
      version: Math.max(1, x.version as number),
      schemaVer: x.schemaVer === undefined ? 1 : (x.schemaVer as number),
      data,
      updatedAt: str(x.updatedAt) ? x.updatedAt : new Date().toISOString(),
    };
  });
  const kvTotals = new Map<string, number>();
  const kv = r.kv.map((x) => {
    if (!isObj(x) || !str(x.pluginId, 64) || !str(x.key, 128) || !KV_KEY_RE.test(x.key)) return fail();
    const text = JSON.stringify(x.value ?? null);
    const size = enc.encode(text).byteLength;
    if (size > KV_VALUE_MAX_BYTES) return fail();
    const total = (kvTotals.get(x.pluginId) ?? 0) + size;
    if (total > KV_PLUGIN_MAX_BYTES) return fail();
    kvTotals.set(x.pluginId, total);
    return { pluginId: x.pluginId, key: x.key, value: x.value ?? null, updatedAt: str(x.updatedAt) ? x.updatedAt : new Date().toISOString() };
  });
  const records = parseRecords((raw as Record<string, unknown>).records, byId);
  const t = r.activeTheme;
  const activeTheme = isObj(t) && str(t.pluginId, 64) && str(t.themeId, 64) ? { pluginId: t.pluginId, themeId: t.themeId } : null;
  const pluginSecrets = parseSecrets(secrets);
  return {
    plugins: { installed, entities, kv, ...(records.length ? { records } : {}), activeTheme },
    ...(pluginSecrets?.length ? { pluginSecrets } : {}),
  };
}

/** 备份携带的密钥：与写入时同一套键名与取值规则，每个插件最多 16 个；不合格的条目丢弃，同键只留第一条 */
function parseSecrets(raw: unknown): BackupPluginSecret[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const perPlugin = new Map<string, Set<string>>();
  const out: BackupPluginSecret[] = [];
  for (const x of raw) {
    if (!isObj(x) || !str(x.pluginId, 64) || typeof x.key !== 'string' || !SECRET_KEY_RE.test(x.key) || !isValidSecretValue(x.value) || !x.value) continue;
    const keys = perPlugin.get(x.pluginId) ?? new Set<string>();
    if (keys.has(x.key) || keys.size >= SECRET_MAX) continue;
    keys.add(x.key);
    perPlugin.set(x.pluginId, keys);
    out.push({ pluginId: x.pluginId, key: x.key, value: x.value });
  }
  return out;
}

/**
 * 备份里的集合记录：键名、深度、数值、单条 32 KiB 与每插件 / 全实例配额全量复核，任何一处不合格整份备份拒收；
 * 但记录结构版本与当前清单不同、集合已被移除时照样收下（索引按当前清单的集合声明逐字段重算，集合不在时索引为空）；
 * 属于备份里没装的插件的记录直接跳过（与扩展数据、kv 一致），不连累账本恢复。
 */
function parseRecords(raw: unknown, byId: Map<string, BackupPlugins['installed'][number]>): NonNullable<BackupPlugins['records']> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > TOTAL_RECORD_MAX_ROWS) return fail();
  const perPlugin = new Map<string, { rows: number; bytes: number }>();
  let totalBytes = 0;
  const seen = new Set<string>();
  const out: NonNullable<BackupPlugins['records']> = [];
  for (const x of raw) {
    if (!isObj(x) || !str(x.pluginId, 64)) return fail();
    if (!byId.has(x.pluginId)) continue;
    if (typeof x.collection !== 'string' || !COLLECTION_ID_RE.test(x.collection)) return fail();
    if (typeof x.recordId !== 'string' || !PLUGIN_RECORD_ID_RE.test(x.recordId)) return fail();
    if (!isObj(x.data)) return fail();
    if ((x.version !== undefined && !isRecordVersion(x.version)) || (x.schemaVer !== undefined && !isRecordVersion(x.schemaVer))) return fail();
    const key = `${x.pluginId}\u0000${x.collection}\u0000${x.recordId}`;
    if (seen.has(key)) return fail();
    seen.add(key);
    const issues: Issue[] = [];
    const data = sanitizeValue(x.data, '$', 1, issues) as Record<string, unknown>;
    if (issues.length) return fail();
    const size = enc.encode(JSON.stringify(data)).byteLength;
    if (size > RECORD_MAX_BYTES) return fail();
    const u = perPlugin.get(x.pluginId) ?? { rows: 0, bytes: 0 };
    u.rows++;
    u.bytes += size;
    totalBytes += size;
    if (u.rows > PLUGIN_RECORD_MAX_ROWS || u.bytes > PLUGIN_RECORD_MAX_BYTES || totalBytes > TOTAL_RECORD_MAX_BYTES) return fail();
    perPlugin.set(x.pluginId, u);
    const now = new Date().toISOString();
    out.push({
      pluginId: x.pluginId,
      collection: x.collection,
      recordId: x.recordId,
      version: (x.version as number | undefined) ?? 1,
      schemaVer: (x.schemaVer as number | undefined) ?? 1,
      data,
      createdAt: str(x.createdAt) ? x.createdAt : now,
      updatedAt: str(x.updatedAt) ? x.updatedAt : now,
    });
  }
  return out;
}

/** 恢复时按当前清单逐字段重算索引：集合已移除时全空，某个值不再能编码（结构演进）时只有它留空，不拒收备份 */
function restoredIndexes(owner: BackupPlugins['installed'][number] | undefined, collection: string, data: Record<string, unknown>) {
  const decl = owner?.manifest.contributes.collections?.find((c) => c.id === collection);
  return decl ? indexValuesLenient(decl, data) : ([null, null, null] as const);
}

/**
 * 恢复用的语句（交给 restoreLedger 与账本同事务提交）。资源内容事先核对：缺的插件写成 missing_assets 并停用。
 * rev 为 0 表示插件表还没建：备份带插件时在同一个事务里先建表，不带时一张表也不建，只守住「提交时仍没有」。
 */
export async function pluginRestoreStmts(
  env: Env,
  plugins: BackupPlugins | undefined,
  secrets: BackupPluginSecret[] | undefined,
  rev: number,
): Promise<{ stmts: D1PreparedStatement[]; restored: number; missingAssets: number; done(): void }> {
  const done = () => forgetRegistry(env);
  if (!plugins?.installed.length) {
    if (rev === 0) return { stmts: [stillWithoutSchemaStmt(env)], restored: 0, missingAssets: 0, done };
    // 不带插件段的备份（如 v4）：恢复后与备份一致，即没有任何插件与插件数据，也不新建 plugin_data_rev 行。
    // 删掉的数据版本号先并进 plugin_rev，两者之和（自动备份的改动指纹）仍严格增大
    return {
      stmts: [
        ...ALL_PLUGIN_TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
        env.DB.prepare(
          `UPDATE kv SET value = CAST(CAST(value AS INTEGER) + 1 + COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key = '${DATA_REV_KEY}'), 0) AS TEXT), updated_at = datetime('now') WHERE key = '${REV_KEY}'`,
        ),
        env.DB.prepare(`DELETE FROM kv WHERE key IN ('${THEME_KEY}', '${OUTBOX_REV_KEY}', '${DATA_REV_KEY}')`),
      ],
      restored: 0,
      missingAssets: 0,
      done,
    };
  }
  const ids = plugins.installed.map((p) => p.id);
  let missingAssets = 0;
  // 整库替换语义：先清空全部 plugin_secrets 再写入备份携带的密钥（明文备份不含密钥时绝不残留旧实例密钥）
  const stmts: D1PreparedStatement[] = [
    ...(rev === 0 ? pluginSchemaStmts(env) : []),
    ...['plugins', ...OWNED_TABLES].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    env.DB.prepare(`DELETE FROM kv WHERE key = '${THEME_KEY}'`),
  ];
  for (const p of plugins.installed) {
    let complete = await PluginAssetStore.complete(env, p.manifest, rev !== 0);
    // 随宿主静态打包的内置官方插件：清单与内置包逐字节一致且目标库缺资源时，直接补回内置资源，恢复到新部署后立即可用
    if (!complete && asSourceType(p.sourceType) === 'official' && isOfficialBundle(p.id, p.manifest)) {
      const builtin = officialBundle(p.id);
      if (builtin?.assets) {
        const checked = await PluginAssetStore.check(env, p.manifest, builtin.assets);
        stmts.push(...(await PluginAssetStore.writeStmts(env, checked)));
        complete = true;
      }
    }
    if (!complete) missingAssets++;
    // 资源齐全但配置在当前清单下不合格：停用并记下原因，与安装、改配置的 fail-closed 一致
    const valid = manifestValid(p.manifest);
    const configOk = !valid || effectiveConfig(p).ok;
    const status: PluginStatus = !valid ? (p.status === 'disabled' ? 'disabled' : 'error') : !complete ? 'missing_assets' : configOk ? p.status : 'disabled';
    const lastError = !valid ? 'invalid_manifest' : !complete ? 'missing_assets' : configOk ? null : 'invalid_config';
    // 只有本地资源哈希完整匹配时才保留 official 来源，资源缺失时降为 local，避免缺资产或伪造备份顶着官方徽标
    const restoredSource = asSourceType(p.sourceType) === 'official' && !complete ? 'local' : asSourceType(p.sourceType);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO plugins (id, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error, etag)
         VALUES (?1, ?2, ?3, ?4, ?5, ?12, ?13, ?6, ?7, ?8, ?9, ?10, ?11, ?14)`,
      ).bind(
        p.id,
        p.version,
        p.tier,
        status,
        JSON.stringify(p.manifest),
        JSON.stringify(p.sourceConfig),
        JSON.stringify(p.userConfig),
        JSON.stringify(p.grantedCaps),
        p.installedAt,
        p.updatedAt,
        lastError,
        restoredSource,
        restoredSource === 'registry' || restoredSource === 'github' ? (p.sourceRef ?? null) : null,
        crypto.randomUUID(),
      ),
    );
  }
  for (const e of plugins.entities) {
    if (!ids.includes(e.pluginId)) continue;
    const text = JSON.stringify(e.data);
    stmts.push(
      env.DB.prepare(
        "INSERT INTO plugin_data (plugin_id, kind, collection, record_id, version, schema_ver, data, size, created_at, updated_at) VALUES (?1, 'entity', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
      ).bind(e.pluginId, e.entityType, e.entityId, e.version, e.schemaVer, text, enc.encode(text).byteLength, e.updatedAt),
    );
  }
  for (const k of plugins.kv) {
    if (!ids.includes(k.pluginId)) continue;
    const text = JSON.stringify(k.value);
    stmts.push(
      env.DB.prepare(
        "INSERT INTO plugin_data (plugin_id, kind, collection, record_id, data, size, created_at, updated_at) VALUES (?1, 'kv', '', ?2, ?3, ?4, ?5, ?5)",
      ).bind(k.pluginId, k.key, text, enc.encode(text).byteLength, k.updatedAt),
    );
  }
  stmts.push(...recordRestoreStmts(env, plugins, ids));
  const theme = plugins.activeTheme;
  if (theme && ids.includes(theme.pluginId))
    stmts.push(env.DB.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('${THEME_KEY}', ?1, datetime('now'))`).bind(JSON.stringify(theme)));
  for (const s of secrets ?? []) {
    if (!ids.includes(s.pluginId)) continue;
    stmts.push(
      env.DB.prepare(
        "INSERT INTO plugin_secrets (plugin_id, key, value, updated_at) VALUES (?1, ?2, ?3, datetime('now')) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).bind(s.pluginId, s.key, s.value),
    );
  }
  stmts.push(bumpPluginRevStmt(env), bumpPluginDataRevStmt(env));
  return { stmts, restored: plugins.installed.length, missingAssets, done };
}

/** 全部插件表：恢复不带插件段的备份时整体清空（资源内容按哈希存在 plugin_blobs，同样清掉） */
const ALL_PLUGIN_TABLES = ['plugins', 'plugin_blobs', ...OWNED_TABLES];

/** 每条 INSERT 最多 5 行（每行 12 个参数，共 60 个，低于 D1 单条 100 个参数的上限） */
const RECORD_ROWS_PER_INSERT = 5;

/** 集合记录的多行 INSERT 与按插件重建的用量账本（同一 batch） */
function recordRestoreStmts(env: Env, plugins: BackupPlugins, ids: string[]): D1PreparedStatement[] {
  const byId = new Map(plugins.installed.map((p) => [p.id, p]));
  const rows = (plugins.records ?? []).filter((r) => ids.includes(r.pluginId));
  const out: D1PreparedStatement[] = [];
  const usage = new Map<string, { rows: number; bytes: number }>();
  for (let i = 0; i < rows.length; i += RECORD_ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + RECORD_ROWS_PER_INSERT);
    const binds: unknown[] = [];
    const values = chunk.map((r) => {
      const text = JSON.stringify(r.data);
      const size = enc.encode(text).byteLength;
      const u = usage.get(r.pluginId) ?? { rows: 0, bytes: 0 };
      u.rows++;
      u.bytes += size;
      usage.set(r.pluginId, u);
      const [i1, i2, i3] = restoredIndexes(byId.get(r.pluginId), r.collection, r.data);
      const base = binds.length;
      binds.push(r.pluginId, r.collection, r.recordId, r.version, r.schemaVer, text, size, i1, i2, i3, r.createdAt, r.updatedAt);
      const n = (k: number) => `?${base + k}`;
      return `(${n(1)}, 'record', ${[2, 3, 4, 5, 6, 7, 8, 9, 10].map(n).join(', ')}, NULL, ${n(11)}, ${n(12)})`;
    });
    out.push(
      env.DB.prepare(
        `INSERT INTO plugin_data (plugin_id, kind, collection, record_id, version, schema_ver, data, size, idx1, idx2, idx3, deleted_at, created_at, updated_at) VALUES ${values.join(', ')}`,
      ).bind(...binds),
    );
  }
  for (const [pluginId, u] of usage)
    out.push(
      env.DB.prepare('UPDATE plugins SET record_rows = ?2, record_bytes = ?3, writes_day = ?4 WHERE id = ?1').bind(
        pluginId,
        u.rows,
        u.bytes,
        new Date().toISOString().slice(0, 10),
      ),
    );
  return out;
}

/** 加密自动备份可选携带的插件密钥 */
export async function exportPluginSecrets(env: Env): Promise<BackupPluginSecret[]> {
  if ((await getPluginRev(env)) === 0) return [];
  const rows = await env.DB.prepare('SELECT plugin_id, key, value FROM plugin_secrets ORDER BY plugin_id, key').all<{
    plugin_id: string;
    key: string;
    value: string;
  }>();
  return rows.results.map((r) => ({ pluginId: r.plugin_id, key: r.key, value: r.value }));
}
