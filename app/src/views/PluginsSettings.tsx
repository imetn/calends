// 插件市场与管理（设置 / 插件）：「插件市场」列出随宿主打包与官方签名目录里的官方插件、验签的第三方目录、
// GitHub 社区插件（未审核，只装固定 Tag）与本地安装包，安装前都先看权限与风险；
// 「已安装」里启停、配置、写入密钥、测试 Webhook、选主题、MCP 只读授权、回滚、卸载。
// 从设置页点某个插件进来时（?plugin=<id>）直接打开「已安装」并定位到它。页面本身按需加载。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../../shared/i18n.ts';
import {
  compareSemverLoose,
  pluginSourceOriginKey,
  type JsonSchema,
  type PluginManifest,
  type PluginRisk,
  type RiskReason,
} from '../../../shared/plugin-contract.ts';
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
  ChartPie,
  Check,
  CircleAlert,
  Coins,
  Layers,
  Pause,
  RotateCcw,
  Settings2,
  Shapes,
  Waves,
  Wrench,
} from '../components/ui-icons.tsx';
import { Cell, Group, IconButton, Toolbar } from '../components/ui.tsx';
import { SchemaField } from '../plugins/EditorSchemaSection.tsx';
import { exitSafeMode, loadPlugins, notePluginRev, safeMode, usePlugins, type ClientPlugin } from '../plugins/runtime.ts';
import { resetSandbox } from '../plugins/sandbox.ts';
import { href } from '../router.ts';
import { run, toast } from '../toast.ts';
import '../plugins/plugins.css';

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
    added: { data: string[]; writes: string[]; contexts: string[]; egress: string[]; reasons: RiskReason[] };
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
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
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

function Capabilities({ m }: { m: PluginManifest }) {
  const c = m.capabilities;
  const hasPage = !!m.contributes.pages?.length;
  const egress = c.egress.length ? c.egress : hasPage ? [t('plugins.cap.pageNavigate')] : [];
  const rows: Array<[string, string[]]> = [
    [t('plugins.cap.data'), c.data],
    [t('plugins.cap.writes'), c.writes],
    [t('plugins.cap.contexts'), c.contexts],
    [t('plugins.cap.egress'), egress],
  ];
  return (
    <>
      {rows.map(([label, v]) => (
        <Cell key={label} label={label}>
          {v.length ? v.join(', ') : t('plugins.cap.none')}
        </Cell>
      ))}
    </>
  );
}

function RiskCard({ risk, added }: { risk: PluginRisk; added?: Preview['upgrade'] }) {
  const reasons = added?.expanded ? added.added.reasons : risk.reasons;
  return (
    <div className={`plg-risk ${risk.highRisk ? 'high' : ''}`} role={risk.highRisk ? 'alert' : undefined}>
      <strong>{risk.highRisk ? t('plugins.risk.high') : t('plugins.risk.low')}</strong>
      {reasons.length > 0 && (
        <ul>
          {reasons.map((r) => (
            <li key={r}>{t(`plugins.risk.reason.${r}`)}</li>
          ))}
        </ul>
      )}
      {added?.expanded && <p>{t('plugins.upgrade.expanded', { from: added.from })}</p>}
    </div>
  );
}

/** 待确认的安装：预览结果加上确认后真正执行的安装（官方目录、签名目录、GitHub 与本地包各走自己的接口） */
interface Pending {
  preview: Preview;
  install: (flags: InstallFlags) => Promise<unknown>;
  /** 本地包：同版本或更低版本时允许显式重装（开发调试） */
  local?: boolean;
  /** GitHub 直装：固定引用 owner/repo@tag，安装卡上标「未审核」 */
  github?: string;
}

function InstallSheet({ pending, onClose }: { pending: Pending; onClose: () => void }) {
  const { preview } = pending;
  const m = preview.manifest;
  const expanded = !!preview.upgrade?.expanded;
  const conflict = !!preview.sourceConflict;
  const flags: InstallFlags = {
    acceptRiskExpansion: expanded,
    acceptSourceChange: conflict,
    allowReinstall: !!pending.local && !!preview.upgrade?.versionNotNewer,
  };
  const install = () =>
    run(
      async () => {
        await pending.install(flags);
        resetSandbox(m.id);
        await loadPlugins();
        onClose();
      },
      t(preview.upgrade ? 'plugins.install.upgraded' : 'plugins.install.done'),
    );
  return (
    <Sheet
      narrow
      title={preview.upgrade ? t('plugins.install.upgradeTitle', { name: m.name }) : t('plugins.install.title', { name: m.name })}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className={`btn ${preview.risk.highRisk || expanded || conflict ? 'danger' : 'primary'}`} onClick={() => void install()}>
            {preview.upgrade ? t('plugins.install.upgrade') : t('plugins.install.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <RiskCard risk={preview.risk} added={preview.upgrade} />
        {conflict && (
          <div className="plg-risk high" role="alert">
            <strong>{t('plugins.install.sourceChanged')}</strong>
          </div>
        )}
        <Group>
          {pending.github && (
            <Cell label={t('plugins.field.source')}>
              <span className="plg-badges">
                <UnreviewedBadge />
                <span>{pending.github}</span>
              </span>
            </Cell>
          )}
          <Cell label={t('plugins.field.version')}>{preview.upgrade ? `${preview.upgrade.from} → ${m.version}` : m.version}</Cell>
          <Cell label={t('plugins.field.tier')}>{t('plugins.tier', { tier: m.tier })}</Cell>
          {m.author && <Cell label={t('plugins.field.author')}>{m.author}</Cell>}
          <Capabilities m={m} />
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
        <button type="button" className="btn primary" disabled={!text.trim()} onClick={() => void onPreview(text)}>
          {t('plugins.install.next')}
        </button>
      }
    >
      <textarea
        className="plg-paste"
        aria-label={t('plugins.install.paste')}
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.currentTarget.value)}
      />
    </Sheet>
  );
}

function ConfigGroup({ p }: { p: ClientPlugin }) {
  const schema = p.manifest.config;
  const fields = Object.entries(schema?.properties ?? {}) as Array<[string, JsonSchema]>;
  const webhookFields = (p.manifest.contributes.webhooks ?? []).flatMap((w) => w.fields);
  // Tier 3 远程协议的签名密钥：用户亲手填，只写不回显
  const remote = p.tier === 3 && !!p.manifest.contributes.remote;
  const secretKeys = [...new Set([...webhookFields.filter((f) => f.secret).map((f) => f.key), ...(remote ? ['signingSecret'] : [])])];
  const plainWebhook = webhookFields.filter((f) => !f.secret && !Object.hasOwn(schema?.properties ?? {}, f.key));
  const [config, setConfig] = useState<Record<string, unknown>>(p.config);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  if (!fields.length && !secretKeys.length && !plainWebhook.length) return null;
  const save = () =>
    run(async () => {
      const body: { config: Record<string, unknown>; secrets?: Record<string, string> } = { config };
      if (Object.keys(secrets).length) body.secrets = secrets;
      await call(`/${encodeURIComponent(p.id)}/config`, { method: 'PUT', body: JSON.stringify(body) });
      setSecrets({});
      await loadPlugins();
    }, t('plugins.config.saved'));
  const set = (k: string, v: unknown) =>
    setConfig((c) => {
      const next = { ...c };
      if (v === undefined) delete next[k];
      else next[k] = v;
      return next;
    });
  return (
    <Group
      title={t('plugins.config.title')}
      action={
        <button type="button" className="btn" onClick={() => void save()}>
          {t('common.save')}
        </button>
      }
    >
      {fields.map(([k, s]) => (
        <SchemaField key={k} k={k} schema={s} value={config[k]} onChange={(v) => set(k, v)} />
      ))}
      {plainWebhook.map((f) => (
        <SchemaField key={f.key} k={f.key} schema={{ type: 'string', title: f.label }} value={config[f.key]} onChange={(v) => set(f.key, v)} />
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
              placeholder={isSet ? t('plugins.config.secretSet') : ''}
              value={secrets[k] ?? ''}
              onChange={(e) => setSecrets((s) => ({ ...s, [k]: e.currentTarget.value }))}
            />
          </Cell>
        );
      })}
    </Group>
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
            className={`btn ${preview.risk.highRisk || preview.expanded ? 'danger' : 'primary'}`}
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

type Kind = 'theme' | 'card' | 'notify' | 'fx' | 'import' | 'github';
type Category = 'all' | 'appearance' | 'views' | 'notify' | 'data';

/** 按顺序取第一个命中的类型：决定卡片图标、色调与底部标签 */
const KIND_KEYS: Array<[Exclude<Kind, 'github'>, string[]]> = [
  ['theme', ['themes', 'locales', 'catalogs']],
  ['card', ['cards', 'pages', 'editorSections', 'rowActions', 'commands', 'collections']],
  ['notify', ['webhooks', 'remote.notifyChannel', 'remote.outbox']],
  ['fx', ['remote.fxProvider']],
  ['import', ['remote.importerParser', 'remote.backupStore']],
];
const CATEGORY_KEYS: Record<Exclude<Category, 'all'>, string[]> = {
  appearance: ['themes', 'locales', 'catalogs'],
  views: ['cards', 'pages', 'editorSections', 'rowActions', 'commands', 'collections'],
  notify: ['webhooks', 'remote.notifyChannel', 'remote.outbox'],
  data: ['remote.importerParser', 'remote.fxProvider', 'remote.backupStore'],
};
const CATEGORIES: Category[] = ['all', 'appearance', 'views', 'notify', 'data'];

const kindOf = (sum: Record<string, number>): Exclude<Kind, 'github'> => KIND_KEYS.find(([, keys]) => keys.some((k) => sum[k]))?.[0] ?? 'card';
const inCategory = (sum: Record<string, number>, cat: Category) => cat === 'all' || CATEGORY_KEYS[cat].some((k) => sum[k]);

const KIND_TINT: Record<Kind, string> = { theme: 'indigo', card: 'green', notify: 'amber', fx: 'purple', import: 'purple', github: 'slate' };

function KindIcon({ kind, sum, size }: { kind: Kind; sum?: Record<string, number>; size: number }) {
  if (kind === 'theme') return <Shapes size={size} />;
  if (kind === 'notify') return <Waves size={size} />;
  if (kind === 'fx') return <Coins size={size} />;
  if (kind === 'import') return <ArrowDownToLine size={size} />;
  if (kind === 'github') return <Wrench size={size} />;
  return sum && !sum.cards && sum.pages ? <Layers size={size} /> : <ChartPie size={size} />;
}

const IconTile = ({ kind, sum }: { kind: Kind; sum?: Record<string, number> }) => (
  <span className={`plg-mcard-icon plg-tint-${KIND_TINT[kind]}`} aria-hidden="true">
    <KindIcon kind={kind} sum={sum} size={20} />
  </span>
);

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
  const mcpRead = p.mcpReadEnabled === true;
  const mcpWrite = mcpRead && p.mcpAllowWriteToken === true;
  const test = (webhookId: string) =>
    run(async () => {
      const r = await call<{ sent: boolean; reason?: string }>(`/${id}/webhook/test`, { method: 'POST', body: JSON.stringify({ webhookId }) });
      if (!r.sent) throw new Error(r.reason ?? t('plugins.webhook.failed'));
    }, t('plugins.webhook.sent'));
  const saveMcp = (readEnabled: boolean, allowWriteToken: boolean) =>
    run(async () => {
      await call(`/${id}/mcp`, { method: 'PUT', body: JSON.stringify({ readEnabled, allowWriteToken }) });
      await loadPlugins();
    }, t('plugins.config.saved'));
  const setDelivery = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/outbox/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) });
        await loadPlugins();
      },
      t(enabled ? 'plugins.outbox.on' : 'plugins.outbox.off'),
    );
  return (
    <Sheet narrow title={t('plugins.config.sheetTitle', { name: p.manifest.name })} onClose={onClose}>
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
        {mcp && (
          <Group title={t('plugins.mcp.title')}>
            <Cell label={t('plugins.mcp.read')}>
              <Toggle label={t('plugins.mcp.read')} checked={mcpRead} onChange={(v) => void saveMcp(v, v && mcpWrite)} />
            </Cell>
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
        <ConfigGroup key={p.updatedAt} p={p} />
        <Group>
          <Capabilities m={p.manifest} />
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

/** Calends 官方同心圆核心标识胶囊 */
function OfficialBadge() {
  return (
    <span className="plg-official">
      <svg className="plg-core-mark" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.35" opacity="0.4" />
        <circle cx="8" cy="8" r="3.9" stroke="currentColor" strokeWidth="1.4" opacity="0.78" />
        <circle cx="8" cy="8" r="1.7" fill="currentColor" />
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
  const kind: Kind = p.sourceType === 'github' && !Object.keys(sum).length ? 'github' : kindOf(sum);
  const on = p.status === 'enabled';
  const [rollback, setRollback] = useState<RollbackPreview | null>(null);
  const [config, setConfig] = useState(false);
  const previewRollback = () => {
    setConfig(false);
    void call<RollbackPreview>(`/${id}/rollback/preview`).then(setRollback, (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error'));
  };
  const toggle = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) });
        if (!enabled) resetSandbox(p.id);
        await loadPlugins();
      },
      t(enabled ? 'plugins.enabled' : 'plugins.disabled'),
    );
  // 状态条只在有动态状态时出现：停用、出错、文件缺失、已吊销或有新版本
  const alert = revoked ? t('plugins.market.revoked') : p.status === 'error' || p.status === 'missing_assets' ? t(`plugins.status.${p.status}`) : undefined;
  const update = p.availableUpdate && !revoked ? t('plugins.market.updateTo', { version: p.availableUpdate.version }) : undefined;
  const paused = !alert && p.status === 'disabled' ? t('plugins.status.disabled') : undefined;
  const desc = official && OFFICIAL_DESC[p.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[p.id]}`) : p.manifest.description;
  return (
    <article ref={ref} className={`plg-mcard plg-icard ${focused ? 'plg-focus' : ''}`}>
      <div className="plg-mcard-head">
        <IconTile kind={kind} sum={sum} />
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
      {(alert || update || paused) && (
        <div className={`plg-strip ${alert ? 'plg-strip-alert' : update ? 'plg-strip-update' : ''}`}>
          {alert ? <CircleAlert size={14} /> : update ? <ArrowUp size={14} /> : <Pause size={14} />}
          <span>{alert ?? update ?? paused}</span>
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
      {config && (
        <ConfigSheet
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
interface CommunityItem {
  origin: 'github';
  unreviewed: true;
  repo: string;
  author: string;
  stars: number;
  description?: string;
  latestTag?: string;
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
type Source = 'all' | 'official' | 'thirdParty';

/** 官方插件的本地化简介；目录里没有对应文案的插件回落到清单自带的说明 */
const OFFICIAL_DESC: Record<string, string> = {
  'nord-theme': 'nordTheme',
  'monthly-budget-card': 'monthlyBudgetCard',
  'bark-webhook': 'barkWebhook',
  'bank-csv-importer': 'bankCsvImporter',
  'fx-provider-adapter': 'fxProviderAdapter',
};

/** 目录版本比已装的高才提示更新（与服务端每日检查同一套语义化版本比较） */
const newerVersion = (next: string, cur: string): boolean => compareSemverLoose(next, cur) > 0;

const contribOf = (item: CatalogItem) => item.contributes ?? summarizeContributes(item.manifest?.contributes);
const descOf = (item: CatalogItem, official: boolean) =>
  official && OFFICIAL_DESC[item.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[item.id]}`) : item.description;
const matches = (q: string, ...fields: Array<string | undefined>) => !q || fields.some((f) => f?.toLowerCase().includes(q));

type CardState = 'install' | 'update' | 'installed';

/** 已安装卡片底部的轻量化两步卸载按钮：先点一次进入确认态，防双击误触 */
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
        <span className="plg-done-hover">{t('plugins.uninstall')}</span>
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
  kind,
  sum,
  title,
  sub,
  desc,
  foot,
  button,
}: {
  kind: Kind;
  sum?: Record<string, number>;
  title: string;
  sub: ReactNode;
  desc?: string;
  foot: ReactNode;
  button: ReactNode;
}) {
  return (
    <article className="plg-mcard">
      <div className="plg-mcard-head">
        <IconTile kind={kind} sum={sum} />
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
  originKey,
  installed,
  onInstall,
  onUninstall,
}: {
  item: CatalogItem;
  official: boolean;
  /** 这个列表的来源归属（与服务端 sourceOriginKey 同一套规则） */
  originKey: string;
  installed: ClientPlugin | undefined;
  onInstall: () => void;
  onUninstall: () => void;
}) {
  const sameOrigin = !!installed && pluginSourceOriginKey(installed.sourceType, installed.sourceRef) === originKey;
  const update = sameOrigin && newerVersion(item.version, installed.version);
  const sum = contribOf(item);
  return (
    <MarketCard
      kind={kindOf(sum)}
      sum={sum}
      title={item.name}
      desc={descOf(item, official)}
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
      button={<CardButton state={!sameOrigin ? 'install' : update ? 'update' : 'installed'} onInstall={onInstall} onUninstall={onUninstall} />}
    />
  );
}

/** GitHub 固定 Tag：[github:]owner/repo@v1.2.3（与服务端 parsePinnedRef 一致）；分支、提交号与 latest 都不收 */
const GITHUB_REF_RE = /^(?:github:)?[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}@v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i;
const stripV = (tag: string) => (/^v\d/.test(tag) ? tag.slice(1) : tag);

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
        <button type="button" className="btn primary" disabled={!ok} onClick={() => void onPreview(ref.trim())}>
          {t('plugins.install.next')}
        </button>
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

function CommunityRow({
  item,
  installed,
  onInstall,
  onUninstall,
}: {
  item: CommunityItem;
  installed: ClientPlugin | undefined;
  onInstall: () => void;
  onUninstall: () => void;
}) {
  const update = !!installed && !!item.latestTag && newerVersion(stripV(item.latestTag), installed.version);
  return (
    <MarketCard
      kind="github"
      title={item.repo}
      desc={item.description}
      sub={
        <>
          <span className="plg-author">{item.author}</span>
          <span className="plg-pill plg-pill-warn">{t('plugins.market.unreviewed')}</span>
        </>
      }
      foot={
        <>
          {item.latestTag && <span className="plg-ver">{item.latestTag}</span>}
          <span className="plg-ver">{t('plugins.market.stars', { count: item.stars })}</span>
        </>
      }
      button={<CardButton state={update ? 'update' : installed ? 'installed' : 'install'} onInstall={onInstall} onUninstall={onUninstall} />}
    />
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
        <button
          type="button"
          className="btn primary"
          disabled={!url.trim() || !key.trim()}
          onClick={() => void onLoad({ registryUrl: url.trim(), publicKey: key.trim() })}
        >
          {t('plugins.registry.load')}
        </button>
      }
    >
      <Group>
        <Cell label={t('plugins.registry.url')}>
          <input
            type="url"
            aria-label={t('plugins.registry.url')}
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(e) => setUrl(e.currentTarget.value)}
          />
        </Cell>
        <Cell label={t('plugins.registry.key')}>
          <input aria-label={t('plugins.registry.key')} autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.currentTarget.value)} />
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
  const [focus] = useState(focusParam);
  const [tab, setTab] = useState<Tab>(() => (focusParam() ? 'installed' : 'browse'));
  const [source, setSource] = useState<Source>('all');
  const [category, setCategory] = useState<Category>('all');
  const [paste, setPaste] = useState(false);
  const [customSrc, setCustomSrc] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [registry, setRegistry] = useState<{ src: RegistrySrc; name: string; url: string; entries: RegistryEntry[] } | null>(null);
  const [github, setGithub] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [community, setCommunity] = useState<{ items: CommunityItem[]; stale: boolean } | null>(null);
  const safe = safeMode();
  useEffect(() => {
    void call<Catalog>('/catalog').then(setCatalog, () =>
      setCatalog({ official: [], registryConfigured: false, officialRegistry: null, revokedInstalled: [] }),
    );
  }, []);
  // 社区列表来自服务端缓存（索引或限频的搜索），关键词只在缓存里筛；停顿 300 ms 再查
  useEffect(() => {
    if (tab !== 'browse' || source === 'official') return;
    let dead = false;
    const timer = setTimeout(() => {
      const q = query.trim();
      void call<{ items: CommunityItem[]; stale: boolean }>(`/github/discover${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(
        (r) => !dead && setCommunity({ items: r.items, stale: r.stale }),
        () => !dead && setCommunity({ items: [], stale: true }),
      );
    }, 300);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [tab, source, query]);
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
      setPending({ preview, install: (flags) => post(`${path}/install`, flagBody(flags)) });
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
  const githubInstalled = (repo: string) => snap.plugins.find((p) => p.sourceType === 'github' && p.sourceRef?.startsWith(`github:${repo.toLowerCase()}@`));

  // 本地筛选：搜索词与来源先筛，分类计数按筛完的结果算；GitHub 社区没有贡献点摘要，只出现在「全部」
  const q = query.trim().toLowerCase();
  const searchOk = (item: CatalogItem, isOfficial: boolean) => matches(q, item.name, item.id, item.author, descOf(item, isOfficial));
  const officialPool = source === 'thirdParty' ? [] : official.filter((i) => searchOk(i, true));
  const registryPool = source === 'official' ? [] : (registry?.entries ?? []).filter((i) => searchOk(i, false));
  const communityPool = source === 'official' ? [] : (community?.items ?? []);
  const counts = Object.fromEntries(
    CATEGORIES.map((c) => [c, [...officialPool, ...registryPool].filter((i) => inCategory(contribOf(i), c)).length + (c === 'all' ? communityPool.length : 0)]),
  ) as Record<Category, number>;
  const officialShown = officialPool.filter((i) => inCategory(contribOf(i), category));
  const registryShown = registryPool.filter((i) => inCategory(contribOf(i), category));
  const communityShown = category === 'all' ? communityPool : [];
  const showRegistry =
    source !== 'official' && (registry ? registryShown.length > 0 || (!q && category === 'all') : !!catalog?.registryConfigured && category === 'all');
  const showCommunity = source !== 'official' && category === 'all' && (communityShown.length > 0 || !!q);
  const nothing = !officialShown.length && !showRegistry && !communityShown.length;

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
        {tab === 'browse' && (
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
            <div className="plg-filter-bar">
              <div className="plg-cats" role="group" aria-label={t('plugins.market.category')}>
                {CATEGORIES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`plg-cat ${category === c ? 'on' : ''}`}
                    aria-pressed={category === c}
                    onClick={() => setCategory(c)}
                  >
                    {c === 'all' ? t('plugins.market.all') : t(`plugins.cat.${c}`)}
                    <span className="plg-cat-n">{counts[c]}</span>
                  </button>
                ))}
              </div>
              <Seg<Source>
                small
                value={source}
                onChange={setSource}
                options={[
                  ['all', t('plugins.market.all')],
                  ['official', t('plugins.origin.official')],
                  ['thirdParty', t('plugins.origin.thirdParty')],
                ]}
              />
            </div>
            {officialShown.length > 0 && (
              <section className="plg-section">
                <SectionHead title={t('plugins.market.official')} count={officialShown.length} stale={catalog?.officialRegistry?.stale} />
                <div className="plg-grid">
                  {officialShown.map((item) => (
                    <MarketRow
                      key={item.id}
                      item={item}
                      official
                      originKey="official"
                      installed={byId(item.id)}
                      onInstall={() => void installOfficial(item)}
                      onUninstall={() => void uninstallPlugin(item.id)}
                    />
                  ))}
                </div>
              </section>
            )}
            {showRegistry && (
              <section className="plg-section">
                <SectionHead
                  title={t('plugins.market.registry')}
                  count={registry ? registryShown.length : undefined}
                  extra={registry?.name ? <span className="plg-section-note">{registry.name}</span> : undefined}
                />
                {registry ? (
                  registryShown.length ? (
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
                  )
                ) : (
                  <button type="button" className="plg-load" onClick={() => void loadRegistry({})}>
                    <Layers size={16} />
                    {t('plugins.registry.community')}
                  </button>
                )}
              </section>
            )}
            {showCommunity && (
              <section className="plg-section">
                <SectionHead title={t('plugins.market.github')} count={communityShown.length} stale={community?.stale} />
                {communityShown.length ? (
                  <div className="plg-grid">
                    {communityShown.map((item) => (
                      <CommunityRow
                        key={item.repo}
                        item={item}
                        installed={githubInstalled(item.repo)}
                        onInstall={() => (item.latestTag ? void previewGithub(`${item.repo}@${item.latestTag}`) : setGithub(`${item.repo}@`))}
                        onUninstall={() => {
                          const p = githubInstalled(item.repo);
                          if (p) void uninstallPlugin(p.id);
                        }}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="plg-section-empty">{t('plugins.market.empty')}</p>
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
      {pending && <InstallSheet pending={pending} onClose={() => setPending(null)} />}
    </>
  );
}
