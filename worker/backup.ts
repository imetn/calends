import { validateMethodOptions } from '../shared/ledger-edit.ts';
import { validatePeopleAvatars } from '../shared/avatar.ts';
// 完整备份与恢复：导出的文件导入到一个全新的部署后，账本与原来完全一致。
// 包含：订阅、支付方式、人的名册、全部设置（含通知渠道、日历订阅令牌、分类表）、当前汇率、历史汇率。
// 文件中心：v4 起带文件元数据（含内容哈希）；内容只在「备份（含文件）」的 ZIP 里，恢复时由浏览器逐个补回。
// 不包含：登录会话、AI 接入令牌（属于凭据，新部署应重新生成）、提醒发送记录。
import { DEFAULT_SETTINGS, type FxTable, type PaymentMethod, type Person, type Settings, type Subscription } from '../shared/types.ts';
import type { Env } from './env.ts';
import { migrateRenewalRules } from '../shared/billing.ts';
import { t } from '../shared/i18n.ts';
import { restorablePublicPage } from '../shared/public-layout.ts';
import { backupFileRows, exportFiles, type BackupFile } from './files.ts';
import { parseStoredRates } from './fx.ts';
import { getFx, getPeople, getRev, getSettings, restoreLedger } from './store.ts';
import { WriteConflict } from './write-guard.ts';
import { getPluginRev, retryIfSchemaAppeared } from './plugins/schema.ts';
import {
  exportPluginSecrets,
  exportPluginSection,
  parsePluginSection,
  pluginRestoreStmts,
  type BackupPlugins,
  type BackupPluginSecret,
} from './plugins/backup.ts';

const BACKUP_FORMAT = 'calends-backup';
/** 改名前的备份格式名，照样能导入 */
const LEGACY_FORMATS = ['subscription-ledger-backup'];
// v3 起带上人的名册（people），v4 起带文件元数据（files）；装了插件且有插件数据时为 v6，带 plugins 段
const BACKUP_VERSION = 4;
const PLUGIN_BACKUP_VERSION = 6;

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  subscriptions: Subscription[];
  methods: PaymentMethod[];
  people: Person[];
  settings: Settings;
  fx: FxTable;
  fxDaily: Array<{ date: string; rates: Record<string, number>; source: string }>;
  /** v4 起有；没有时恢复不动现有文件 */
  files?: BackupFile[];
  /** v6：插件清单、配置、扩展数据与 kv（不含密钥）；没有插件数据时整段不出现 */
  plugins?: BackupPlugins;
  /** 只在加密自动备份且用户勾选「含插件密钥」时出现 */
  pluginSecrets?: BackupPluginSecret[];
}

/** 导出期间账本或插件被改时最多重读几次 */
const EXPORT_ATTEMPTS = 4;

/**
 * 导出整本。名册、设置、汇率与文件分几次读，前后核对账本与插件的版本号：中途有写入（尤其是整本恢复）就重读，
 * 绝不产出混着两个状态的备份。secrets：带上插件密钥（只给加密自动备份用），与插件清单同属一次核对。
 */
export async function exportAll(env: Env, o: { secrets?: boolean } = {}): Promise<Backup> {
  for (let attempt = 0; attempt < EXPORT_ATTEMPTS; attempt++) {
    const [rev, pluginRev] = [await getRev(env), await getPluginRev(env)];
    const out = await readAll(env, pluginRev, o.secrets === true);
    if ((await getRev(env)) === rev && (await getPluginRev(env)) === pluginRev) return out;
  }
  throw new WriteConflict();
}

async function readAll(env: Env, pluginRev: number, withSecrets: boolean): Promise<Backup> {
  // 账本与插件数据在同一个 D1 batch 快照里读出，含插件数据时两边不会对不上
  const plugin = exportPluginSection(env, pluginRev);
  const [subs, methods, fxDaily, ...pluginRows] = (await env.DB.batch([
    env.DB.prepare('SELECT data FROM subscriptions ORDER BY id'),
    env.DB.prepare('SELECT data FROM methods ORDER BY id'),
    env.DB.prepare('SELECT date, rates, source FROM fx_daily ORDER BY date'),
    ...plugin.stmts,
  ])) as [D1Result<{ data: string }>, D1Result<{ data: string }>, D1Result<{ date: string; rates: string; source: string }>, ...D1Result[]];
  const plugins = plugin.read(pluginRows);
  const pluginSecrets = plugins && withSecrets ? await exportPluginSecrets(env) : [];
  return {
    format: BACKUP_FORMAT,
    // 没有插件数据：与 v1.101.0 逐字节相同的 v4（自动备份的内容指纹不变，回滚旧版也能导入）
    version: plugins ? PLUGIN_BACKUP_VERSION : BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    subscriptions: subs.results.map((r) => JSON.parse(r.data) as Subscription),
    methods: methods.results.map((r) => JSON.parse(r.data) as PaymentMethod),
    people: await getPeople(env),
    settings: await getSettings(env),
    fx: await getFx(env),
    fxDaily: fxDaily.results.flatMap((r) => {
      const p = parseStoredRates(r.rates);
      return p.ok ? [{ date: r.date, rates: p.rates, source: r.source }] : [];
    }),
    files: await exportFiles(env),
    ...(plugins ? { plugins } : {}),
    ...(pluginSecrets.length ? { pluginSecrets } : {}),
  };
}

/** 备份可能是手改或旧版本写的：公开页配置不合法就回到默认，否则恢复后公开页和编辑页打不开 */
function restorableSettings(raw: unknown): Settings {
  const settings = { ...((raw ?? {}) as Settings) };
  if (settings.publicPage != null) {
    const page = restorablePublicPage(settings.publicPage);
    if (page) settings.publicPage = page;
    else delete settings.publicPage;
  }
  if (settings.publicTitle != null && typeof settings.publicTitle !== 'string') delete settings.publicTitle;
  return settings;
}

/** 读取任意版本的备份：v3 带名册，v2 没有；早期导出只有 subscriptions / methods / settings */
export function parseBackup(raw: unknown): Backup {
  const b = raw as Partial<Backup>;
  if (!b || !Array.isArray(b.subscriptions)) throw new Error(t('server.backup.notBackup'));
  if (b.format && b.format !== BACKUP_FORMAT && !LEGACY_FORMATS.includes(b.format))
    throw new Error(t('server.backup.unknownFormat', { format: String(b.format) }));
  if ((b.version ?? 1) > PLUGIN_BACKUP_VERSION) throw new Error(t('server.backup.newerVersion', { version: b.version }));
  const people = Array.isArray(b.people) ? b.people.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string') : [];
  validatePeopleAvatars(people);
  return {
    format: BACKUP_FORMAT,
    version: b.version ?? 1,
    exportedAt: b.exportedAt ?? '',
    subscriptions: b.subscriptions.map(migrateRenewalRules),
    methods: b.methods ?? [],
    people,
    settings: restorableSettings(b.settings),
    fx: b.fx as FxTable,
    fxDaily: b.fxDaily ?? [],
    ...(Array.isArray(b.files) ? { files: b.files } : {}),
    ...parsePluginSection(b.plugins, b.pluginSecrets),
  };
}

/** 整体替换为备份里的内容；历史汇率按日期合并（同一天以备份为准）。一个事务：失败时原账本不变 */
export async function restoreAll(
  env: Env,
  b: Backup,
): Promise<{
  subscriptions: number;
  methods: number;
  people: number;
  fxDays: number;
  files?: number;
  pluginsRestored?: number;
  pluginsMissingAssets?: number;
}> {
  if (b.methods.some((m) => m.fallbackMethodId !== undefined || m.fee !== undefined || m.points !== undefined)) {
    if (new Set(b.methods.map((m) => m.id)).size !== b.methods.length) throw new Error(t('server.invalidMethod'));
    const fx = b.fx?.rates ? b.fx : await getFx(env);
    for (const m of b.methods) validateMethodOptions({ methods: b.methods, fx }, m);
  }
  const files = backupFileRows(b.files, b.subscriptions);
  // 插件段：整体替换已装插件与插件数据；旧备份（v4）没有插件段时清空全部插件数据，恢复后与备份一致。
  // 从没装过插件的库恢复不带插件的备份时不建插件表；恢复期间恰好有首次安装时重新准备一次
  const plugin = await retryIfSchemaAppeared(env, async (rev) => {
    const p = await pluginRestoreStmts(env, b.plugins, b.pluginSecrets, rev);
    await restoreLedger(
      env,
      {
        subscriptions: b.subscriptions,
        methods: b.methods,
        // 名册整体替换；没有名册的旧备份清空后，下次读取时按成员、代付的称呼重新建档
        people: b.people,
        // 设置整体替换（备份里没有的项回到默认值），不和当前设置混在一起
        settings: b.settings && Object.keys(b.settings).length ? { ...DEFAULT_SETTINGS, ...b.settings } : undefined,
        fx: b.fx?.rates ? b.fx : undefined,
        fxDaily: b.fxDaily,
        files,
      },
      p.stmts,
    );
    return p;
  });
  plugin.done();
  return {
    subscriptions: b.subscriptions.length,
    methods: b.methods.length,
    people: b.people.length,
    fxDays: b.fxDaily.length,
    ...(files ? { files: files.length } : {}),
    ...(b.plugins ? { pluginsRestored: plugin.restored, pluginsMissingAssets: plugin.missingAssets } : {}),
  };
}
