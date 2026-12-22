// 声明式 Webhook 渠道包（Tier 1）：插件只给出请求模板，宿主按模板渲染后经插件严格档出站（worker/egress.ts egressPlugin）。
// 插件渠道不写进 settings.channels：通知分派时由这里另外列出，没有启用的插件渠道时什么都不做。
import { validateWebhookTemplate, type WebhookChannelTemplate } from '../../shared/plugin-contract.ts';
import type { Env } from '../env.ts';
import { EgressCircuitBreaker, egressPlugin, isPluginUrl, type PluginEgressOptions } from '../egress.ts';
import type { Digest } from '../notify.ts';
import { digestFields, remotePluginChannels } from './remote.ts';
import { effectiveConfig, listPlugins, readSecrets, type InstalledPlugin } from './store.ts';
import { knownRevokedIds } from './github.ts';

export { digestFields };

const PLACEHOLDER_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const breaker = new EgressCircuitBreaker({ threshold: 5, cooldownMs: 10 * 60_000 });

export interface PluginChannel {
  /** plugin:<插件 ID>:<模板 ID> */
  id: string;
  name: string;
  send(d: Digest): Promise<void>;
}

/** 按 JSON 字符串转义：模板校验保证占位符都在字符串字面量里，换进去的值不能闭合引号注入新字段 */
const jsonEscape = (s: string) => JSON.stringify(s).slice(1, -1);

export function renderTemplate(
  text: string,
  values: { digest?: Record<string, string>; config: Record<string, string> },
  mode: 'json' | 'text' | 'header',
): string {
  return text.replace(PLACEHOLDER_RE, (_, name: string) => {
    const [ns, key] = [name.slice(0, name.indexOf('.')), name.slice(name.indexOf('.') + 1)];
    const table = ns === 'digest' && mode !== 'header' ? values.digest : ns === 'config' || ns === 'secret' ? values.config : undefined;
    if (!table || !Object.hasOwn(table, key)) throw new Error(`missing value for {{${name}}}`);
    const v = table[key];
    if (mode === 'header' && /[\r\n]/.test(v)) throw new Error(`invalid header value for {{${name}}}`);
    return mode === 'json' ? jsonEscape(v) : v;
  });
}

/** 一个模板渲染成的请求：地址、出站白名单、请求头与请求体 */
export function buildRequest(
  p: Pick<InstalledPlugin, 'grantedCaps'>,
  w: WebhookChannelTemplate,
  config: Record<string, string>,
  digest: Record<string, string>,
): { url: string; init: PluginEgressOptions } {
  const ref = /^\{\{\s*config\.([a-zA-Z0-9]+)\s*\}\}$/.exec(w.url);
  const url = ref ? (config[ref[1]] ?? '').trim() : w.url;
  if (!url || !isPluginUrl(url)) throw new Error('webhook address must be a public https URL');
  // 用户亲手填的地址就是用户授权的目的地；写死的地址必须在清单的出站白名单里（安装时已校验）
  const allowedHosts = ref ? [new URL(url).hostname.toLowerCase(), ...p.grantedCaps.egress] : [...p.grantedCaps.egress];
  const headers: Record<string, string> = { 'content-type': w.contentType === 'text/plain' ? 'text/plain; charset=utf-8' : 'application/json' };
  for (const [k, v] of Object.entries(w.headers)) headers[k] = renderTemplate(v, { config }, 'header');
  const body = renderTemplate(w.body, { digest, config }, w.contentType === 'application/json' ? 'json' : 'text');
  if (w.contentType === 'application/json') JSON.parse(body);
  return { url, init: { allowedHosts, method: w.method, headers, body, breaker, maxBytes: 64 * 1024, timeoutMs: 15_000 } };
}

/** 模板字段的取值：Webhook 渠道的普通字段只读用户亲手保存的 userConfig（绝不采信安装包预设的 sourceConfig），secret 字段读只写密钥 */
async function fieldValues(env: Env, p: InstalledPlugin, w: WebhookChannelTemplate): Promise<Record<string, string>> {
  const secrets = w.fields.some((f) => f.secret) ? await readSecrets(env, p.id) : {};
  const out: Record<string, string> = {};
  for (const f of w.fields) {
    const v = f.secret ? secrets[f.key] : p.userConfig[f.key];
    if (typeof v === 'string' && v) out[f.key] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[f.key] = String(v);
  }
  return out;
}

/** 某个插件的一个 Webhook 模板对应的发送渠道；配置不全时返回 undefined（不算开启） */
async function channelOf(env: Env, p: InstalledPlugin, raw: WebhookChannelTemplate): Promise<PluginChannel | undefined> {
  const checked = validateWebhookTemplate(raw);
  if (!checked.ok) return undefined;
  const w = checked.value;
  const cfg = effectiveConfig(p);
  if (!cfg.ok) return undefined;
  const values = await fieldValues(env, p, w);
  const ref = /^\{\{\s*config\.([a-zA-Z0-9]+)\s*\}\}$/.exec(w.url);
  if (ref && !values[ref[1]]) return undefined;
  return {
    id: `plugin:${p.id}:${w.id}`,
    name: `${p.manifest.name}: ${w.name}`,
    async send(d) {
      const { url, init } = buildRequest(p, w, values, digestFields(d, env.SITE_URL ?? ''));
      const res = await egressPlugin(url, init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
  };
}

/**
 * 已启用插件的 Webhook 渠道。only：只要某一个（plugin:<id>:<模板>），给测试发送用。
 * Tier 1 声明式包与 Tier 3 远程渠道；表不存在（旧库、测试替身）时当作没有插件渠道，绝不影响核心渠道的发送。
 */
export async function pluginChannels(env: Env, only?: string): Promise<PluginChannel[]> {
  let plugins: InstalledPlugin[];
  let revoked: ReadonlySet<string>;
  try {
    plugins = (await listPlugins(env)).plugins;
    revoked = plugins.length ? await knownRevokedIds(env) : new Set();
  } catch {
    return [];
  }
  const out: PluginChannel[] = [];
  for (const p of plugins) {
    if (revoked.has(p.id) || p.status !== 'enabled' || p.tier !== 1 || !p.manifest.contributes.webhooks?.length) continue;
    for (const w of p.manifest.contributes.webhooks) {
      if (only && only !== `plugin:${p.id}:${w.id}`) continue;
      // 一个插件读取失败只少它自己这条，核心渠道与其他插件照常发送
      const c = await channelOf(env, p, w).catch((e) => void console.error('[plugins:webhook]', p.id, e));
      if (c) out.push(c);
    }
  }
  // Tier 3 远程提醒渠道：同样只在启用且用户填了签名密钥时出现
  return out.concat(
    await remotePluginChannels(
      env,
      plugins.filter((p) => !revoked.has(p.id)),
      only,
    ).catch(() => []),
  );
}
