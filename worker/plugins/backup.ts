// 插件数据的备份与恢复：没有任何插件数据时完整备份保持 v4、不出现 plugins 段（与 v1.101.0 逐字节相同）；
// 有插件数据时升到 v6，带上已装插件（清单与配置）、扩展数据、kv 与当前主题。资源内容不进备份，
// 恢复到资源不全的部署时插件标成 missing_assets 并停用，不会半残地跑起来。密钥只在用户勾选时随加密自动备份走。
import { validateJsonSchema, validatePluginManifest, type PluginCapabilities, type PluginManifest } from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { isOfficialBundle } from './catalog.ts';
import {
  ENTITY_MAX_BYTES,
  KV_PLUGIN_MAX_BYTES,
  KV_VALUE_MAX_BYTES,
  PluginAssetStore,
  bumpPluginRevStmt,
  forgetRegistry,
  pluginFromRow,
  pluginRowsStmt,
  asSourceType,
  type ActiveTheme,
  type InstalledPlugin,
  type PluginRow,
  type PluginStatus,
} from './store.ts';

export interface BackupPlugins {
  installed: Array<Omit<InstalledPlugin, 'sourceType'> & { sourceType: string }>;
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
  activeTheme: ActiveTheme | null;
}
export interface BackupPluginSecret {
  pluginId: string;
  key: string;
  value: string;
}

/** 与账本同一个 batch 读插件数据的语句，以及把结果整理成备份段（全部为空时返回 undefined） */
export function exportPluginSection(env: Env): { stmts: D1PreparedStatement[]; read(rows: D1Result[]): BackupPlugins | undefined } {
  return {
    stmts: [
      pluginRowsStmt(env),
      env.DB.prepare(
        'SELECT plugin_id, entity_type, entity_id, version, schema_ver, data, updated_at FROM plugin_entity ORDER BY plugin_id, entity_type, entity_id',
      ),
      env.DB.prepare('SELECT plugin_id, key, value, updated_at FROM plugin_kv ORDER BY plugin_id, key'),
      env.DB.prepare("SELECT value FROM plugin_meta WHERE key = 'active_theme'"),
    ],
    read(rows) {
      const [p, e, k, theme] = rows as [
        D1Result<PluginRow>,
        D1Result<{ plugin_id: string; entity_type: string; entity_id: string; version: number; schema_ver: number; data: string; updated_at: string }>,
        D1Result<{ plugin_id: string; key: string; value: string; updated_at: string }>,
        D1Result<{ value: string }>,
      ];
      if (!p?.results.length && !e?.results.length && !k?.results.length) return undefined;
      let activeTheme: ActiveTheme | null = null;
      try {
        activeTheme = theme?.results[0] ? (JSON.parse(theme.results[0].value) as ActiveTheme) : null;
      } catch {
        activeTheme = null;
      }
      return {
        installed: p.results.map(pluginFromRow),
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
        activeTheme,
      };
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const KV_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ENTITY_ID_RE = /^[\w-]{1,100}$/;
const enc = new TextEncoder();
const fail = (): never => {
  throw new Error('invalid plugins section in backup');
};

/** 校验备份里的插件段：清单、扩展数据（大小与 Schema）及 KV（键名、单值与每插件 1 MiB 配额）全量复核，任何一处不合格整份备份拒收 */
export function parsePluginSection(raw: unknown, secrets: unknown): { plugins?: BackupPlugins; pluginSecrets?: BackupPluginSecret[] } {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw) || !Array.isArray(raw.installed) || !Array.isArray(raw.entities) || !Array.isArray(raw.kv)) fail();
  const r = raw as Record<string, unknown[]> & { activeTheme?: unknown };
  const installed = r.installed.map((x) => {
    if (!isObj(x)) return fail();
    const m = validatePluginManifest(x.manifest);
    if (!m.ok || m.value.id !== x.id) return fail();
    const { risk: _risk, ...manifest } = m.value;
    const status: PluginStatus = (['enabled', 'disabled', 'missing_assets', 'error'] as const).includes(x.status as PluginStatus)
      ? (x.status as PluginStatus)
      : 'disabled';
    const sourceConfig = isObj(x.sourceConfig) ? x.sourceConfig : {};
    // 来源按白名单收：official 只在清单与内置官方包完全一致且 sourceConfig 为空（与内置包一致）时保留，伪造的一律降为 local；registry 要带回合法的目录地址
    const claimed = asSourceType(x.sourceType);
    const sourceRef = claimed === 'registry' && str(x.sourceRef, 500) && x.sourceRef.startsWith('https://') ? x.sourceRef : undefined;
    const sourceType =
      claimed === 'official'
        ? isOfficialBundle(manifest.id, manifest as PluginManifest) && Object.keys(sourceConfig).length === 0
          ? 'official'
          : 'local'
        : sourceRef
          ? 'registry'
          : 'local';
    return {
      id: manifest.id,
      version: manifest.version,
      tier: manifest.tier,
      status,
      manifest: manifest as PluginManifest,
      sourceType,
      ...(sourceType === 'registry' && sourceRef ? { sourceRef } : {}),
      sourceConfig,
      userConfig: isObj(x.userConfig) ? x.userConfig : {},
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
      !Number.isInteger(x.version)
    )
      return fail();
    const serialized = JSON.stringify(x.data);
    if (enc.encode(serialized).byteLength > ENTITY_MAX_BYTES) return fail();
    const owner = byId.get(x.pluginId);
    const sections = owner?.manifest.contributes.editorSections ?? [];
    let data = x.data;
    if (sections.length) {
      const clean: Record<string, unknown> = {};
      for (const [sectionId, value] of Object.entries(x.data)) {
        const section = sections.find((s) => s.id === sectionId);
        if (!section) return fail();
        const checked = validateJsonSchema(section.schema, value);
        if (!checked.ok) return fail();
        clean[sectionId] = checked.value;
      }
      data = clean;
    }
    return {
      pluginId: x.pluginId,
      entityType: x.entityType,
      entityId: x.entityId,
      version: Math.max(1, x.version as number),
      schemaVer: Number.isInteger(x.schemaVer) ? (x.schemaVer as number) : 1,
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
  const t = r.activeTheme;
  const activeTheme = isObj(t) && str(t.pluginId, 64) && str(t.themeId, 64) ? { pluginId: t.pluginId, themeId: t.themeId } : null;
  const pluginSecrets = Array.isArray(secrets)
    ? secrets.filter((x): x is BackupPluginSecret => isObj(x) && str(x.pluginId, 64) && str(x.key, 32) && typeof x.value === 'string' && x.value.length <= 4096)
    : undefined;
  return { plugins: { installed, entities, kv, activeTheme }, ...(pluginSecrets?.length ? { pluginSecrets } : {}) };
}

/**
 * 恢复用的语句（交给 restoreLedger 与账本同事务提交）。资源内容事先核对：缺的插件写成 missing_assets 并停用。
 */
export async function pluginRestoreStmts(
  env: Env,
  plugins: BackupPlugins | undefined,
  secrets: BackupPluginSecret[] | undefined,
): Promise<{ stmts: D1PreparedStatement[]; restored: number; missingAssets: number; done(): void }> {
  const done = () => forgetRegistry(env);
  if (!plugins) {
    return {
      stmts: ['plugin_entity', 'plugin_kv', 'plugin_secrets', 'plugin_public_snapshots']
        .map((t) => env.DB.prepare(`DELETE FROM ${t}`))
        .concat(bumpPluginRevStmt(env)),
      restored: 0,
      missingAssets: 0,
      done,
    };
  }
  const ids = plugins.installed.map((p) => p.id);
  const keep = JSON.stringify(ids);
  let missingAssets = 0;
  // 整库替换语义：先清空全部 plugin_secrets 再写入备份携带的密钥（明文备份不含密钥时绝不残留旧实例密钥）
  const stmts: D1PreparedStatement[] = [
    ...['plugins', 'plugin_entity', 'plugin_kv', 'plugin_secrets', 'plugin_public_snapshots', 'plugin_outbox', 'plugin_proposals'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
    env.DB.prepare('DELETE FROM plugin_assets WHERE plugin_id NOT IN (SELECT value FROM json_each(?1))').bind(keep),
    env.DB.prepare("DELETE FROM plugin_meta WHERE key = 'active_theme'"),
  ];
  for (const p of plugins.installed) {
    const complete = await PluginAssetStore.complete(env, p.id, p.manifest);
    if (!complete) missingAssets++;
    // 只有本地资源哈希完整匹配时才保留 official 来源，资源缺失时降为 local，避免缺资产或伪造备份顶着官方徽标
    const restoredSource = asSourceType(p.sourceType) === 'official' && !complete ? 'local' : asSourceType(p.sourceType);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO plugins (id, version, tier, status, manifest, source_type, source_ref, source_config, user_config, granted_caps, installed_at, updated_at, last_error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?12, ?13, ?6, ?7, ?8, ?9, ?10, ?11)`,
      ).bind(
        p.id,
        p.version,
        p.tier,
        complete ? p.status : 'missing_assets',
        JSON.stringify(p.manifest),
        JSON.stringify(p.sourceConfig),
        JSON.stringify(p.userConfig),
        JSON.stringify(p.grantedCaps),
        p.installedAt,
        p.updatedAt,
        complete ? null : 'missing_assets',
        restoredSource,
        restoredSource === 'registry' ? (p.sourceRef ?? null) : null,
      ),
    );
  }
  for (const e of plugins.entities) {
    if (!ids.includes(e.pluginId)) continue;
    stmts.push(
      env.DB.prepare(
        'INSERT INTO plugin_entity (plugin_id, entity_type, entity_id, version, schema_ver, data, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      ).bind(e.pluginId, e.entityType, e.entityId, e.version, e.schemaVer, JSON.stringify(e.data), e.updatedAt),
    );
  }
  for (const k of plugins.kv) {
    if (!ids.includes(k.pluginId)) continue;
    const text = JSON.stringify(k.value);
    stmts.push(
      env.DB.prepare('INSERT INTO plugin_kv (plugin_id, key, value, size, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(
        k.pluginId,
        k.key,
        text,
        new TextEncoder().encode(text).byteLength,
        k.updatedAt,
      ),
    );
  }
  const theme = plugins.activeTheme;
  if (theme && ids.includes(theme.pluginId))
    stmts.push(env.DB.prepare("INSERT INTO plugin_meta (key, value, updated_at) VALUES ('active_theme', ?1, datetime('now'))").bind(JSON.stringify(theme)));
  for (const s of secrets ?? []) {
    if (!ids.includes(s.pluginId)) continue;
    stmts.push(
      env.DB.prepare(
        "INSERT INTO plugin_secrets (plugin_id, key, value, updated_at) VALUES (?1, ?2, ?3, datetime('now')) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).bind(s.pluginId, s.key, s.value),
    );
  }
  stmts.push(bumpPluginRevStmt(env));
  return { stmts, restored: plugins.installed.length, missingAssets, done };
}

/** 加密自动备份可选携带的插件密钥 */
export async function exportPluginSecrets(env: Env): Promise<BackupPluginSecret[]> {
  const rows = await env.DB.prepare('SELECT plugin_id, key, value FROM plugin_secrets ORDER BY plugin_id, key').all<{
    plugin_id: string;
    key: string;
    value: string;
  }>();
  return rows.results.map((r) => ({ pluginId: r.plugin_id, key: r.key, value: r.value }));
}
