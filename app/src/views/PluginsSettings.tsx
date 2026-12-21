// 插件市场与管理（设置 / 插件）：「插件市场」列出随宿主打包的官方插件、验签的第三方目录与本地安装包，
// 安装前都先看权限与风险；「已安装」里启停、配置、写入密钥、测试 Webhook、选主题、卸载。
// 从设置页点某个插件进来时（?plugin=<id>）直接打开「已安装」并定位到它。页面本身按需加载。
import { useEffect, useRef, useState } from 'react';
import { t } from '../../../shared/i18n.ts';
import type { JsonSchema, PluginManifest, PluginRisk, RiskReason } from '../../../shared/plugin-contract.ts';
import { base } from '../base.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Seg, Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Picker } from '../components/Picker.tsx';
import { ArrowLeft } from '../components/ui-icons.tsx';
import { Cell, Group, Toolbar } from '../components/ui.tsx';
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
  upgrade?: { from: string; expanded: boolean; added: { data: string[]; writes: string[]; contexts: string[]; egress: string[]; reasons: RiskReason[] } };
}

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

/** 待确认的安装：预览结果加上确认后真正执行的安装（官方目录、签名目录与本地包各走自己的接口） */
interface Pending {
  preview: Preview;
  install: (acceptRiskExpansion: boolean) => Promise<unknown>;
}

function InstallSheet({ pending, onClose }: { pending: Pending; onClose: () => void }) {
  const { preview } = pending;
  const m = preview.manifest;
  const expanded = !!preview.upgrade?.expanded;
  const install = () =>
    run(
      async () => {
        await pending.install(expanded);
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
          <button type="button" className={`btn ${preview.risk.highRisk || expanded ? 'danger' : 'primary'}`} onClick={() => void install()}>
            {preview.upgrade ? t('plugins.install.upgrade') : t('plugins.install.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <RiskCard risk={preview.risk} added={preview.upgrade} />
        <Group>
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

/** Tier 3 远程钩子：汇率同步与撤回、事件投递开关与死信 */
function RemoteGroup({ p }: { p: ClientPlugin }) {
  const r = p.tier === 3 ? p.manifest.contributes.remote : undefined;
  const id = encodeURIComponent(p.id);
  const [outbox, setOutbox] = useState<{ enabled: boolean; dead: number } | null>(null);
  const loadOutbox = () => void call<{ enabled: boolean; dead: number }>(`/${id}/outbox`).then(setOutbox, () => setOutbox(null));
  useEffect(() => {
    if (r?.outbox) loadOutbox();
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id, p.updatedAt]);
  if (!r || (!r.fxProvider && !r.outbox)) return null;
  const on = p.status === 'enabled';
  const fx = (op: 'sync' | 'rollback') =>
    run(
      async () => {
        const res = await call<{ stored?: boolean; removed?: number }>(`/${id}/fx/${op}`, { method: 'POST', body: '{}' });
        if (op === 'sync' && !res.stored) throw new Error(t('plugins.remote.fxSkipped'));
      },
      t(op === 'sync' ? 'plugins.remote.fxSynced' : 'plugins.remote.fxRolledBack'),
    );
  const setDelivery = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/outbox/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) });
        await loadPlugins();
      },
      t(enabled ? 'plugins.outbox.on' : 'plugins.outbox.off'),
    );
  const dead = (op: 'retry' | 'clear') =>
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
      {r.outbox && (
        <Cell label={t('plugins.outbox.title')}>
          <Toggle label={t('plugins.outbox.title')} checked={!!outbox?.enabled} disabled={!on} onChange={(v) => void setDelivery(v)} />
        </Cell>
      )}
      {r.outbox && !!outbox?.dead && (
        <Cell label={t('plugins.outbox.dead', { count: outbox.dead })}>
          <span className="plg-actions">
            <button type="button" className="btn" onClick={() => void dead('retry')}>
              {t('plugins.outbox.retry')}
            </button>
            <button type="button" className="btn" onClick={() => void dead('clear')}>
              {t('plugins.outbox.clear')}
            </button>
          </span>
        </Cell>
      )}
    </Group>
  );
}

const OriginBadge = ({ official }: { official: boolean }) => (
  <span className="badge">{official ? t('plugins.origin.official') : t('plugins.origin.thirdParty')}</span>
);
const TierBadge = ({ tier }: { tier: number }) => <span className="badge">{t('plugins.tier', { tier })}</span>;

function PluginItem({ p, themeValue, onTheme, focused }: { p: ClientPlugin; themeValue: string; onTheme: (v: string) => void; focused: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [focused]);
  const id = encodeURIComponent(p.id);
  const webhooks = p.manifest.contributes.webhooks ?? [];
  const themes = p.manifest.contributes.themes ?? [];
  const status = p.status === 'enabled' ? undefined : t(`plugins.status.${p.status}`);
  const toggle = (enabled: boolean) =>
    run(
      async () => {
        await call(`/${id}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) });
        if (!enabled) resetSandbox(p.id);
        await loadPlugins();
      },
      t(enabled ? 'plugins.enabled' : 'plugins.disabled'),
    );
  const test = (webhookId: string) =>
    run(async () => {
      const r = await call<{ sent: boolean; reason?: string }>(`/${id}/webhook/test`, { method: 'POST', body: JSON.stringify({ webhookId }) });
      if (!r.sent) throw new Error(r.reason ?? t('plugins.webhook.failed'));
    }, t('plugins.webhook.sent'));
  const uninstall = () =>
    run(async () => {
      await call(`/${id}`, { method: 'DELETE' });
      resetSandbox(p.id);
      await loadPlugins();
    }, t('plugins.uninstalled'));
  return (
    <div ref={ref} className={`stack plg-item ${focused ? 'plg-focus' : ''}`}>
      <Group
        title={p.manifest.name}
        action={
          <span className="plg-badges">
            <OriginBadge official={p.sourceType === 'official'} />
            <span className={`badge ${p.risk.highRisk ? 'red' : ''}`}>{t('plugins.tier', { tier: p.tier })}</span>
          </span>
        }
      >
        <Cell label={t('plugins.field.enabled')} sub={status}>
          <Toggle label={t('plugins.field.enabled')} checked={p.status === 'enabled'} onChange={(v) => void toggle(v)} />
        </Cell>
        <Cell label={t('plugins.field.version')}>{p.version}</Cell>
        <Capabilities m={p.manifest} />
        {themes.length > 0 && (
          <Cell label={t('plugins.theme.title')}>
            <Picker
              value={themeValue.startsWith(`${p.id}\n`) ? themeValue : ''}
              ariaLabel={t('plugins.theme.title')}
              options={[{ value: '', label: t('plugins.theme.default') }, ...themes.map((x) => ({ value: `${p.id}\n${x.id}`, label: x.name }))]}
              onChange={onTheme}
            />
          </Cell>
        )}
        {webhooks.map((w) => (
          <Cell key={w.id} label={w.name}>
            <button type="button" className="btn" disabled={p.status !== 'enabled'} onClick={() => void test(w.id)}>
              {t('plugins.webhook.test')}
            </button>
          </Cell>
        ))}
      </Group>
      <ConfigGroup key={p.updatedAt} p={p} />
      <RemoteGroup p={p} />
      <div>
        <ConfirmButton confirmLabel={t('plugins.uninstallConfirm')} onConfirm={uninstall}>
          {t('plugins.uninstall')}
        </ConfirmButton>
      </div>
    </div>
  );
}

// ---------- 插件市场 ----------

interface CatalogItem {
  id: string;
  name: string;
  version: string;
  tier: 1 | 2 | 3;
  description?: string;
  risk: PluginRisk;
}
interface RegistryEntry extends CatalogItem {
  origin: 'third-party';
}
interface RegistrySrc {
  registryUrl?: string;
  publicKey?: string;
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

/** 只比较 x.y.z 数字部分：目录版本更高才提示更新 */
function newerVersion(next: string, cur: string): boolean {
  const parts = (v: string) =>
    v
      .split(/[-+]/)[0]
      .split('.')
      .map((x) => Number(x) || 0);
  const a = parts(next);
  const b = parts(cur);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

function MarketRow({
  item,
  official,
  installed,
  onInstall,
  onOpen,
}: {
  item: CatalogItem;
  official: boolean;
  installed: ClientPlugin | undefined;
  onInstall: () => void;
  onOpen: () => void;
}) {
  const sameOrigin = !!installed && (official ? installed.sourceType === 'official' : true);
  const update = sameOrigin && newerVersion(item.version, installed.version);
  const desc = official && OFFICIAL_DESC[item.id] ? t(`plugins.market.desc.${OFFICIAL_DESC[item.id]}`) : item.description;
  return (
    <Cell
      label={
        <span className="plg-market-name">
          <span className="plg-market-label">{item.name}</span>
          <OriginBadge official={official} />
          <TierBadge tier={item.tier} />
          {item.risk.highRisk && <span className="badge red">{t('plugins.risk.high')}</span>}
        </span>
      }
      sub={desc}
    >
      {!sameOrigin || update ? (
        <button type="button" className="btn primary" onClick={onInstall}>
          {update ? t('plugins.install.upgrade') : t('plugins.install.confirm')}
        </button>
      ) : (
        <button type="button" className="btn" onClick={onOpen}>
          {t('plugins.market.installed')}
        </button>
      )}
    </Cell>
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
  const [source, setSource] = useState<Source>('all');
  const [paste, setPaste] = useState(false);
  const [customSrc, setCustomSrc] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [catalog, setCatalog] = useState<{ official: CatalogItem[]; registryConfigured: boolean } | null>(null);
  const [registry, setRegistry] = useState<{ src: RegistrySrc; name: string; entries: RegistryEntry[] } | null>(null);
  const safe = safeMode();
  useEffect(() => {
    void call<{ official: CatalogItem[]; registryConfigured: boolean }>('/catalog').then(setCatalog, () =>
      setCatalog({ official: [], registryConfigured: false }),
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
        install: (accept) =>
          post('/install', {
            manifest: bundle.manifest,
            ...(bundle.assets ? { assets: bundle.assets } : {}),
            ...(accept ? { acceptRiskExpansion: true } : {}),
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
      setPending({ preview, install: (accept) => post(`${path}/install`, accept ? { acceptRiskExpansion: true } : {}) });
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
        install: (accept) => post('/registry/install', { ...src, id, expectedBundleSha256, ...(accept ? { acceptRiskExpansion: true } : {}) }),
      });
    } catch (e) {
      fail(e);
    }
  };
  const loadRegistry = async (src: RegistrySrc) => {
    try {
      const r = await call<{ registry: { name: string; entries: RegistryEntry[] } }>('/registry/fetch', { method: 'POST', body: JSON.stringify(src) });
      setRegistry({ src, name: r.registry.name, entries: r.registry.entries });
      setCustomSrc(false);
    } catch (e) {
      fail(e);
    }
  };
  const openInstalled = (id: string) => {
    setFocus(id);
    setTab('installed');
  };
  const theme = snap.activeTheme ? `${snap.activeTheme.pluginId}\n${snap.activeTheme.themeId}` : '';
  const setTheme = (v: string) =>
    run(async () => {
      const [pluginId, themeId] = v ? v.split('\n') : [];
      await call('/active-theme', { method: 'PUT', body: JSON.stringify(v ? { pluginId, themeId } : { pluginId: null }) });
      await loadPlugins();
    }, t('plugins.theme.saved'));
  const byId = (id: string) => snap.plugins.find((p) => p.id === id);
  const official = catalog?.official ?? [];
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
      >
        <Seg<Tab>
          value={tab}
          onChange={setTab}
          options={[
            ['browse', t('plugins.tab.browse')],
            ['installed', snap.plugins.length ? t('plugins.tab.installedCount', { count: snap.plugins.length }) : t('plugins.tab.installed')],
          ]}
        />
      </Toolbar>
      <div className="page fade-in stack" style={{ maxWidth: 720, gap: 26, margin: '0 auto' }}>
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
            <div>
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
            {source !== 'thirdParty' && official.length > 0 && (
              <Group title={t('plugins.market.official')}>
                {official.map((item) => (
                  <MarketRow
                    key={item.id}
                    item={item}
                    official
                    installed={byId(item.id)}
                    onInstall={() => void previewOfficial(item.id)}
                    onOpen={() => openInstalled(item.id)}
                  />
                ))}
              </Group>
            )}
            {source !== 'official' && (
              <>
                <Group title={t('plugins.market.thirdParty')}>
                  {registry?.entries.map((item) => (
                    <MarketRow
                      key={item.id}
                      item={item}
                      official={false}
                      installed={byId(item.id)}
                      onInstall={() => void previewRegistry(registry.src, item.id)}
                      onOpen={() => openInstalled(item.id)}
                    />
                  ))}
                  {registry && !registry.entries.length && <Cell label={t('plugins.registry.empty')} />}
                  {!registry && catalog?.registryConfigured && (
                    <Cell label={<span style={{ color: 'var(--accent)' }}>{t('plugins.registry.community')}</span>} onClick={() => void loadRegistry({})} />
                  )}
                  <Cell label={t('plugins.registry.custom')} onClick={() => setCustomSrc(true)} />
                </Group>
                <Group title={t('plugins.install.section')}>
                  <Cell label={t('plugins.install.file')} onClick={() => file.current?.click()} />
                  <Cell label={t('plugins.install.paste')} onClick={() => setPaste(true)} />
                </Group>
              </>
            )}
          </>
        ) : snap.plugins.length ? (
          snap.plugins.map((p) => <PluginItem key={p.id} p={p} focused={p.id === focus} themeValue={theme} onTheme={(v) => void setTheme(v)} />)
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
      {pending && <InstallSheet pending={pending} onClose={() => setPending(null)} />}
    </>
  );
}
