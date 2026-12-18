import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { copyParts } from '../components/copy.tsx';
import { base } from '../base.ts';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import type { AppState } from '../../../shared/types.ts';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { CardTitle, Toolbar } from '../components/ui.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { Icon } from '../components/icons.tsx';
import { Toggle } from '../components/inputs.tsx';
import { BookOpen, Download, FileText } from 'lucide-react';
import { ChartPie, Eye, KeyRound, Layers, PencilLine, ReceiptText, Settings2, Shapes, Tags, Users, Wallet } from '../components/ui-icons.tsx';
import type { UiIconProps } from '../components/ui-icons.tsx';
import { api, saveSettings } from '../store.ts';
import { copyText, run } from '../toast.ts';
import { localTime } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';

interface Token {
  id: string;
  name: string;
  prefix: string;
  last4?: string;
  scope: 'read' | 'write';
  createdAt: string;
  lastUsedAt?: string;
}
interface OAuthGrant {
  id: string;
  clientId: string;
  clientName: string;
  clientUri: string;
  redirectUri: string;
  scope: 'read' | 'write';
  createdAt: string;
  lastUsedAt?: string;
}
interface ToolMeta {
  name: string;
  title?: string;
  description: string;
  write: boolean;
}

// 只调整展示顺序和分组，工具仍全部来自接口；未匹配的新工具归到「其他」
const TOOL_DOMAINS: Array<{ key: string; icon: ComponentType<UiIconProps>; test: RegExp }> = [
  { key: 'overview', icon: ChartPie, test: /overview|stats|trends|insights/ },
  { key: 'subs', icon: Layers, test: /subscription|price|plan|status|events|meters|readings/ },
  { key: 'charges', icon: ReceiptText, test: /charges|payment$|transfer/ },
  { key: 'files', icon: FileText, test: /file/ },
  { key: 'wallet', icon: Wallet, test: /payment_method/ },
  { key: 'people', icon: Users, test: /people|person|carpool|share|proxy|receivable/ },
  { key: 'categories', icon: Tags, test: /categor/ },
  { key: 'settings', icon: Settings2, test: /settings/ },
];
const OTHER = { key: 'other', icon: Shapes, test: /$^/ };
const toolDomain = (name: string) => TOOL_DOMAINS.find((d) => d.test.test(name)) ?? OTHER;

/**
 * 一个接入客户端：标志、怎么添加、怎么授权。
 * 支持 OAuth 的客户端默认只填地址，由客户端打开浏览器到授权页；令牌是备用方式，没有 OAuth 的客户端只能用令牌。
 */
interface Client {
  id: string;
  name: string;
  logo: string;
  /** 单色标志：跟随文字颜色（深色主题、主按钮上都看得清） */
  mono?: boolean;
  /** 标志本身是带底色的应用图标，按圆角方块显示 */
  tile?: boolean;
  /** OAuth 接入：配置里只有地址，授权在浏览器里完成 */
  oauth?: {
    lang: 'shell' | 'json' | 'url';
    via: 'command' | 'file' | 'settings';
    where: () => string;
    snippet: (url: string) => string;
    /** 怎么让客户端发起授权（命令或按钮位置） */
    authorize: () => string;
    /** 一键安装（深链），只带地址 */
    install?: (url: string) => string;
    /** 聊天类应用在设置里手动添加，不提供发给 AI 的提示词 */
    manual?: boolean;
  };
  /** 令牌接入；没有它的客户端只能走 OAuth */
  token?: {
    lang: 'shell' | 'json' | 'yaml' | 'http';
    via: 'command' | 'file' | 'settings' | 'http';
    where: () => string;
    snippet: (url: string, token: string) => string;
    /** 一键安装（深链），需要真实令牌 */
    install?: (url: string, token: string) => string;
  };
  experimental?: boolean;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));
const cursorLink = (config: unknown) => `cursor://anysphere.cursor-deeplink/mcp/install?name=calends&config=${encodeURIComponent(b64(JSON.stringify(config)))}`;

const CLIENTS: Client[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    logo: base('/ai/claude.svg'),
    oauth: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.terminal'),
      snippet: (url) => `claude mcp add --transport http calends ${url}`,
      authorize: () => t('ai.auth.claudeCode'),
    },
    token: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.terminal'),
      snippet: (url, tk) => `claude mcp add --transport http calends ${url} \\\n  --header "Authorization: Bearer ${tk}"`,
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    logo: base('/ai/codex.svg'),
    mono: true,
    oauth: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.terminal'),
      snippet: (url) => `codex mcp add calends --url ${url}\ncodex mcp login calends`,
      authorize: () => t('ai.auth.codex'),
    },
    token: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.codex'),
      snippet: (url, tk) => `export CALENDS_TOKEN=${tk}\ncodex mcp add calends --url ${url} --bearer-token-env-var CALENDS_TOKEN`,
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    logo: base('/ai/cursor.svg'),
    mono: true,
    oauth: {
      lang: 'json',
      via: 'file',
      where: () => t('ai.where.file', { path: '~/.cursor/mcp.json' }),
      snippet: (url) => json({ mcpServers: { calends: { url } } }),
      authorize: () => t('ai.auth.cursor'),
      install: (url) => cursorLink({ url }),
    },
    token: {
      lang: 'json',
      via: 'file',
      where: () => t('ai.where.file', { path: '~/.cursor/mcp.json' }),
      snippet: (url, tk) => json({ mcpServers: { calends: { url, headers: { Authorization: `Bearer ${tk}` } } } }),
      install: (url, tk) => cursorLink({ url, headers: { Authorization: `Bearer ${tk}` } }),
    },
  },
  {
    id: 'claude',
    name: 'Claude',
    logo: base('/ai/claude.svg'),
    oauth: {
      lang: 'url',
      via: 'settings',
      manual: true,
      where: () => t('ai.where.claude'),
      snippet: (url) => url,
      authorize: () => t('ai.auth.claude'),
    },
    token: {
      lang: 'json',
      via: 'file',
      where: () => t('ai.where.file', { path: 'claude_desktop_config.json' }),
      snippet: (url, tk) => json({ mcpServers: { calends: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', `Authorization: Bearer ${tk}`] } } }),
    },
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    logo: base('/ai/openai.svg'),
    mono: true,
    oauth: {
      lang: 'url',
      via: 'settings',
      manual: true,
      where: () => t('ai.where.chatgpt'),
      snippet: (url) => url,
      authorize: () => t('ai.auth.chatgpt'),
    },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    logo: base('/ai/gemini.svg'),
    oauth: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.terminal'),
      snippet: (url) => `gemini mcp add --transport http calends ${url}`,
      authorize: () => t('ai.auth.gemini'),
    },
    token: {
      lang: 'shell',
      via: 'command',
      where: () => t('ai.where.terminal'),
      snippet: (url, tk) => `gemini mcp add --transport http calends ${url} \\\n  --header "Authorization: Bearer ${tk}"`,
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    logo: base('/ai/antigravity.svg'),
    oauth: {
      lang: 'json',
      via: 'file',
      where: () => t('ai.where.antigravity'),
      snippet: (url) => json({ mcpServers: { calends: { serverUrl: url } } }),
      authorize: () => t('ai.auth.antigravity'),
    },
    token: {
      lang: 'json',
      via: 'file',
      where: () => t('ai.where.antigravity'),
      snippet: (url, tk) => json({ mcpServers: { calends: { serverUrl: url, headers: { Authorization: `Bearer ${tk}` } } } }),
    },
  },
  {
    id: 'grokbot',
    name: 'Grok Bot',
    logo: base('/ai/grokbot.png'),
    tile: true,
    token: {
      lang: 'yaml',
      via: 'settings',
      where: () => t('ai.where.grokbot'),
      snippet: (url, tk) => `name: calends\nurl: ${url}\nheaders:\n  Authorization: Bearer ${tk}`,
    },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    logo: base('/ai/deepseek.svg'),
    experimental: true,
    token: {
      lang: 'yaml',
      via: 'file',
      where: () => t('ai.where.file', { path: '~/.dsh/profiles/web/cordis.patch.yml' }),
      snippet: (url, tk) =>
        `- insert:\n    - id: mcp-calends\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: calends\n        transport: streamable-http\n        url: ${url}\n        headers:\n          Authorization: 'Bearer ${tk}'`,
    },
  },
  {
    id: 'http',
    name: '',
    logo: '',
    token: {
      lang: 'http',
      via: 'http',
      where: () => t('ai.where.http'),
      snippet: (url, tk) => `POST ${url}\nAuthorization: Bearer ${tk}\nContent-Type: application/json\n\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
    },
  },
];

const copy = (text: string, what = t('ai.copied')) => copyText(text, what);

function ClientLogo({ c, size = 28 }: { c: Client; size?: number }) {
  return (
    <span className="ai-logo" style={{ width: size, height: size }}>
      {!c.logo ? (
        <Icon name="link" size={size * 0.7} />
      ) : c.mono ? (
        <i style={{ maskImage: `url(${c.logo})`, WebkitMaskImage: `url(${c.logo})` }} />
      ) : (
        <img src={c.logo} alt="" className={c.tile ? 'tile' : undefined} />
      )}
    </span>
  );
}

/** 一段可复制的代码：右上角是复制按钮，左上角是语言角标 */
function CodeBlock({ code, lang, onCopy }: { code: string; lang: string; onCopy: () => void }) {
  return (
    <div className="ai-code">
      <div className="ai-code-bar">
        <span>{lang}</span>
        <button type="button" className="ai-copy" onClick={onCopy}>
          <Icon name="copy" size={14} /> {t('ai.copy')}
        </button>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

/**
 * 接入步骤：选客户端 → 按步骤接入。
 * 没有令牌时是授权登录：只列支持 OAuth 的客户端，客户端打开浏览器授权；
 * 刚生成令牌时只列能用令牌的客户端，配置里直接带上这枚令牌（关闭弹层即丢弃）。
 */
function Connect({
  url,
  token,
  client,
  setClient,
  linked,
}: {
  url: string;
  token?: { token: string; item: Token };
  client: string | null;
  setClient: (id: string | null) => void;
  /** 选中客户端后新出现的 OAuth 授权（应用名） */
  linked?: string;
}) {
  const list = CLIENTS.filter((x) => (token ? x.token : x.oauth));
  const c = list.find((x) => x.id === client);
  const stepsId = token ? 'ai-fresh-steps' : 'ai-steps';
  const name = c?.name || t('ai.clientOther');
  const via = (x: Client) => (token ? (x.token!.install ? 'install' : x.token!.via) : x.oauth!.via);
  return (
    <div className={`ai-connect ${token ? '' : 'only-oauth'}`}>
      <div className="ai-clients" role="group" aria-label={t('ai.pickClient')}>
        {list.map((x) => (
          <button
            key={x.id}
            type="button"
            aria-expanded={x.id === c?.id}
            aria-controls={x.id === c?.id ? stepsId : undefined}
            className={`ai-client ${x.id === c?.id ? 'on' : ''}`}
            onClick={() => setClient(client === x.id ? null : x.id)}
          >
            <ClientLogo c={x} />
            <span className="ai-client-text">
              {x.name || t('ai.clientOther')}
              <small>{t(`ai.via.${via(x)}`)}</small>
            </span>
          </button>
        ))}
      </div>
      {c &&
        (token ? (
          <TokenSteps id={stepsId} url={url} c={c} name={name} token={token} />
        ) : (
          <OAuthSteps id={stepsId} url={url} c={c} name={name} linked={linked} />
        ))}
    </div>
  );
}

/** OAuth：添加（只有地址）→ 在客户端里发起授权 → 授权页点「允许接入」后这里自动变成已连接 */
function OAuthSteps({ id, url, c, name, linked }: { id: string; url: string; c: Client; name: string; linked?: string }) {
  const o = c.oauth!;
  const code = o.snippet(url);
  const prompt = t('ai.agentPromptOAuth', { name, where: o.where(), code, auth: o.authorize(), verify: 'get_overview' });
  return (
    <>
      <ol id={id} className="ai-steps">
        <li className="ai-step-code">
          {o.manual ? (
            <>
              <b>{t('ai.step.add', { name })}</b>
              <span>{o.where()}</span>
              <CodeBlock code={code} lang={t('ai.mcpUrl')} onCopy={() => copy(code, t('ai.urlCopied'))} />
            </>
          ) : (
            <>
              <b>{t('ai.step.send', { name })}</b>
              <CodeBlock code={prompt} lang={t('ai.promptLabel')} onCopy={() => copy(prompt)} />
              <span className="ai-step-actions">
                {o.install && (
                  <a className="btn primary ai-install" href={o.install(url)}>
                    <ClientLogo c={c} size={18} /> {t('ai.installIn', { name })}
                  </a>
                )}
                <button type="button" className="btn plain" onClick={() => copy(code, t('ai.configCopied'))}>
                  <Icon name="copy" size={14} /> {t('ai.copyConfigOnly')}
                </button>
              </span>
            </>
          )}
        </li>
        <li>
          <b>{t('ai.step.authorize')}</b>
          <span>{o.authorize()}</span>
        </li>
        <li>
          <b>{t('ai.step.done')}</b>
          {linked ? (
            <span className="icon-text">
              <Icon name="check" size={14} /> {t('ai.step.linked', { name: linked })}
            </span>
          ) : (
            <span>{t('ai.step.waiting')}</span>
          )}
        </li>
      </ol>
    </>
  );
}

/** 令牌：刚生成的令牌已在弹层上方，只剩「发给 X」一步，不编号、不缩进 */
function TokenSteps({ id, url, c, name, token }: { id: string; url: string; c: Client; name: string; token: { token: string; item: Token } }) {
  const tk = c.token!;
  const code = tk.snippet(url, token.token);
  // 直接发给 AI 助手的一段话：说明要做什么、放在哪、具体配置，最后让它自己验证
  const prompt = t('ai.agentPrompt', { name, where: tk.where(), code, verify: 'get_overview' });
  return (
    <ol id={id} className="ai-steps single">
      <li className="ai-step-code">
        <b>
          {t('ai.step.send', { name })}
          {c.experimental && <span className="badge">{t('ai.experimental')}</span>}
        </b>
        <CodeBlock code={prompt} lang={t('ai.promptLabel')} onCopy={() => copy(prompt, t('ai.copiedWithToken'))} />
        <span className="ai-step-actions">
          {tk.install && (
            <a className="btn primary ai-install" href={tk.install(url, token.token)}>
              <ClientLogo c={c} size={18} /> {t('ai.installIn', { name })}
            </a>
          )}
          <button type="button" className="btn plain" onClick={() => copy(code, t('ai.configCopied'))}>
            <Icon name="copy" size={14} /> {t('ai.copyConfigOnly')}
          </button>
        </span>
      </li>
    </ol>
  );
}

/**
 * AI 接入：把账本以 MCP 服务的形式开放给 AI 助手。
 * 这里不做聊天，只负责开关、令牌和各家客户端的接入方式；AI 助手拿到令牌后，用自己的对话来查询、记账。
 */
export function Ai({ state, switcher }: { state: AppState; switcher?: ReactNode }) {
  const url = `${location.origin}${base('/mcp')}`;
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [grants, setGrants] = useState<OAuthGrant[] | null>(null);
  const [tools, setTools] = useState<ToolMeta[]>([]);
  const [client, setClient] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ name: string; method: Method } | null>(null);
  // 原始令牌只存在于首次展示的弹层中，关闭即丢弃。
  const [fresh, setFresh] = useState<{ token: string; item: Token } | null>(null);
  const [showTools, setShowTools] = useState(false);
  const [skill, setSkill] = useState<{ uri: string; content: string } | null>(null);
  const ro = !!state.readonly;
  const enabled = state.settings.aiEnabled !== false;
  const [failed, setFailed] = useState({ tokens: false, grants: false, tools: false });
  const load = () =>
    api<Token[]>('/api/mcp/tokens').then(
      (list) => {
        setTokens(list);
        setFailed((f) => ({ ...f, tokens: false }));
      },
      () => setFailed((f) => ({ ...f, tokens: true })),
    );
  const loadGrants = () =>
    api<OAuthGrant[]>('/api/oauth/grants').then(
      (list) => {
        setGrants(list);
        setFailed((f) => ({ ...f, grants: false }));
      },
      () => setFailed((f) => ({ ...f, grants: true })),
    );
  const loadTools = () =>
    api<ToolMeta[]>('/api/mcp/tools').then(
      (list) => {
        setTools(list);
        setFailed((f) => ({ ...f, tools: false }));
      },
      () => setFailed((f) => ({ ...f, tools: true })),
    );
  const loadSkill = () =>
    api<{ uri: string; content: string }>('/api/mcp/skill').then(
      (res) => setSkill(res),
      () => {},
    );
  useEffect(() => {
    void load();
    void loadGrants();
    void loadTools();
    void loadSkill();
  }, []);

  const downloadSkill = () => {
    if (!skill) return;
    const blob = new Blob([skill.content], { type: 'text/markdown;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = 'SKILL.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  };
  // 选中支持 OAuth 的客户端后轮询授权列表：授权页点「允许接入」后，第 3 步当场显示已连接
  const [baseline, setBaseline] = useState<string[] | null>(null);
  const watching = enabled && !fresh && grants !== null && !!CLIENTS.find((x) => x.id === client)?.oauth;
  useEffect(() => {
    if (!watching) {
      setBaseline(null);
      return;
    }
    setBaseline(grants!.map((g) => g.id));
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadGrants();
    }, 3000);
    return () => clearInterval(timer);
  }, [watching, client]);
  const linked = baseline ? grants?.find((g) => !baseline.includes(g.id))?.clientName : undefined;
  const connections =
    tokens && grants
      ? [...grants.map((g) => ({ ...g, kind: 'oauth' as const, name: g.clientName })), ...tokens.map((tk) => ({ ...tk, kind: 'token' as const }))].sort(
          (a, b) => (b.lastUsedAt ?? b.createdAt).localeCompare(a.lastUsedAt ?? a.createdAt),
        )
      : null;
  const closeFresh = () => {
    setFresh(null);
    setClient(null);
  };
  // 新建连接：从「支持的 AI 工具」点进来时预先选中它，支持授权登录的走 OAuth，否则走令牌
  const openNew = (x?: Client) => {
    setClient(x?.id ?? null);
    setCreating({ name: x?.name || 'AI', method: !x || x.oauth ? 'oauth' : 'token' });
  };
  const when = (iso?: string) => (iso ? localTime(iso, state.settings.timezone) : t('ai.neverUsed'));
  // 按领域分组，组内先读后写；读写用图标区分（参考 GitHub 细粒度令牌的权限列表）
  const groups = [...TOOL_DOMAINS, OTHER]
    .map((d) => ({ ...d, list: tools.filter((x) => toolDomain(x.name) === d).sort((a, b) => Number(a.write) - Number(b.write)) }))
    .filter((g) => g.list.length);
  const readCount = tools.filter((x) => !x.write).length;

  return (
    <>
      <Toolbar title={t('ai.title')} switcher={switcher} />
      <div className={`page fade-in ai-page ${enabled ? '' : 'off'}`}>
        {/* 状态与地址：地址是这项服务的附属信息，放在开关卡的底栏；停用时地址不可复制，下面的卡片一起变淡 */}
        <div className="ai-status-card">
          <div className="ai-status">
            {/* 开关已表示正常启用状态，只额外提示停用。 */}
            <div className="ai-status-l">
              <b className="icon-text">
                {t('settings.open.ai')}
                {!enabled && <span className="ai-badge">{t('settings.open.off')}</span>}
              </b>
              <small className="m-hide">{enabled ? t('ai.status.onHint') : t('ai.status.offHint')}</small>
            </div>
            {!ro && <Toggle checked={enabled} label={t('ai.title')} onChange={(v) => run(() => saveSettings({ aiEnabled: v }))} />}
          </div>
          <button
            type="button"
            className="ai-endpoint"
            disabled={!enabled}
            onClick={() => copy(url, t('ai.urlCopied'))}
            title={enabled ? t('ai.copy') : t('ai.status.offHint')}
          >
            <span>{t('ai.mcpUrl')}</span>
            <code>{url}</code>
            <Icon name="copy" size={15} />
          </button>
        </div>

        {skill && (
          <section className="ai-card ai-skill-card">
            <div className="ai-skill-row">
              <div className="ai-skill-text">
                <b className="icon-text">
                  <BookOpen size={15} /> {t('ai.skill.title')}
                  <span className="ai-skill-badge">SEP-2640</span>
                  <span className="ai-skill-badge">MCP Apps</span>
                </b>
                <small>{t('ai.skill.hint')}</small>
                <code className="ai-skill-uri">{skill.uri}</code>
              </div>
              <div className="ai-skill-acts">
                <button type="button" className="btn" onClick={() => copy(skill.content, t('ai.skill.copied'))}>
                  <Icon name="copy" size={14} /> {t('ai.skill.copy')}
                </button>
                <button type="button" className="btn plain" onClick={downloadSkill}>
                  <Download size={14} /> {t('ai.skill.download')}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* 支持的 AI 工具：只做展示和入口，点一个直接打开新建连接并选中它；具体步骤都在弹窗里 */}
        <section className="ai-card">
          <header>
            <CardTitle as="h2">{t('ai.agents')}</CardTitle>
          </header>
          <div className="ai-agents">
            {CLIENTS.map((x) =>
              ro ? (
                <span key={x.id} className="ai-agent">
                  <ClientLogo c={x} size={20} />
                  {x.name || t('ai.clientOther')}
                </span>
              ) : (
                <button key={x.id} type="button" className="ai-agent" onClick={() => openNew(x)}>
                  <ClientLogo c={x} size={20} />
                  {x.name || t('ai.clientOther')}
                </button>
              ),
            )}
          </div>
        </section>

        {/* OAuth 授权和令牌是同一类东西：都是一个可吊销、带权限的接入凭据，合在一张列表里，只用「凭据」列区分 */}
        <section className="ai-card">
          <header className="ai-card-head">
            <CardTitle as="h2">{copyParts(t('ai.connected', { count: connections?.length ?? 0 }))}</CardTitle>
            {!ro && (
              <button type="button" className="btn" onClick={() => openNew()}>
                <Icon name="plus" size={14} /> {t('ai.newConnection')}
              </button>
            )}
          </header>
          {(failed.tokens || failed.grants) && !connections && (
            <LoadFailed
              onRetry={() => {
                void load();
                void loadGrants();
              }}
            />
          )}
          {connections?.length === 0 && (
            <div className="ai-empty">
              <EmptyState kind="tokens" size="md" body={t('ai.noConnections')} />
            </div>
          )}
          {!!connections?.length && (
            // 列表参考 Stripe、OpenAI、Vercel 的 API Keys：名称与权限、凭据、创建和最近使用分列对齐，操作收进行尾
            <div className="ai-tokens" role="table">
              <div className="ai-token ai-token-head m-hide" role="row">
                <span role="columnheader">{t('ai.col.name')}</span>
                <span role="columnheader">{t('ai.col.credential')}</span>
                <span role="columnheader">{t('ai.col.created')}</span>
                <span role="columnheader">{t('ai.col.lastUsed')}</span>
                <span />
              </div>
              {connections.map((x) => (
                <div key={`${x.kind}:${x.id}`} className="ai-token" role="row">
                  <span className="ai-token-name" role="cell">
                    <span className="ai-token-ico" aria-hidden>
                      {x.kind === 'oauth' ? <Icon name="link" size={15} /> : <KeyRound size={15} />}
                    </span>
                    <b>{x.name}</b>
                    <span className={`ai-scope ${x.scope}`}>
                      {x.scope === 'write' ? <PencilLine size={12} /> : <Eye size={12} />}
                      {x.scope === 'write' ? t('ai.scope.write') : t('ai.scope.read')}
                    </span>
                  </span>
                  {x.kind === 'oauth' ? (
                    <span className="ai-token-key ai-cred-oauth" role="cell" title={x.redirectUri}>
                      OAuth
                    </span>
                  ) : (
                    // 与 Stripe、OpenAI 一致：开头加末 4 位，中间遮住；旧令牌没存末 4 位，只显示开头
                    <code className="ai-token-key" role="cell">
                      {x.last4 ? x.prefix.slice(0, 8) : x.prefix}
                      <span aria-hidden>••••</span>
                      {x.last4}
                    </code>
                  )}
                  <span className="ai-token-when created" role="cell">
                    <small>{t('ai.col.created')}</small>
                    {localTime(x.createdAt, state.settings.timezone, { part: 'date' })}
                  </span>
                  <span className={`ai-token-when used ${x.lastUsedAt ? '' : 'never'}`} role="cell">
                    <small>{t('ai.col.lastUsed')}</small>
                    {when(x.lastUsedAt)}
                  </span>
                  <span className="ai-token-act" role="cell">
                    {!ro && (
                      <ConfirmButton
                        hint={x.kind === 'oauth' ? t('ai.oauth.confirmRevoke', { name: x.name }) : t('ai.confirmRevoke', { name: x.name })}
                        onConfirm={() =>
                          run(async () => {
                            if (x.kind === 'oauth') {
                              await api(`/api/oauth/grants/${x.id}`, { method: 'DELETE' });
                              await loadGrants();
                            } else {
                              await api(`/api/mcp/tokens/${x.id}`, { method: 'DELETE' });
                              if (fresh?.item.id === x.id) setFresh(null);
                              await load();
                            }
                          }, t('ai.revoked'))
                        }
                      >
                        {t('ai.revoke')}
                      </ConfirmButton>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="ai-card">
          <button type="button" className="ai-tools-toggle" onClick={() => setShowTools(!showTools)} aria-expanded={showTools}>
            <span className="row">
              {/* 读写数量紧跟在总数后面，不单独占一行 */}
              <span className="ai-tools-title">
                <CardTitle as="h2">{copyParts(t('ai.tools', { count: tools.length }))}</CardTitle>
                <span className="ai-tools-legend">
                  <span>
                    <Eye size={14} /> {t('ai.toolsRead')} <span className="copy-gap" aria-hidden="true" /> {readCount}
                  </span>
                  <span className="write">
                    <PencilLine size={14} /> {t('ai.toolsWrite')} <span className="copy-gap" aria-hidden="true" /> {tools.length - readCount}
                  </span>
                </span>
              </span>
              <Icon name="down" size={16} />
            </span>
          </button>
          {failed.tools && !tools.length && <LoadFailed onRetry={() => void loadTools()} />}
          {showTools && (
            <>
              <div className="ai-tools">
                {groups.map(({ key, icon: DomainIcon, list }) => (
                  <section key={key} className="ai-tool-group">
                    <h3>
                      <DomainIcon size={15} />
                      {t(`ai.domain.${key}`)}
                      <small>{list.length}</small>
                    </h3>
                    <div className="ai-tool-list">
                      {list.map((tool) => (
                        <div key={tool.name} className={`ai-tool ${tool.write ? 'write' : ''}`}>
                          <span className="ai-tool-ico" title={tool.write ? t('ai.toolsWrite') : t('ai.toolsRead')}>
                            {tool.write ? <PencilLine size={13} /> : <Eye size={13} />}
                          </span>
                          <b>{tool.title ?? tool.name}</b>
                          <code>{tool.name}</code>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            </>
          )}
        </section>
      </div>

      {creating !== null && (
        <NewConnection
          initialName={creating.name}
          initialMethod={creating.method}
          connect={<Connect url={url} client={client} setClient={setClient} linked={linked} />}
          onClose={() => {
            setCreating(null);
            setClient(null);
          }}
          onCreated={(r) => {
            setFresh(r);
            setCreating(null);
            load();
          }}
        />
      )}
      {fresh && (
        <Sheet
          title={t('ai.created.title')}
          onClose={closeFresh}
          foot={
            <>
              <span className="grow" />
              <button className="btn primary" onClick={closeFresh}>
                {t('ai.created.saved')}
              </button>
            </>
          }
        >
          <div className="stack">
            <div className="ai-fresh">
              <div className="ai-fresh-head">
                <b>{fresh.item.name}</b>
                <span className={`ai-scope ${fresh.item.scope}`}>{fresh.item.scope === 'write' ? t('ai.scope.write') : t('ai.scope.read')}</span>
              </div>
              <CodeBlock code={fresh.token} lang={t('ai.step.token')} onCopy={() => copy(fresh.token, t('ai.created.tokenCopied'))} />
              <p className="ai-warn">
                <Icon name="key" size={14} /> {t('ai.created.foot')}
              </p>
            </div>
            <Connect url={url} token={fresh} client={client} setClient={setClient} />
          </div>
        </Sheet>
      )}
    </>
  );
}

type Method = 'oauth' | 'token';

/**
 * 新建连接：先选授权方式。授权登录由 AI 应用发起，这里只给出各应用的步骤；令牌在这里生成。
 * 两种连接都出现在「已连接」里，都能随时吊销。
 */
function NewConnection({
  initialName,
  initialMethod,
  connect,
  onClose,
  onCreated,
}: {
  initialName: string;
  initialMethod: Method;
  connect: ReactNode;
  onClose: () => void;
  onCreated: (r: { token: string; item: Token }) => void;
}) {
  const [method, setMethod] = useState<Method>(initialMethod);
  const [name, setName] = useState(initialName);
  const [scope, setScope] = useState<'write' | 'read'>('write');
  const create = () =>
    run(async () => {
      onCreated(await api<{ token: string; item: Token }>('/api/mcp/tokens', { method: 'POST', body: JSON.stringify({ name, scope }) }));
    });
  return (
    <Sheet
      title={t('ai.newConnection')}
      onClose={onClose}
      foot={
        method === 'token' ? (
          <>
            <span className="grow" />
            <button className="btn" onClick={onClose}>
              {t('ai.cancel')}
            </button>
            <button className="btn primary" disabled={!name.trim()} onClick={create}>
              {t('ai.generate')}
            </button>
          </>
        ) : (
          <>
            <span className="grow" />
            <button className="btn primary" onClick={onClose}>
              {t('ai.step.done')}
            </button>
          </>
        )
      }
    >
      <div className="stack">
        <div className="ai-field">
          <span>{t('ai.method.label')}</span>
          <div className="ai-scopes" role="radiogroup" aria-label={t('ai.method.label')}>
            {(['oauth', 'token'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={method === m}
                className={`ai-scope-card ${method === m ? 'on' : ''}`}
                onClick={() => setMethod(m)}
              >
                <span className="ai-radio" />
                <span>
                  <b>{t(`ai.method.${m}`)}</b>
                  <small>{t(`ai.method.${m}Desc`)}</small>
                </span>
              </button>
            ))}
          </div>
        </div>
        {method === 'oauth' ? connect : <TokenForm name={name} setName={setName} scope={scope} setScope={setScope} />}
      </div>
    </Sheet>
  );
}

function TokenForm({
  name,
  setName,
  scope,
  setScope,
}: {
  name: string;
  setName: (v: string) => void;
  scope: 'write' | 'read';
  setScope: (v: 'write' | 'read') => void;
}) {
  return (
    <>
      <label className="ai-field">
        <span>{t('ai.name')}</span>
        <input value={name} placeholder={t('ai.namePlaceholder')} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
      </label>
      <div className="ai-field">
        <span>{t('ai.scope.label')}</span>
        <div className="ai-scopes" role="radiogroup" aria-label={t('ai.scope.label')}>
          {(['write', 'read'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              className={`ai-scope-card ${scope === s ? 'on' : ''}`}
              onClick={() => setScope(s)}
            >
              <span className="ai-radio" />
              <span>
                <b>{s === 'write' ? t('ai.scope.write') : t('ai.scope.read')}</b>
                <small>{s === 'write' ? t('ai.scope.writeDesc') : t('ai.scope.readDesc')}</small>
              </span>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
