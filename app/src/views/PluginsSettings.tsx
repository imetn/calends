// 插件市场与管理（设置 / 插件）：「插件市场」列出随宿主打包与官方签名目录里的官方插件、验签的第三方目录、
// GitHub 社区插件（未审核，只装固定 Tag）与本地安装包，安装前都先看权限与风险；
// 「已安装」里启停、配置、写入密钥、测试 Webhook、选主题、MCP 只读授权、回滚、卸载。
// 从设置页点某个插件进来时（?plugin=<id>）直接打开「已安装」并定位到它。页面本身按需加载。
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { t as text, withoutOverlay, type Params } from '../../../shared/i18n.ts';
import {
  compareSemverLoose,
  isPluginBuiltinIcon,
  isPluginSvgIcon,
  pluginSourceOriginKey,
  type JsonSchema,
  type PluginManifest,
  type PluginRisk,
  type RiskReason,
} from '../../../shared/plugin-contract.ts';
import { sendDestinations } from '../plugins/destinations.ts';
import { base } from '../base.ts';
import { useArmed } from '../components/ConfirmButton.tsx';
import { Seg, Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Picker } from '../components/Picker.tsx';
import { Icon } from '../components/icons.tsx';
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  ChartPie,
  Check,
  CircleAlert,
  Coins,
  Layers,
  RotateCcw,
  Settings2,
  Shapes,
  Waves,
  X,
} from '../components/ui-icons.tsx';
import { Cell, Group, IconButton, Toolbar } from '../components/ui.tsx';
import { SchemaField } from '../plugins/EditorSchemaSection.tsx';
import {
  exitSafeMode,
  familyViewPath,
  loadPlugins,
  notePluginRev,
  pluginPagePath,
  safeMode,
  titleOf,
  usePlugins,
  type ClientPlugin,
} from '../plugins/runtime.ts';
import { resetSandbox } from '../plugins/sandbox.ts';
import { href } from '../router.ts';
import { run, toast } from '../toast.ts';
import '../plugins/plugins.css';

/** 插件的安装、授权与回滚确认都在这里：只用宿主自带文案，插件语言包改不了 */
const t = (key: string, params?: Params) => withoutOverlay(() => text(key, params));

interface Bundle {
  manifest: unknown;
  assets?: Record<string, string>;
}
interface Preview {
  manifest: PluginManifest;
  risk: PluginRisk;
  upgrade?: {
    from: string;
    expanded: boolean;
    added: { data: string[]; writes: string[]; contexts: string[]; egress: string[]; reasons: RiskReason[]; mcpCollections?: string[]; mcpTools?: string[] };
    versionNotNewer?: true;
  };
  /** 与已装插件的来源归属不同：确认后会关掉 MCP 与事件投递授权、清掉旧密钥 */
  sourceConflict?: { from: string; to: string };
}

/** 确认安装时一并回传的显式确认项：只在预览里确实出现时才为 true */
interface InstallFlags {
  acceptRiskExpansion: boolean;
  acceptSourceChange: boolean;
  allowReinstall: boolean;
}
const flagBody = (f: InstallFlags) => ({
  ...(f.acceptRiskExpansion ? { acceptRiskExpansion: true } : {}),
  ...(f.acceptSourceChange ? { acceptSourceChange: true } : {}),
  ...(f.allowReinstall ? { allowReinstall: true } : {}),
});

/** 插件接口：错误文案由服务端给出，带上 plugin_rev 变化通知运行时重读 */
async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(base(`/api/plugins${path}`), {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...init.headers },
  });
  notePluginRev(res.headers.get('x-calends-plugin-rev'));
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  // 页面上的插件已经过时：重读一次，用户看到现状后再决定
  if (res.status === 409 && (body.code === 'write_conflict' || body.code === 'install_conflict')) await loadPlugins();
  if (!res.ok) throw new Error(body.error ?? t('ui.error.requestFailed', { status: res.status }));
  return body;
}

function parseBundle(text: string): Bundle {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(t('plugins.install.badJson'));
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(t('plugins.install.badJson'));
  const o = raw as Record<string, unknown>;
  // 兼容只给清单本身（没有随包资源的主题、语言包、目录与 Webhook）；绝不透传包里的 config、secrets 或 acceptRiskExpansion
  if ('manifest' in o) {
    return {
      manifest: o.manifest,
      ...(o.assets && typeof o.assets === 'object' && !Array.isArray(o.assets) ? { assets: o.assets as Record<string, string> } : {}),
    };
  }
  return { manifest: o };
}

const SCOPE_KEYS: Record<string, string> = {
  'overview:summary': 'overviewSummary',
  'subscriptions:summary': 'subscriptionsSummary',
  'subscriptions:charges': 'subscriptionsCharges',
  'methods:summary': 'methodsSummary',
  'fx:rates': 'fxRates',
  'public:projected': 'publicProjected',
  'people:summary': 'peopleSummary',
  'share:summary': 'shareSummary',
  'share:collections': 'shareCollections',
  'plugin:kv': 'pluginKv',
  'plugin:entity': 'pluginEntity',
  'plugin:records': 'pluginRecords',
  'proposal:write': 'proposalWrite',
  app: 'app',
  public: 'public',
  cron: 'cron',
};

const capLabel = (raw: string) => (Object.hasOwn(SCOPE_KEYS, raw) ? t(`plugins.cap.scope.${SCOPE_KEYS[raw]}`) : raw);

function Capabilities({
  c,
  webhooks,
  config,
}: {
  c: PluginManifest['capabilities'];
  webhooks?: PluginManifest['contributes']['webhooks'];
  config?: Record<string, unknown>;
}) {
  const egress = sendDestinations(c.egress, webhooks, config).map((u) => (u ? { label: u, raw: u, mono: true } : { label: t('plugins.cap.ownAddress') }));
  const rows: Array<[string, Array<{ label: string; raw?: string; mono?: boolean }>, boolean]> = [
    [t('plugins.cap.data'), c.data.map((x) => ({ label: capLabel(x), raw: x })), false],
    [t('plugins.cap.writes'), c.writes.map((x) => ({ label: capLabel(x), raw: x })), false],
    [t('plugins.cap.contexts'), c.contexts.map((x) => ({ label: capLabel(x), raw: x })), false],
    [t('plugins.cap.egress'), egress, egress.length > 0],
  ];
  return (
    <>
      {rows.map(([label, v, warn]) => (
        <Cell key={label} label={label}>
          {v.length ? (
            <span className="plg-cap-list">
              {v.map((item) => (
                <span key={item.raw ?? item.label} className={`plg-cap-chip ${item.mono ? 'mono' : ''} ${warn ? 'warn' : ''}`} title={item.raw}>
                  {item.label}
                </span>
              ))}
            </span>
          ) : (
            <span className="soft">{t('plugins.cap.none')}</span>
          )}
        </Cell>
      ))}
    </>
  );
}

/** added.mcpTools 里是「操作」与「操作:改账动作」：按操作并成一行，写明新用到的动作 */
export function grownTools(added: readonly string[], tools: NonNullable<PluginManifest['contributes']['tools']>): string[] {
  const by = new Map<string, string[]>();
  for (const x of added) {
    const [id, action] = x.split(':');
    by.set(id, [...(by.get(id) ?? []), ...(action ? [t(`plugins.proposal.action.${action}`)] : [])]);
  }
  return [...by].map(([id, actions]) => {
    const own = tools.find((x) => x.id === id);
    const title = own ? titleOf(own.title) : id;
    return actions.length ? `${title}: ${actions.join(', ')}` : title;
  });
}

function RiskCard({ risk, added, tools = [] }: { risk: PluginRisk; added?: Preview['upgrade']; tools?: PluginManifest['contributes']['tools'] }) {
  // 新增的 AI 操作或可读集合：原因类型以前就有时也要说出来
  const grown: RiskReason[] = [
    ...(added?.added.reasons ?? []),
    ...(added?.added.mcpTools?.length ? (['mcp-tools'] as const) : []),
    ...(added?.added.mcpCollections?.length ? (['mcp-records-read'] as const) : []),
  ];
  const reasons = added?.expanded ? [...new Set(grown)] : risk.reasons;
  return (
    <div className={`plg-risk ${risk.highRisk ? 'high' : ''}`} role={risk.highRisk ? 'alert' : undefined}>
      <span className="plg-risk-ico" aria-hidden="true">
        {risk.highRisk ? <CircleAlert size={15} /> : <Check size={14} />}
      </span>
      <div className="plg-risk-body">
        <strong>{risk.highRisk ? t('plugins.risk.high') : t('plugins.risk.low')}</strong>
        {reasons.length === 1 && <p>{t(`plugins.risk.reason.${reasons[0]}`)}</p>}
        {reasons.length > 1 && (
          <ul className="plg-risk-list">
            {reasons.map((r) => (
              <li key={r}>{t(`plugins.risk.reason.${r}`)}</li>
            ))}
          </ul>
        )}
        {added?.expanded && !!added.added.mcpTools?.length && (
          <ul className="plg-risk-list">
            {grownTools(added.added.mcpTools, tools).map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        {added?.expanded && <p>{t('plugins.upgrade.expanded', { from: added.from })}</p>}
      </div>
    </div>
  );
}

/** 待确认的安装：预览结果加上确认后真正执行的安装（官方目录、签名目录、GitHub 与本地包各走自己的接口） */
interface Pending {
  preview: Preview;
  install: (flags: InstallFlags) => Promise<unknown>;
  /** 官方内置包：安装卡显示官方认证标识与内置 SVG 图标 */
  official?: boolean;
  builtinIcon?: boolean;
  /** 本地包：同版本或更低版本时允许显式重装（开发调试） */
  local?: boolean;
  /** GitHub 直装：固定引用 owner/repo@tag，安装卡上标「未审核」 */
  github?: string;
}

function InstallSheet({ pending, hasActiveTheme, onClose }: { pending: Pending; hasActiveTheme: boolean; onClose: () => void }) {
  const { preview } = pending;
  const m = preview.manifest;
  const sum = summarizeContributes(m.contributes);
  const kind = kindOf(sum);
  const iconSrc = pending.builtinIcon && isPluginSvgIcon(m.icon) ? base(`/api/plugins/catalog/${encodeURIComponent(m.id)}/icon`) : undefined;
  const desc = pending.official && OFFICIAL_DESC[m.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[m.id]}`) : m.description;
  const expanded = !!preview.upgrade?.expanded;
  const conflict = !!preview.sourceConflict;
  const flags: InstallFlags = {
    acceptRiskExpansion: expanded,
    acceptSourceChange: conflict,
    allowReinstall: !!pending.local && !!preview.upgrade?.versionNotNewer,
  };
  const firstTheme = !preview.upgrade && !hasActiveTheme ? m.contributes.themes?.[0] : undefined;
  const install = () =>
    run(
      async () => {
        await pending.install(flags);
        // 首次安装主题类插件且当前还没启用插件主题时，直接帮用户切上，装完立刻见效
        if (firstTheme) {
          await call('/active-theme', { method: 'PUT', body: JSON.stringify({ pluginId: m.id, themeId: firstTheme.id }) }).catch(() => undefined);
        }
        resetSandbox(m.id);
        await loadPlugins();
        onClose();
      },
      t(preview.upgrade ? 'plugins.install.upgraded' : 'plugins.install.done'),
    );
  return (
    <Sheet
      narrow
      title={preview.upgrade ? t('plugins.install.upgradeSheetTitle') : t('plugins.install.sheetTitle')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className={`btn ${preview.risk.highRisk || expanded || conflict ? 'danger-solid' : 'primary'}`} onClick={() => void install()}>
            {preview.upgrade ? t('plugins.install.upgrade') : t('plugins.install.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="plg-review-head">
          <IconTile icon={m.icon} iconSrc={iconSrc} kind={kind} sum={sum} />
          <div className="plg-review-meta">
            <div className="plg-review-title">
              <span>{m.name}</span>
              <span className="plg-ver">{preview.upgrade ? `v${preview.upgrade.from} → v${m.version}` : `v${m.version}`}</span>
            </div>
            <div className="plg-mcard-sub">
              {pending.official ? (
                <OfficialBadge />
              ) : pending.github ? (
                <>
                  <UnreviewedBadge />
                  <span className="plg-author">{pending.github}</span>
                </>
              ) : (
                <>
                  {m.author && <span className="plg-author">{m.author}</span>}
                  <span className="plg-pill">{t('plugins.origin.thirdParty')}</span>
                </>
              )}
            </div>
            {desc && <p className="plg-review-desc">{desc}</p>}
          </div>
        </div>
        <RiskCard risk={preview.risk} added={preview.upgrade} tools={preview.manifest.contributes.tools} />
        {conflict && (
          <div className="plg-risk high" role="alert">
            <span className="plg-risk-ico" aria-hidden="true">
              <CircleAlert size={15} />
            </span>
            <div className="plg-risk-body">
              <strong>{t('plugins.install.sourceChanged')}</strong>
            </div>
          </div>
        )}
        <Group>
          <Capabilities c={m.capabilities} webhooks={m.contributes.webhooks} />
          <Cell label={t('plugins.field.tier')}>{t('plugins.tier', { tier: m.tier })}</Cell>
          {m.author && !pending.official && <Cell label={t('plugins.field.author')}>{m.author}</Cell>}
        </Group>
      </div>
    </Sheet>
  );
}

function PasteSheet({ onPreview, onClose }: { onPreview: (text: string) => Promise<void>; onClose: () => void }) {
  const [text, setText] = useState('');
  return (
    <Sheet
      narrow
      title={t('plugins.install.paste')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!text.trim()} onClick={() => void onPreview(text)}>
            {t('plugins.install.next')}
          </button>
        </>
      }
    >
      <textarea
        className="plg-paste"
        aria-label={t('plugins.install.paste')}
        placeholder={'{\n  "manifest": {\n    "id": "dev.example.plugin",\n    "version": "1.0.0"\n  }\n}'}
        spellCheck={false}
        autoFocus
        value={text}
        onChange={(e) => setText(e.currentTarget.value)}
      />
    </Sheet>
  );
}

/** Tier 3 远程钩子（配置弹窗里）：汇率同步与撤回、投递死信；事件投递开关在卡片上 */
function RemoteGroup({ p }: { p: ClientPlugin }) {
  const r = p.tier === 3 ? p.manifest.contributes.remote : undefined;
  const id = encodeURIComponent(p.id);
  const [outbox, setOutbox] = useState<{ enabled: boolean; dead: number } | null>(null);
  const loadOutbox = () => void call<{ enabled: boolean; dead: number }>(`/${id}/outbox`).then(setOutbox, () => setOutbox(null));
  useEffect(() => {
    if (r?.outbox) loadOutbox();
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id, p.updatedAt]);
  const dead = r?.outbox ? (outbox?.dead ?? 0) : 0;
  if (!r || (!r.fxProvider && !dead)) return null;
  const on = p.status === 'enabled';
  const fx = (op: 'sync' | 'rollback') =>
    run(
      async () => {
        const res = await call<{ stored?: boolean; removed?: number }>(`/${id}/fx/${op}`, { method: 'POST', body: '{}' });
        if (op === 'sync' && !res.stored) throw new Error(t('plugins.remote.fxSkipped'));
      },
      t(op === 'sync' ? 'plugins.remote.fxSynced' : 'plugins.remote.fxRolledBack'),
    );
  const deadOp = (op: 'retry' | 'clear') =>
    run(
      async () => {
        await call(`/${id}/outbox${op === 'retry' ? '/retry' : ''}`, { method: op === 'retry' ? 'POST' : 'DELETE', body: op === 'retry' ? '{}' : undefined });
        loadOutbox();
      },
      t(op === 'retry' ? 'plugins.outbox.retried' : 'plugins.outbox.cleared'),
    );
  return (
    <Group title={t('plugins.remote.title')}>
      {r.fxProvider && (
        <Cell label={t('plugins.remote.fx')}>
          <span className="plg-actions">
            <button type="button" className="btn" disabled={!on} onClick={() => void fx('sync')}>
              {t('plugins.remote.fxSync')}
            </button>
            <button type="button" className="btn" onClick={() => void fx('rollback')}>
              {t('plugins.remote.fxRollback')}
            </button>
          </span>
        </Cell>
      )}
      {!!dead && (
        <Cell label={t('plugins.outbox.dead', { count: dead })}>
          <span className="plg-actions">
            <button type="button" className="btn" onClick={() => void deadOp('retry')}>
              {t('plugins.outbox.retry')}
            </button>
            <button type="button" className="btn" onClick={() => void deadOp('clear')}>
              {t('plugins.outbox.clear')}
            </button>
          </span>
        </Cell>
      )}
    </Group>
  );
}

const UnreviewedBadge = () => <span className="badge orange">{t('plugins.market.unreviewed')}</span>;

/** 官方：只认服务端写入的来源（内置官方包与官方签名目录都写成 official），绝不按地址字符串比对 */
const isOfficialPlugin = (p: ClientPlugin) => p.sourceType === 'official';

interface RollbackPreview {
  from: string;
  to: string;
  risk: PluginRisk;
  expanded: boolean;
  added: NonNullable<Preview['upgrade']>['added'];
  assetsComplete: boolean;
  schemaWarnings: Array<{ collection: string; maxSchemaVer: number; revSchemaVer: number | null }>;
  sourceChanged: boolean;
}

/** 回滚确认：旧版本的风险、扩大的权限、资源是否齐全与记录结构警告；确认时回传当前版本号防并发 */
function RollbackSheet({ p, preview, onClose }: { p: ClientPlugin; preview: RollbackPreview; onClose: () => void }) {
  const confirm = () =>
    run(
      async () => {
        await call(`/${encodeURIComponent(p.id)}/rollback`, {
          method: 'POST',
          body: JSON.stringify({ expectedCurrentVersion: preview.from, ...(preview.expanded ? { acceptRiskExpansion: true } : {}) }),
        });
        resetSandbox(p.id);
        await loadPlugins();
        onClose();
      },
      t('plugins.rollback.done', { version: preview.to }),
    );
  const blocked = !preview.assetsComplete;
  return (
    <Sheet
      narrow
      title={t('plugins.rollback.title', { name: p.manifest.name })}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={`btn ${preview.risk.highRisk || preview.expanded ? 'danger-solid' : 'primary'}`}
            disabled={blocked}
            onClick={() => void confirm()}
          >
            {t('plugins.rollback.action')}
          </button>
        </>
      }
    >
      <div className="stack">
        <RiskCard risk={preview.risk} added={{ from: preview.from, expanded: preview.expanded, added: preview.added }} />
        <Group>
          <Cell label={t('plugins.field.version')}>{`${preview.from} → ${preview.to}`}</Cell>
          {blocked && <Cell label={<span style={{ color: 'var(--red)' }}>{t('plugins.rollback.assetsMissing')}</span>} />}
          {preview.sourceChanged && <Cell label={t('plugins.rollback.sourceChanged')} />}
          {preview.schemaWarnings.map((w) => (
            <Cell key={w.collection} label={t('plugins.rollback.schemaNewer', { collection: w.collection })} />
          ))}
        </Group>
      </div>
    </Sheet>
  );
}

// ---------- 分类与图标 ----------

/** 贡献点摘要：每类贡献的条目数，远程钩子再按子项细分（与服务端官方目录的摘要同一套键） */
function summarizeContributes(c: PluginManifest['contributes'] | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(c ?? {})) {
    if (Array.isArray(v)) {
      if (v.length) out[k] = v.length;
    } else if (v && typeof v === 'object') {
      out[k] = 1;
      for (const [rk, rv] of Object.entries(v as Record<string, unknown>)) if (rv) out[`${k}.${rk}`] = 1;
    }
  }
  return out;
}

type Kind = 'theme' | 'page' | 'card' | 'notify' | 'fx' | 'import';
type Category = 'all' | 'appearance' | 'views' | 'notify' | 'data';

/** 按顺序取第一个命中的类型：决定卡片兜底图标与底部标签 */
const KIND_KEYS: Array<[Kind, string[]]> = [
  ['theme', ['themes', 'locales', 'catalogs']],
  ['page', ['surfaces']],
  ['card', ['cards']],
  ['card', ['editorSections', 'actions', 'collections']],
  ['notify', ['webhooks', 'remote.notifyChannel', 'remote.outbox']],
  ['fx', ['remote.fxProvider']],
  ['import', ['remote.importerParser', 'remote.backupStore']],
];
const CATEGORY_KEYS: Record<Exclude<Category, 'all'>, string[]> = {
  appearance: ['themes', 'locales', 'catalogs'],
  views: ['cards', 'surfaces', 'actions', 'editorSections', 'collections'],
  notify: ['webhooks', 'remote.notifyChannel', 'remote.outbox'],
  data: ['remote.importerParser', 'remote.fxProvider', 'remote.backupStore'],
};
const CATEGORIES: Category[] = ['all', 'appearance', 'views', 'notify', 'data'];

const kindOf = (sum: Record<string, number>): Kind => KIND_KEYS.find(([, keys]) => keys.some((k) => sum[k]))?.[0] ?? 'card';
const inCategory = (sum: Record<string, number>, cat: Category) => cat === 'all' || CATEGORY_KEYS[cat].some((k) => sum[k]);

function KindIcon({ kind, sum, size }: { kind: Kind; sum?: Record<string, number>; size: number }) {
  if (kind === 'theme') return <Shapes size={size} />;
  if (kind === 'page') return <Layers size={size} />;
  if (kind === 'notify') return <Waves size={size} />;
  if (kind === 'fx') return <Coins size={size} />;
  if (kind === 'import') return <ArrowDownToLine size={size} />;
  return sum && !sum.cards && sum.surfaces ? <Layers size={size} /> : <ChartPie size={size} />;
}

/** 插件图标：优先随包 SVG（只经 <img> + sandbox CSP 隔离展示），其次清单声明的内置图标白名单，最后按贡献类型兜底 */
function IconTile({ icon, iconSrc, kind, sum }: { icon?: string; iconSrc?: string; kind: Kind; sum?: Record<string, number> }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [iconSrc]);
  const showSvg = !!iconSrc && !broken;
  return (
    <span className={`plg-mcard-icon ${showSvg ? 'plg-mcard-icon-svg' : ''}`} aria-hidden="true">
      {showSvg ? (
        <img className="plg-mcard-svg" src={iconSrc} alt="" draggable={false} loading="lazy" decoding="async" onError={() => setBroken(true)} />
      ) : isPluginBuiltinIcon(icon) ? (
        <Icon name={icon} size={20} />
      ) : (
        <KindIcon kind={kind} sum={sum} size={20} />
      )}
    </span>
  );
}

// ---------- 已安装 ----------

/** 配置弹窗：主题选择、MCP 与事件投递授权、插件配置与密钥、权限、远程钩子与回滚 */
function ConfigSheet({
  p,
  themeValue,
  onTheme,
  onRollback,
  onClose,
}: {
  p: ClientPlugin;
  themeValue: string;
  onTheme: (v: string) => void;
  onRollback?: () => void;
  onClose: () => void;
}) {
  const id = encodeURIComponent(p.id);
  const on = p.status === 'enabled';
  const themes = p.manifest.contributes.themes ?? [];
  const webhooks = p.manifest.contributes.webhooks ?? [];
  const outbox = p.tier === 3 && !!p.manifest.contributes.remote?.outbox;
  const mcp = !!p.manifest.contributes.collections?.some((c) => c.mcpReadable);
  const mcpTools = !!p.manifest.contributes.tools?.length;
  const mcpRead = p.mcpReadEnabled === true;
  const mcpWrite = mcpRead && p.mcpAllowWriteToken === true;
  const schema = p.manifest.config;
  const fields = Object.entries(schema?.properties ?? {}) as Array<[string, JsonSchema]>;
  const webhookFields = webhooks.flatMap((w) => w.fields);
  const remote = p.tier === 3 && !!p.manifest.contributes.remote;
  const secretKeys = [...new Set([...webhookFields.filter((f) => f.secret).map((f) => f.key), ...(remote ? ['signingSecret'] : [])])];
  const plainWebhook = webhookFields.filter((f) => !f.secret && !Object.hasOwn(schema?.properties ?? {}, f.key));
  const hasConfig = fields.length > 0 || secretKeys.length > 0 || plainWebhook.length > 0;
  const [config, setConfig] = useState<Record<string, unknown>>(p.config);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const dirty = hasConfig && (JSON.stringify(config) !== JSON.stringify(p.config) || Object.values(secrets).some((v) => v.length > 0));
  const setField = (k: string, v: unknown) =>
    setConfig((c) => {
      const next = { ...c };
      if (v === undefined) delete next[k];
      else next[k] = v;
      return next;
    });
  const saveConfig = () =>
    run(async () => {
      const body: { etag: string; config: Record<string, unknown>; secrets?: Record<string, string> } = { etag: p.etag, config };
      const filled = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.length > 0));
      if (Object.keys(filled).length) body.secrets = filled;
      await call(`/${id}/config`, { method: 'PUT', body: JSON.stringify(body) });
      setSecrets({});
      await loadPlugins();
      onClose();
    }, t('plugins.config.saved'));
  const test = (webhookId: string) =>
    run(async () => {
      const r = await call<{ sent: boolean; reason?: string }>(`/${id}/webhook/test`, { method: 'POST', body: JSON.stringify({ webhookId }) });
      if (!r.sent) throw new Error(r.reason ?? t('plugins.webhook.failed'));
    }, t('plugins.webhook.sent'));
  const saveMcp = (readEnabled: boolean, allowWriteToken: boolean) =>
    run(async () => {
      await call(`/${id}/mcp`, { method: 'PUT', body: JSON.stringify({ etag: p.etag, readEnabled, allowWriteToken }) });
      await loadPlugins();
    }, t('plugins.config.saved'));
  const saveMcpTools = (enabled: boolean) =>
    run(async () => {
      await call(`/${id}/mcp/tools`, { method: 'PUT', body: JSON.stringify({ etag: p.etag, enabled }) });
      await loadPlugins();
    }, t('plugins.config.saved'));
  const setDelivery = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/outbox/enabled`, { method: 'PUT', body: JSON.stringify({ etag: p.etag, enabled }) });
        await loadPlugins();
      },
      t(enabled ? 'plugins.outbox.on' : 'plugins.outbox.off'),
    );
  return (
    <Sheet
      narrow
      title={t('plugins.config.sheetTitle', { name: p.manifest.name })}
      onClose={onClose}
      foot={
        hasConfig ? (
          <>
            <button type="button" className="btn" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn primary" disabled={!dirty} onClick={() => void saveConfig()}>
              {t('common.save')}
            </button>
          </>
        ) : undefined
      }
    >
      <div className="stack">
        {themes.length > 0 && (
          <Group>
            <Cell label={t('plugins.theme.title')}>
              <Picker
                value={themeValue.startsWith(`${p.id}\n`) ? themeValue : ''}
                ariaLabel={t('plugins.theme.title')}
                options={[{ value: '', label: t('plugins.theme.default') }, ...themes.map((x) => ({ value: `${p.id}\n${x.id}`, label: x.name }))]}
                onChange={onTheme}
              />
            </Cell>
          </Group>
        )}
        {hasConfig && (
          <Group>
            {fields.map(([k, s]) => (
              <SchemaField key={k} k={k} schema={s} value={config[k]} onChange={(v) => setField(k, v)} />
            ))}
            {plainWebhook.map((f) => (
              <SchemaField key={f.key} k={f.key} schema={{ type: 'string', title: f.label }} value={config[f.key]} onChange={(v) => setField(f.key, v)} />
            ))}
            {secretKeys.map((k) => {
              const label = k === 'signingSecret' && remote ? t('plugins.remote.signingSecret') : (webhookFields.find((f) => f.key === k)?.label ?? k);
              const isSet = p.secrets.some((s) => s.key === k);
              return (
                <Cell key={k} label={label}>
                  <input
                    type="password"
                    aria-label={label}
                    autoComplete="off"
                    placeholder={isSet ? t('plugins.config.secretSet') : t('plugins.config.enterValue')}
                    value={secrets[k] ?? ''}
                    onChange={(e) => {
                      // 更新函数可能延后执行，那时 currentTarget 已清空：先取值
                      const { value } = e.currentTarget;
                      setSecrets((s) => ({ ...s, [k]: value }));
                    }}
                  />
                </Cell>
              );
            })}
          </Group>
        )}
        {(mcp || mcpTools) && (
          <Group title={t('plugins.mcp.title')}>
            {mcpTools && (
              <Cell label={t('plugins.mcp.tools')}>
                <Toggle label={t('plugins.mcp.tools')} checked={p.mcpToolsEnabled === true} onChange={(v) => void saveMcpTools(v)} />
              </Cell>
            )}
            {mcp && (
              <Cell label={t('plugins.mcp.read')}>
                <Toggle label={t('plugins.mcp.read')} checked={mcpRead} onChange={(v) => void saveMcp(v, v && mcpWrite)} />
              </Cell>
            )}
            {mcpRead && (
              <Cell label={t('plugins.mcp.writeToken')}>
                <Toggle label={t('plugins.mcp.writeToken')} checked={mcpWrite} onChange={(v) => void saveMcp(true, v)} />
              </Cell>
            )}
          </Group>
        )}
        {outbox && (
          <Group>
            <Cell label={t('plugins.outbox.title')}>
              <Toggle label={t('plugins.outbox.title')} checked={p.outboxEnabled === true} disabled={!on} onChange={(v) => void setDelivery(v)} />
            </Cell>
          </Group>
        )}
        {webhooks.length > 0 && (
          <Group>
            {webhooks.map((w) => (
              <Cell key={w.id} label={w.name}>
                <button type="button" className="btn" disabled={!on} onClick={() => void test(w.id)}>
                  {t('plugins.webhook.test')}
                </button>
              </Cell>
            ))}
          </Group>
        )}
        <Group title={t('plugins.cap.title')}>
          <Capabilities c={p.manifest.capabilities} webhooks={webhooks} config={p.config} />
        </Group>
        <RemoteGroup p={p} />
        {onRollback && p.hasRollback && (
          <Group>
            <Cell label={t('plugins.rollback.to', { version: p.rollbackVersion ?? '' })} onClick={onRollback}>
              <RotateCcw size={15} />
            </Cell>
          </Group>
        )}
      </div>
    </Sheet>
  );
}

/** Calends 官方认证标识：无底色，绿色盾牌对勾 + 绿色文字 */
function OfficialBadge() {
  return (
    <span className="plg-official">
      <svg
        className="plg-verified-mark"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
        <path d="m9 12 2 2 4-4" />
      </svg>
      <span>{t('plugins.market.officialBy')}</span>
    </span>
  );
}

function InstalledCard({
  p,
  themeValue,
  onTheme,
  focused,
  official,
  revoked,
  onUpdate,
  onUninstall,
}: {
  p: ClientPlugin;
  themeValue: string;
  onTheme: (v: string) => void;
  focused: boolean;
  official: boolean;
  revoked: boolean;
  /** 有可用更新且知道从哪里装时给出：一键打开更新确认卡 */
  onUpdate?: () => void;
  onUninstall: () => Promise<void>;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [focused]);
  const id = encodeURIComponent(p.id);
  const sum = summarizeContributes(p.manifest.contributes);
  const kind: Kind = kindOf(sum);
  const icon = p.manifest.icon;
  const iconSrc = p.status !== 'missing_assets' && isPluginSvgIcon(icon) ? base(`/api/plugins/${id}/assets/${icon}`) : undefined;
  const on = p.status === 'enabled';
  const [rollback, setRollback] = useState<RollbackPreview | null>(null);
  const [config, setConfig] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const previewRollback = () => {
    setConfig(false);
    void call<RollbackPreview>(`/${id}/rollback/preview`).then(setRollback, (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error'));
  };
  const toggle = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/enabled`, { method: 'PUT', body: JSON.stringify({ etag: p.etag, enabled }) });
        if (!enabled) resetSandbox(p.id);
        await loadPlugins();
      },
      t(enabled ? 'plugins.enabled' : 'plugins.disabled'),
    );
  // 状态条只在异常告警（已吊销、出错、文件缺失）或有新版本时出现；正常停用由右上角开关与柔和降暗表达
  const alert = revoked
    ? t('plugins.market.revoked')
    : p.lastError === 'invalid_manifest'
      ? t('plugins.status.unsupported')
      : p.status === 'error' || p.status === 'missing_assets'
        ? t(`plugins.status.${p.status}`)
        : undefined;
  const update = p.availableUpdate && !revoked ? t('plugins.market.updateTo', { version: p.availableUpdate.version }) : undefined;
  const desc = official && OFFICIAL_DESC[p.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[p.id]}`) : p.manifest.description;
  // 装好就能去的地方：整页、合租页的独立模式，或合租页的视图切换
  const surfaces = on ? (p.manifest.contributes.surfaces ?? []) : [];
  const first = (['nav.page', 'family.mode', 'family.view'] as const).flatMap((slot) => surfaces.filter((x) => x.slot === slot))[0];
  const openHref = !first
    ? undefined
    : href(first.slot === 'nav.page' ? pluginPagePath(p.id, first.id) : first.slot === 'family.mode' ? familyViewPath(p.id, first.id) : 'family');
  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, label, [role="switch"]')) return;
    setDetailOpen(true);
  };
  return (
    <article ref={ref} className={`plg-mcard plg-icard plg-clickable ${!on ? 'off' : ''} ${focused ? 'plg-focus' : ''}`} onClick={onCardClick}>
      <div className="plg-mcard-head">
        <IconTile icon={icon} iconSrc={iconSrc} kind={kind} sum={sum} />
        <div className="plg-mcard-meta">
          <div className="plg-mcard-title" title={p.manifest.name}>
            {p.manifest.name}
          </div>
          <div className="plg-mcard-sub">
            {official ? <OfficialBadge /> : <span className="plg-pill">{t('plugins.origin.thirdParty')}</span>}
            {p.sourceType === 'github' && <span className="plg-pill plg-pill-warn">{t('plugins.market.unreviewed')}</span>}
          </div>
        </div>
        <Toggle label={t('plugins.field.enabled')} checked={on} onChange={(v) => void toggle(v)} />
      </div>
      <p className="plg-mcard-desc">{desc}</p>
      {(alert || update) && (
        <div className={`plg-strip ${alert ? 'plg-strip-alert' : 'plg-strip-update'}`}>
          {alert ? <CircleAlert size={14} /> : <ArrowUp size={14} />}
          <span>{alert ?? update}</span>
        </div>
      )}
      <div className="plg-mcard-foot">
        <span className="plg-icard-meta">
          <span className="plg-kind">{t(`plugins.kind.${kind}`)}</span>
          <span className="plg-ver">v{p.version}</span>
        </span>
        <span className="plg-icard-actions">
          {onUpdate && p.availableUpdate && !revoked && (
            <button type="button" className="plg-mcard-btn plg-mcard-btn-update" onClick={onUpdate}>
              {t('plugins.install.upgrade')}
            </button>
          )}
          {openHref && (
            <a className="plg-icard-btn" href={openHref}>
              <ArrowUpRight size={13} />
              {t('files.open')}
            </a>
          )}
          <button
            type="button"
            className="plg-icard-btn"
            onClick={() => setConfig(true)}
            aria-label={t('plugins.config.title')}
            title={t('plugins.config.title')}
          >
            <Settings2 size={13} />
            {t('plugins.config.title')}
          </button>
          <QuietUninstall onUninstall={onUninstall} />
        </span>
      </div>
      {detailOpen && (
        <PluginDetailSheet
          id={p.id}
          name={p.manifest.name}
          version={p.version}
          tier={p.tier}
          official={official}
          author={p.manifest.author}
          github={p.sourceType === 'github' ? p.sourceRef?.replace(/^github:/i, '') : undefined}
          desc={desc}
          icon={icon}
          iconSrc={iconSrc}
          kind={kind}
          sum={sum}
          risk={p.risk}
          capabilities={p.manifest.capabilities}
          webhooks={p.manifest.contributes.webhooks}
          config={p.config}
          state={onUpdate && p.availableUpdate && !revoked ? 'update' : 'installed'}
          onInstall={() => {
            setDetailOpen(false);
            onUpdate?.();
          }}
          onUninstall={() => {
            setDetailOpen(false);
            void onUninstall();
          }}
          onConfigure={() => {
            setDetailOpen(false);
            setConfig(true);
          }}
          onClose={() => setDetailOpen(false)}
        />
      )}
      {config && (
        <ConfigSheet
          key={p.updatedAt}
          p={p}
          themeValue={themeValue}
          onTheme={onTheme}
          onRollback={p.hasRollback ? previewRollback : undefined}
          onClose={() => setConfig(false)}
        />
      )}
      {rollback && <RollbackSheet p={p} preview={rollback} onClose={() => setRollback(null)} />}
    </article>
  );
}

// ---------- 插件市场 ----------

interface CatalogItem {
  id: string;
  name: string;
  version: string;
  tier: 1 | 2 | 3;
  description?: string;
  author?: string;
  icon?: string;
  capabilities?: PluginManifest['capabilities'];
  /** 官方目录给出的贡献点摘要；签名目录条目从 manifest 现算 */
  contributes?: Record<string, number>;
  manifest?: PluginManifest;
  risk: PluginRisk;
}
interface RegistryEntry extends CatalogItem {
  origin: 'third-party' | 'official';
}
/** 合并后的官方条目：同一 ID 取版本更高的那份，并记下从哪里装（内置包或官方签名目录） */
interface OfficialItem extends CatalogItem {
  via: 'builtin' | 'registry';
}
interface Catalog {
  official: CatalogItem[];
  registryConfigured: boolean;
  officialRegistry: { stale: boolean; url?: string; expired?: boolean; entries: RegistryEntry[] } | null;
  revokedInstalled: string[];
}
interface RegistrySrc {
  registryUrl?: string;
  publicKey?: string;
  /** 官方签名目录：地址与公钥由服务端配置 */
  official?: true;
}
type Tab = 'browse' | 'installed';

/** 官方插件的本地化简介与详情指南键；目录里没有对应文案的插件回落到清单自带说明 */
const OFFICIAL_DESC: Record<string, string> = {
  'nord-theme': 'nordTheme',
  'monthly-budget-card': 'monthlyBudgetCard',
  'carpool-bundle': 'carpoolBundle',
  'carpool-calendar': 'carpoolCalendar',
};

/** 插件详情弹窗：说明插件的作用、适用场景与完整权限范围，点开卡片预览后再决定是否安装 */
function PluginDetailSheet({
  id,
  name,
  version,
  tier,
  official,
  author,
  github,
  desc,
  icon,
  iconSrc,
  kind,
  sum,
  risk,
  capabilities,
  webhooks,
  config,
  state,
  onInstall,
  onUninstall,
  onConfigure,
  onClose,
}: {
  id: string;
  name: string;
  version: string;
  tier: 1 | 2 | 3;
  official: boolean;
  author?: string;
  github?: string;
  desc?: string;
  icon?: string;
  iconSrc?: string;
  kind: Kind;
  sum: Record<string, number>;
  risk: PluginRisk;
  capabilities?: PluginManifest['capabilities'];
  webhooks?: PluginManifest['contributes']['webhooks'];
  config?: Record<string, unknown>;
  state: CardState;
  onInstall: () => void;
  onUninstall: () => void;
  onConfigure?: () => void;
  onClose: () => void;
}) {
  const guideKey = official ? OFFICIAL_DESC[id] : undefined;
  return (
    <Sheet
      label={name}
      onClose={onClose}
      header={
        <div className="plg-detail-head">
          <IconTile icon={icon} iconSrc={iconSrc} kind={kind} sum={sum} />
          <div className="plg-detail-head-meta">
            <h3>{name}</h3>
            <div className="plg-mcard-sub">
              {official ? (
                <OfficialBadge />
              ) : (
                <>
                  {author && <span className="plg-author">{author}</span>}
                  {github && <span className="plg-pill plg-pill-warn">{t('plugins.market.unreviewed')}</span>}
                  <span className="plg-pill">{t('plugins.origin.thirdParty')}</span>
                </>
              )}
            </div>
          </div>
          <CardButton state={state} onInstall={onInstall} onUninstall={onUninstall} />
        </div>
      }
      foot={
        <>
          {onConfigure && (
            <button type="button" className="btn" onClick={onConfigure}>
              {t('plugins.config.title')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {t('ui.close')}
          </button>
        </>
      }
    >
      <div className="stack">
        {desc && <p className="plg-detail-lead">{desc}</p>}
        <div className="plg-detail-meta">
          <div className="plg-detail-stat">
            <span>{t('plugins.field.version')}</span>
            <strong className="plg-ver">v{version}</strong>
          </div>
          <div className="plg-detail-stat">
            <span>{t('plugins.detail.type')}</span>
            <strong>{t(`plugins.kind.${kind}`)}</strong>
          </div>
          <div className="plg-detail-stat">
            <span>{t('plugins.detail.risk')}</span>
            <strong className={risk.highRisk ? 'plg-detail-risk-high' : ''}>
              {risk.highRisk ? t('plugins.risk.high') : t('plugins.risk.low')} ({t('plugins.tier', { tier })})
            </strong>
          </div>
        </div>
        {guideKey && (
          <div className="plg-detail-doc">
            <section>
              <h4>{t('plugins.detail.what')}</h4>
              <ul>
                <li>{t(`plugins.detail.guide.${guideKey}.what1`)}</li>
                <li>{t(`plugins.detail.guide.${guideKey}.what2`)}</li>
              </ul>
            </section>
            <section>
              <h4>{t('plugins.detail.when')}</h4>
              <ul>
                <li>{t(`plugins.detail.guide.${guideKey}.when1`)}</li>
                <li>{t(`plugins.detail.guide.${guideKey}.when2`)}</li>
              </ul>
            </section>
          </div>
        )}
        {risk.highRisk && <RiskCard risk={risk} />}
        {capabilities && (
          <Group title={t('plugins.cap.title')}>
            <Capabilities c={capabilities} webhooks={webhooks} config={config} />
          </Group>
        )}
        <p className="plg-detail-note">{t(official ? 'plugins.detail.officialNote' : 'plugins.detail.thirdPartyNote')}</p>
      </div>
    </Sheet>
  );
}

/** 目录版本比已装的高才提示更新（与服务端每日检查同一套语义化版本比较） */
const newerVersion = (next: string, cur: string): boolean => compareSemverLoose(next, cur) > 0;

const contribOf = (item: CatalogItem) => item.contributes ?? summarizeContributes(item.manifest?.contributes);
const descOf = (item: CatalogItem, official: boolean) =>
  official && OFFICIAL_DESC[item.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[item.id]}`) : item.description;
const matches = (q: string, ...fields: Array<string | undefined>) => !q || fields.some((f) => f?.toLowerCase().includes(q));

type CardState = 'install' | 'update' | 'installed';

/** 已安装卡片底部的轻量化两步卸载按钮：浅红带垃圾桶图标，先点一次进入确认态，防双击误触 */
function QuietUninstall({ onUninstall }: { onUninstall: () => Promise<void> }) {
  const { armed, arm, disarm, ready } = useArmed();
  return (
    <button
      type="button"
      className={`plg-icard-del ${armed ? 'armed' : ''}`}
      onBlur={disarm}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && armed) {
          e.stopPropagation();
          disarm();
        }
      }}
      onClick={() => {
        if (!armed) return arm();
        if (!ready()) return;
        disarm();
        void onUninstall();
      }}
    >
      <Icon name="trash" size={13} />
      {armed ? t('plugins.uninstallConfirm') : t('plugins.uninstall')}
    </button>
  );
}

function CardButton({ state, onInstall, onUninstall }: { state: CardState; onInstall: () => void; onUninstall?: () => void }) {
  const { armed, arm, disarm, ready } = useArmed();
  if (state === 'installed') {
    if (armed && onUninstall) {
      return (
        <button
          type="button"
          className="plg-mcard-btn plg-mcard-btn-confirm"
          onBlur={disarm}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              disarm();
            }
          }}
          onClick={() => {
            if (!ready()) return;
            disarm();
            onUninstall();
          }}
        >
          <Icon name="trash" size={13} />
          {t('plugins.uninstallConfirm')}
        </button>
      );
    }
    return (
      <button type="button" className="plg-mcard-btn plg-mcard-btn-done" onClick={() => onUninstall && arm()}>
        <span className="plg-done-idle">
          <Check size={13} />
          {t('plugins.market.installed')}
        </span>
        <span className="icon-text plg-done-hover">
          <Icon name="trash" size={13} />
          {t('plugins.uninstall')}
        </span>
      </button>
    );
  }
  return (
    <button type="button" className={`plg-mcard-btn ${state === 'update' ? 'plg-mcard-btn-update' : ''}`} onClick={onInstall}>
      {state === 'update' ? <ArrowUp size={13} /> : <ArrowDownToLine size={13} />}
      {state === 'update' ? t('plugins.install.upgrade') : t('plugins.install.confirm')}
    </button>
  );
}

function MarketCard({
  icon,
  iconSrc,
  kind,
  sum,
  title,
  sub,
  desc,
  foot,
  button,
  onOpen,
}: {
  icon?: string;
  iconSrc?: string;
  kind: Kind;
  sum?: Record<string, number>;
  title: string;
  sub: ReactNode;
  desc?: string;
  foot: ReactNode;
  button: ReactNode;
  onOpen?: () => void;
}) {
  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    if (!onOpen || (e.target as HTMLElement).closest('button, a, input, label, [role="switch"]')) return;
    onOpen();
  };
  return (
    <article className={`plg-mcard ${onOpen ? 'plg-clickable' : ''}`} onClick={onCardClick}>
      <div className="plg-mcard-head">
        <IconTile icon={icon} iconSrc={iconSrc} kind={kind} sum={sum} />
        <div className="plg-mcard-meta">
          <div className="plg-mcard-title" title={title}>
            {title}
          </div>
          <div className="plg-mcard-sub">{sub}</div>
        </div>
        {button}
      </div>
      <p className="plg-mcard-desc">{desc}</p>
      <div className="plg-mcard-foot">
        <span className="plg-kind">{t(`plugins.kind.${kind}`)}</span>
        <span className="plg-mcard-foot-r">{foot}</span>
      </div>
    </article>
  );
}

function MarketRow({
  item,
  official,
  builtinIcon,
  originKey,
  installed,
  onInstall,
  onUninstall,
}: {
  item: CatalogItem;
  official: boolean;
  /** 官方内置包可走同源 /catalog/:id/icon 隔离读取随包 SVG；第三方未安装前绝不发外链请求 */
  builtinIcon?: boolean;
  /** 这个列表的来源归属（与服务端 sourceOriginKey 同一套规则） */
  originKey: string;
  installed: ClientPlugin | undefined;
  onInstall: () => void;
  onUninstall: () => void;
}) {
  const [detailOpen, setDetailOpen] = useState(false);
  const sameOrigin = !!installed && pluginSourceOriginKey(installed.sourceType, installed.sourceRef) === originKey;
  const update = sameOrigin && newerVersion(item.version, installed.version);
  const sum = contribOf(item);
  const kind = kindOf(sum);
  const icon = item.icon ?? item.manifest?.icon;
  const iconSrc = isPluginSvgIcon(icon)
    ? sameOrigin && installed.status !== 'missing_assets' && isPluginSvgIcon(installed.manifest.icon)
      ? base(`/api/plugins/${encodeURIComponent(installed.id)}/assets/${installed.manifest.icon}`)
      : builtinIcon
        ? base(`/api/plugins/catalog/${encodeURIComponent(item.id)}/icon`)
        : undefined
    : undefined;
  const desc = descOf(item, official);
  const state: CardState = !sameOrigin ? 'install' : update ? 'update' : 'installed';
  const capabilities = item.capabilities ?? item.manifest?.capabilities ?? installed?.manifest.capabilities;
  return (
    <>
      <MarketCard
        icon={icon}
        iconSrc={iconSrc}
        kind={kind}
        sum={sum}
        title={item.name}
        desc={desc}
        onOpen={() => setDetailOpen(true)}
        sub={
          official ? (
            <OfficialBadge />
          ) : (
            <>
              {item.author && <span className="plg-author">{item.author}</span>}
              <span className="plg-pill">{t('plugins.origin.thirdParty')}</span>
            </>
          )
        }
        foot={<span className="plg-ver">v{item.version}</span>}
        button={<CardButton state={state} onInstall={onInstall} onUninstall={onUninstall} />}
      />
      {detailOpen && (
        <PluginDetailSheet
          id={item.id}
          name={item.name}
          version={item.version}
          tier={item.tier}
          official={official}
          author={item.author}
          desc={desc}
          icon={icon}
          iconSrc={iconSrc}
          kind={kind}
          sum={sum}
          risk={item.risk}
          capabilities={capabilities}
          webhooks={(item.manifest ?? installed?.manifest)?.contributes.webhooks}
          config={installed?.config}
          state={state}
          onInstall={() => {
            setDetailOpen(false);
            onInstall();
          }}
          onUninstall={() => {
            setDetailOpen(false);
            onUninstall();
          }}
          onClose={() => setDetailOpen(false)}
        />
      )}
    </>
  );
}

/** GitHub 固定 Tag：[github:]owner/repo@v1.2.3（与服务端 parsePinnedRef 一致）；分支、提交号与 latest 都不收 */
const GITHUB_REF_RE = /^(?:github:)?[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}@v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i;

function GithubSheet({
  initial,
  onPreview,
  onFile,
  onPaste,
  onRegistry,
  onClose,
}: {
  initial: string;
  onPreview: (ref: string) => Promise<void>;
  onFile?: () => void;
  onPaste?: () => void;
  onRegistry?: () => void;
  onClose: () => void;
}) {
  const [ref, setRef] = useState(initial);
  const ok = GITHUB_REF_RE.test(ref.trim());
  const manual = !initial && !!onFile && !!onPaste;
  return (
    <Sheet
      narrow
      title={manual ? t('plugins.install.section') : t('plugins.github.install')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!ok} onClick={() => void onPreview(ref.trim())}>
            {t('plugins.install.next')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group title={manual ? t('plugins.github.install') : undefined}>
          <Cell label={t('plugins.github.ref')}>
            <input
              aria-label={t('plugins.github.ref')}
              autoComplete="off"
              spellCheck={false}
              placeholder="github:owner/repo@v1.2.3"
              value={ref}
              onChange={(e) => setRef(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && ok) void onPreview(ref.trim());
              }}
            />
          </Cell>
        </Group>
        {manual && (
          <Group>
            <Cell
              label={t('plugins.install.file')}
              onClick={() => {
                onClose();
                onFile();
              }}
            />
            <Cell
              label={t('plugins.install.paste')}
              onClick={() => {
                onClose();
                onPaste();
              }}
            />
            {onRegistry && (
              <Cell
                label={t('plugins.registry.custom')}
                onClick={() => {
                  onClose();
                  onRegistry();
                }}
              />
            )}
          </Group>
        )}
      </div>
    </Sheet>
  );
}

function RegistrySheet({ onLoad, onClose }: { onLoad: (src: RegistrySrc) => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  return (
    <Sheet
      narrow
      title={t('plugins.registry.custom')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!url.trim() || !key.trim()}
            onClick={() => void onLoad({ registryUrl: url.trim(), publicKey: key.trim() })}
          >
            {t('plugins.registry.load')}
          </button>
        </>
      }
    >
      <Group>
        <Cell label={t('plugins.registry.url')}>
          <input
            type="url"
            aria-label={t('plugins.registry.url')}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            placeholder="registry.example.com/plugins.json"
            value={url}
            onChange={(e) => setUrl(e.currentTarget.value)}
          />
        </Cell>
        <Cell label={t('plugins.registry.key')}>
          <input
            aria-label={t('plugins.registry.key')}
            autoComplete="off"
            spellCheck={false}
            placeholder="Ed25519 base64"
            value={key}
            onChange={(e) => setKey(e.currentTarget.value)}
          />
        </Cell>
      </Group>
    </Sheet>
  );
}

function SectionHead({ title, count, stale, extra }: { title: string; count?: number; stale?: boolean; extra?: ReactNode }) {
  return (
    <div className="plg-section-head">
      <h2>{title}</h2>
      {count !== undefined && <span className="plg-count">{count}</span>}
      {stale && <span className="plg-pill">{t('plugins.market.stale')}</span>}
      {extra}
    </div>
  );
}

const focusParam = () => {
  try {
    return new URLSearchParams(location.search).get('plugin') ?? '';
  } catch {
    return '';
  }
};

export function PluginsSettings() {
  const snap = usePlugins();
  const file = useRef<HTMLInputElement>(null);
  const [focus, setFocus] = useState(focusParam);
  const [tab, setTab] = useState<Tab>(() => (focusParam() ? 'installed' : 'browse'));
  useEffect(() => {
    if (!focus) return;
    if (location.search.includes('plugin=')) history.replaceState(null, '', location.pathname);
    const timer = setTimeout(() => setFocus(''), 2400);
    return () => clearTimeout(timer);
  }, [focus]);
  const [category, setCategory] = useState<Category>('all');
  const [paste, setPaste] = useState(false);
  const [customSrc, setCustomSrc] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [registry, setRegistry] = useState<{ src: RegistrySrc; name: string; url: string; entries: RegistryEntry[] } | null>(null);
  const [github, setGithub] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const safe = safeMode();
  useEffect(() => {
    void call<Catalog>('/catalog').then(setCatalog, () =>
      setCatalog({ official: [], registryConfigured: false, officialRegistry: null, revokedInstalled: [] }),
    );
  }, []);
  const fail = (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error');
  const post = (path: string, body: unknown) => call<Preview>(path, { method: 'POST', body: JSON.stringify(body) });
  const previewLocal = async (text: string) => {
    try {
      const bundle = parseBundle(text);
      const preview = await post('/preview', bundle);
      setPaste(false);
      setPending({
        preview,
        local: true,
        install: (flags) =>
          post('/install', {
            manifest: bundle.manifest,
            ...(bundle.assets ? { assets: bundle.assets } : {}),
            ...flagBody(flags),
          }),
      });
    } catch (e) {
      fail(e);
    }
  };
  const previewOfficial = async (id: string) => {
    try {
      const path = `/catalog/${encodeURIComponent(id)}`;
      const preview = await post(`${path}/preview`, {});
      setPending({ preview, official: true, builtinIcon: true, install: (flags) => post(`${path}/install`, flagBody(flags)) });
    } catch (e) {
      fail(e);
    }
  };
  const previewRegistry = async (src: RegistrySrc, id: string) => {
    try {
      const preview = await call<Preview & { bundleSha256: string }>('/registry/preview', { method: 'POST', body: JSON.stringify({ ...src, id }) });
      const expectedBundleSha256 = preview.bundleSha256;
      setPending({
        preview,
        official: !!src.official,
        builtinIcon: !!src.official && builtinIds.has(id),
        install: (flags) => post('/registry/install', { ...src, id, expectedBundleSha256, ...flagBody(flags) }),
      });
    } catch (e) {
      fail(e);
    }
  };
  const previewGithub = async (ref: string) => {
    try {
      const preview = await call<Preview & { tag: string; bundleSha256: string; sourceRef: string }>('/github/preview', {
        method: 'POST',
        body: JSON.stringify({ ref }),
      });
      const { tag: expectedTag, bundleSha256: expectedBundleSha256 } = preview;
      setGithub(null);
      setPending({
        preview,
        github: preview.sourceRef.replace(/^github:/i, ''),
        install: (flags) => post('/github/install', { ref, expectedTag, expectedBundleSha256, ...flagBody(flags) }),
      });
    } catch (e) {
      fail(e);
    }
  };
  const loadRegistry = async (src: RegistrySrc) => {
    try {
      const r = await call<{ registry: { name: string; url: string; entries: RegistryEntry[] } }>('/registry/fetch', {
        method: 'POST',
        body: JSON.stringify(src),
      });
      setRegistry({ src, name: r.registry.name, url: r.registry.url, entries: r.registry.entries });
      setCustomSrc(false);
    } catch (e) {
      fail(e);
    }
  };
  const uninstallPlugin = (pluginId: string) =>
    run(async () => {
      await call(`/${encodeURIComponent(pluginId)}`, { method: 'DELETE' });
      resetSandbox(pluginId);
      await loadPlugins();
    }, t('plugins.uninstalled'));
  const theme = snap.activeTheme ? `${snap.activeTheme.pluginId}\n${snap.activeTheme.themeId}` : '';
  const setTheme = (v: string) =>
    run(async () => {
      const [pluginId, themeId] = v ? v.split('\n') : [];
      await call('/active-theme', { method: 'PUT', body: JSON.stringify(v ? { pluginId, themeId } : { pluginId: null }) });
      await loadPlugins();
    }, t('plugins.theme.saved'));
  const byId = (id: string) => snap.plugins.find((p) => p.id === id);
  // 官方：内置的与官方签名目录里的按 ID 合并，同一插件取版本更高的那份（目录里的新版内置插件可以直接升级）；过期目录不提供安装
  const officialItems = new Map<string, OfficialItem>();
  for (const b of catalog?.official ?? []) officialItems.set(b.id, { ...b, via: 'builtin' });
  if (!catalog?.officialRegistry?.expired)
    for (const e of catalog?.officialRegistry?.entries ?? []) {
      const cur = officialItems.get(e.id);
      if (!cur || compareSemverLoose(e.version, cur.version) > 0) officialItems.set(e.id, { ...e, via: 'registry' });
    }
  const official = [...officialItems.values()];
  const installOfficial = (item: OfficialItem) => (item.via === 'builtin' ? previewOfficial(item.id) : previewRegistry({ official: true }, item.id));
  const revoked = new Set(catalog?.revokedInstalled ?? []);
  /** 已装插件的一键更新：官方走合并后的官方条目，GitHub 按原仓库与新 Tag；其余来源到市场里装 */
  const updateFor = (p: ClientPlugin): (() => void) | undefined => {
    const u = p.availableUpdate;
    if (!u) return undefined;
    if (u.source === 'official' && p.sourceType === 'official') {
      const item = officialItems.get(p.id);
      return item ? () => void installOfficial(item) : undefined;
    }
    const repo = /^github:([^/@\s]+\/[^/@\s]+)@/.exec(p.sourceRef ?? '')?.[1];
    if (u.source === 'github' && u.tag && repo) return () => void previewGithub(`${repo}@${u.tag}`);
    return undefined;
  };
  const builtinIds = new Set((catalog?.official ?? []).map((b) => b.id));
  const totalBrowse = official.length + (registry?.entries.length ?? 0);
  // 插件数量不足一屏（< 12）时，隐藏搜索框与分类下拉，直接呈现清爽的卡片网格
  const showBrowseTools = totalBrowse >= 12;
  const activeCategory: Category = showBrowseTools ? category : 'all';
  // 本地筛选：市场默认只展示官方精选；用户主动通过「+ 安装 -> 自定义目录源」加载第三方目录时一并展示
  const q = showBrowseTools ? query.trim().toLowerCase() : '';
  const searchOk = (item: CatalogItem, isOfficial: boolean) => matches(q, item.name, item.id, item.author, descOf(item, isOfficial));
  const officialPool = official.filter((i) => searchOk(i, true));
  const registryPool = (registry?.entries ?? []).filter((i) => searchOk(i, false));
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, [...officialPool, ...registryPool].filter((i) => inCategory(contribOf(i), c)).length])) as Record<
    Category,
    number
  >;
  const officialShown = officialPool.filter((i) => inCategory(contribOf(i), activeCategory));
  const registryShown = registryPool.filter((i) => inCategory(contribOf(i), activeCategory));
  const showRegistry = !!registry && (registryShown.length > 0 || (!q && activeCategory === 'all'));
  const nothing = !officialShown.length && !showRegistry;

  return (
    <>
      <Toolbar
        title={
          <span className="plg-title">
            <a className="icon-btn" href={href('settings')} aria-label={t('plugins.back')} title={t('plugins.back')}>
              <ArrowLeft size={16} />
            </a>
            {t('plugins.title')}
          </span>
        }
        onAdd={() => setGithub('')}
        addLabel={t('plugins.install.section')}
      >
        {tab === 'browse' && (showBrowseTools || !!query) && (
          <label className="tb-search plg-search">
            <Icon name="search" />
            <input
              type="search"
              aria-label={t('plugins.market.search')}
              placeholder={t('plugins.market.search')}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => e.key === 'Escape' && query && (e.stopPropagation(), setQuery(''))}
            />
            {query && (
              <IconButton type="button" className="tb-search-x" onClick={() => setQuery('')} aria-label={t('common.clear')}>
                <Icon name="x" size={15} />
              </IconButton>
            )}
          </label>
        )}
        {tab === 'browse' && showBrowseTools && (
          <Picker
            variant="btn"
            value={category}
            onChange={(v) => setCategory(v as Category)}
            ariaLabel={t('plugins.market.category')}
            options={CATEGORIES.map((c) => ({
              value: c,
              label: `${c === 'all' ? t('plugins.market.all') : t(`plugins.cat.${c}`)} ${counts[c]}`,
            }))}
          />
        )}
        <Seg<Tab>
          value={tab}
          onChange={setTab}
          options={[
            ['browse', t('plugins.tab.browse')],
            ['installed', snap.plugins.length ? t('plugins.tab.installedCount', { count: snap.plugins.length }) : t('plugins.tab.installed')],
          ]}
        />
        <button type="button" className="btn primary d-only" onClick={() => setGithub('')}>
          <Icon name="plus" /> {t('plugins.install.section')}
        </button>
      </Toolbar>
      <div className="page fade-in plg-market-shell">
        {safe && (
          <Group>
            <Cell label={t('plugins.safe.on')}>
              <button type="button" className="btn" onClick={() => exitSafeMode()}>
                {t('plugins.safe.exit')}
              </button>
            </Cell>
          </Group>
        )}
        {tab === 'browse' ? (
          <>
            {officialShown.length > 0 && (
              <section className="plg-section">
                {(showRegistry || catalog?.officialRegistry?.stale) && (
                  <SectionHead title={t('plugins.market.official')} count={officialShown.length} stale={catalog?.officialRegistry?.stale} />
                )}
                <div className="plg-grid">
                  {officialShown.map((item) => (
                    <MarketRow
                      key={item.id}
                      item={item}
                      official
                      builtinIcon={builtinIds.has(item.id)}
                      originKey="official"
                      installed={byId(item.id)}
                      onInstall={() => void installOfficial(item)}
                      onUninstall={() => void uninstallPlugin(item.id)}
                    />
                  ))}
                </div>
              </section>
            )}
            {showRegistry && registry && (
              <section className="plg-section">
                <SectionHead
                  title={t('plugins.market.registry')}
                  count={registryShown.length}
                  extra={
                    <>
                      {registry.name && <span className="plg-section-note">{registry.name}</span>}
                      <button type="button" className="plg-icard-btn" aria-label={t('common.clear')} onClick={() => setRegistry(null)}>
                        <X size={13} />
                      </button>
                    </>
                  }
                />
                {registryShown.length ? (
                  <div className="plg-grid">
                    {registryShown.map((item) => (
                      <MarketRow
                        key={item.id}
                        item={item}
                        official={false}
                        originKey={pluginSourceOriginKey('registry', registry.url)}
                        installed={byId(item.id)}
                        onInstall={() => void previewRegistry(registry.src, item.id)}
                        onUninstall={() => void uninstallPlugin(item.id)}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="plg-section-empty">{t('plugins.registry.empty')}</p>
                )}
              </section>
            )}
            {nothing && catalog && <p className="plg-section-empty">{t('plugins.market.empty')}</p>}
          </>
        ) : snap.plugins.length ? (
          <div className="plg-grid">
            {snap.plugins.map((p) => (
              <InstalledCard
                key={p.id}
                p={p}
                focused={p.id === focus}
                themeValue={theme}
                onTheme={(v) => void setTheme(v)}
                official={isOfficialPlugin(p)}
                revoked={p.revoked === true || revoked.has(p.id)}
                onUpdate={updateFor(p)}
                onUninstall={() => uninstallPlugin(p.id)}
              />
            ))}
          </div>
        ) : (
          <div className="plg-empty">
            <p>{t('plugins.installed.empty')}</p>
            <button type="button" className="btn primary" onClick={() => setTab('browse')}>
              {t('plugins.tab.browse')}
            </button>
          </div>
        )}
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (f) void f.text().then(previewLocal);
          }}
        />
      </div>
      {paste && <PasteSheet onPreview={previewLocal} onClose={() => setPaste(false)} />}
      {customSrc && <RegistrySheet onLoad={loadRegistry} onClose={() => setCustomSrc(false)} />}
      {github !== null && (
        <GithubSheet
          initial={github}
          onPreview={previewGithub}
          onFile={() => file.current?.click()}
          onPaste={() => setPaste(true)}
          onRegistry={() => setCustomSrc(true)}
          onClose={() => setGithub(null)}
        />
      )}
      {pending && <InstallSheet pending={pending} hasActiveTheme={!!snap.activeTheme} onClose={() => setPending(null)} />}
    </>
  );
}
