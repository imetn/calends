// 通知渠道适配器：同一份提醒，按各家机器人 / 推送服务的格式发出去。11 个内置渠道在这里静态注册，
// worker/channels.ts 的 sendTo 按渠道类型委托过来。出站一律走一方档出站网关（用户自己配置的地址，保持原有行为）。
// 邮件支持 Cloudflare Email Sending 与 Docker/Node 原生 SMTP；没有的话，Telegram、飞书、钉钉、企业微信、Bark、ntfy、Server酱、Discord、Slack、通用 Webhook 任选。
import { esc, relDays } from '../../shared/format.ts';
import { t } from '../../shared/i18n.ts';
import type { Channel, ChannelKind } from '../../shared/types.ts';
import { egressFirstParty } from '../egress.ts';
import { emailAssetPaths, loadEmailAttachments, renderEmail } from '../email.ts';
import type { EmailBindingAttachment, Env } from '../env.ts';
import type { Digest, Row, Section } from '../notify.ts';

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

function isValidEmail(raw: string): boolean {
  if (raw.length < 3 || raw.length > 254 || hasControlChar(raw)) return false;
  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@') || at > 64) return false;
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!EMAIL_RE.test(raw)) return false;
  return domain.split('.').every((label) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'));
}

/** 金额：原币，后面带上折合本位币 */
const amountOf = (r: Row) => [r.amount, r.amountSub ? `(${r.amountSub})` : ''].filter(Boolean).join(' ');
/** 小节标题带上条数 */
const headingOf = (s: Section) => `${s.heading} · ${s.rows.length}`;
/** 说明：没有专门的 detail 时用 sub；有距今天数时补在前面，附加提示放最后 */
const metaOf = (r: Row) => [r.detail && r.days != null ? relDays(r.days) : '', r.detail ?? r.sub, r.note].filter(Boolean).join(' · ');

/** 纯文本：Bark、ntfy、通用 Webhook 等用 */
export function toText(d: Digest, siteUrl: string): string {
  const lines = [d.intro, ''];
  if (d.stats?.length) lines.push(d.stats.map((x) => `${x.label} ${x.value}`).join(' · '), '');
  for (const s of d.sections) {
    lines.push(t('notify.text.heading', { heading: headingOf(s) }));
    for (const r of s.rows) {
      const meta = metaOf(r);
      lines.push(`· ${r.title}${r.amount ? `  ${amountOf(r)}` : ''}${meta ? `\n  ${meta}` : ''}`);
    }
    if (s.total) lines.push(`${s.total.label}  ${s.total.amount}`);
    lines.push('');
  }
  lines.push(`${siteUrl}/`);
  return lines.join('\n').trim();
}

/** 各家 Markdown 方言里的灰色小字；不支持颜色的原样输出 */
type Grey = (s: string) => string;
const plain: Grey = (s) => s;
const GREY = {
  lark: (s: string) => `<font color='grey'>${s}</font>`,
  wecom: (s: string) => `<font color="comment">${s}</font>`,
  dingtalk: (s: string) => `<font color=#8a8a8a>${s}</font>`,
} satisfies Record<string, Grey>;

/** 一个小节的 Markdown：标题带条数，每条一行（名称、金额、折合，说明用灰色），月度账单附合计 */
function sectionMarkdown(s: Section, grey: Grey): string {
  const out = [`**${headingOf(s)}**`];
  for (const r of s.rows) {
    const meta = metaOf(r);
    out.push(`- **${r.title}**${r.amount ? `　${r.amount}` : ''}${r.amountSub ? ` ${grey(r.amountSub)}` : ''}${meta ? `　${grey(meta)}` : ''}`);
  }
  if (s.total) out.push(`**${s.total.label}　${s.total.amount}**`);
  return out.join('\n');
}

/** Markdown：钉钉、企业微信、Discord、Server酱、Slack */
export function toMarkdown(d: Digest, siteUrl: string, grey: Grey = plain): string {
  const out = [d.intro];
  if (d.stats?.length) out.push(d.stats.map((x) => `${x.label} **${x.value}**`).join('　'));
  for (const s of d.sections) out.push(sectionMarkdown(s, grey));
  out.push(`[${t('notify.email.open')} →](${siteUrl}/)`);
  return out.join('\n\n').trim();
}

/** 飞书卡片：导语、各小节之间用分隔线，底部一个打开后台的按钮 */
function toLarkCard(d: Digest, siteUrl: string) {
  const blocks: unknown[] = [{ tag: 'markdown', content: d.intro }];
  if (d.stats?.length) blocks.push({ tag: 'markdown', content: d.stats.map((x) => `${x.label} **${x.value}**`).join('　') });
  for (const s of d.sections) blocks.push({ tag: 'hr' }, { tag: 'markdown', content: sectionMarkdown(s, GREY.lark) });
  blocks.push({
    tag: 'action',
    actions: [{ tag: 'button', text: { tag: 'plain_text', content: t('notify.email.open') }, type: 'primary', url: `${siteUrl}/` }],
  });
  return {
    config: { wide_screen_mode: true },
    header: { template: d.kind === 'test' ? 'grey' : 'blue', title: { tag: 'plain_text', content: d.subject } },
    elements: blocks,
  };
}

/** Telegram 的 HTML 子集 */
function toTelegram(d: Digest, siteUrl: string): string {
  const out = [`<b>${esc(d.subject)}</b>`, esc(d.intro), ''];
  if (d.stats?.length) out.push(d.stats.map((x) => `${esc(x.label)} <b>${esc(x.value)}</b>`).join(' · '), '');
  for (const s of d.sections) {
    out.push(`<b>${esc(headingOf(s))}</b>`);
    for (const r of s.rows) {
      const meta = metaOf(r);
      out.push(
        `• <b>${esc(r.title)}</b>${r.amount ? `  <code>${esc(r.amount)}</code>` : ''}${r.amountSub ? ` ${esc(r.amountSub)}` : ''}${meta ? `\n  <i>${esc(meta)}</i>` : ''}`,
      );
    }
    if (s.total) out.push(`<b>${esc(s.total.label)}  ${esc(s.total.amount)}</b>`);
    out.push('');
  }
  out.push(`<a href="${esc(siteUrl)}/">${esc(t('notify.email.open'))} →</a>`);
  return out.join('\n').trim().slice(0, 4000);
}

async function hmacBase64(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined;
  const res = await egressFirstParty(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('non-object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`invalid JSON response (${raw.slice(0, 120)})`);
  }
}

/** 不少机器人接口出错也返回 200，要看返回体里的错误码；读取超时或非 JSON 返回必须抛错，不能当成功 */
async function expectOk(res: Response, field: string, okValues: unknown[]): Promise<void> {
  const body = await readJsonObject(res);
  if (!okValues.includes(body[field]))
    throw new Error(`${field}=${String(body[field])} ${String(body.msg ?? body.errmsg ?? body.message ?? body.description ?? '')}`.trim());
}

/** 飞书自定义机器人 v2 成功返回 code=0 或旧版 StatusCode=0；缺少成功码或任一非零码均视为失败 */
async function expectLarkOk(res: Response): Promise<void> {
  const body = await readJsonObject(res);
  if (body.code !== undefined && body.code !== 0) {
    throw new Error(`code=${String(body.code)} ${String(body.msg ?? body.message ?? '')}`.trim());
  }
  if (body.StatusCode !== undefined && body.StatusCode !== 0) {
    throw new Error(`StatusCode=${String(body.StatusCode)} ${String(body.StatusMessage ?? '')}`.trim());
  }
  if (body.code !== 0 && body.StatusCode !== 0) {
    throw new Error(`lark response missing success code ${String(body.msg ?? body.message ?? body.error ?? '')}`.trim());
  }
}

/** field 是 notify.channel.field 下的键 */
const need = (c: Channel, k: string, field: string) => {
  const v = c.config[k]?.trim();
  if (!v) throw new Error(t('notify.channel.missing', { channel: c.name, field: t(`notify.channel.field.${field}`) }));
  return v;
};

/** 渠道适配器：把一份提醒发到一个渠道；失败时抛错，由调用方记录 */
export interface ChannelAdapter {
  kind: ChannelKind;
  send(env: Env, c: Channel, d: Digest): Promise<void>;
}

/** 内置渠道的静态注册表；键与 ChannelKind 一一对应，少一个类型检查就过不了 */
export const CHANNEL_ADAPTERS: Readonly<Record<ChannelKind, ChannelAdapter>> = {
  email: {
    kind: 'email',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const rawTo = c.config.to ?? '';
      if (hasControlChar(rawTo)) throw new Error(t('notify.channel.invalidEmail'));
      const to = need(c, 'to', 'to');
      if (!isValidEmail(to)) throw new Error(t('notify.channel.invalidEmail'));
      if (!env.EMAIL || !env.MAIL_FROM) throw new Error(env.EMAIL_ERROR || t('notify.channel.emailNotConfigured'));
      const from = { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME || t('notify.sender') };
      if (env.EMAIL.supportsInlineAttachments) {
        const { inline, attachments } = await loadEmailAttachments(env.ASSETS, emailAssetPaths(d));
        const { html, text } = attachments.length ? renderEmail(d, site, inline) : renderEmail(d, site);
        const mapped: EmailBindingAttachment[] | undefined = attachments.length
          ? attachments.map((a) => ({ content: a.content, filename: a.filename, type: a.contentType, disposition: 'inline', contentId: a.cid }))
          : undefined;
        await env.EMAIL.send({ from, to, subject: d.subject, text, html, ...(mapped ? { attachments: mapped } : {}) });
        return;
      }
      const { html, text } = renderEmail(d, site);
      await env.EMAIL.send({ from, to, subject: d.subject, text, html });
      return;
    },
  },
  telegram: {
    kind: 'telegram',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const token = need(c, 'token', 'botToken');
      const res = await post(`https://api.telegram.org/bot${token}/sendMessage`, {
        chat_id: need(c, 'chatId', 'chatId'),
        text: toTelegram(d, site),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      return expectOk(res, 'ok', [true]);
    },
  },
  lark: {
    kind: 'lark',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      // 飞书 / Lark 自定义机器人：可选签名校验（timestamp + "\n" + secret 作为 HMAC 的 key，对空串签名）
      const url = need(c, 'webhook', 'webhook');
      const secret = c.config.secret?.trim();
      const ts = Math.floor(Date.now() / 1000).toString();
      const sign = secret ? { timestamp: ts, sign: await hmacBase64(`${ts}\n${secret}`, '') } : {};
      const res = await post(url, {
        ...sign,
        msg_type: 'interactive',
        card: toLarkCard(d, site),
      });
      return expectLarkOk(res);
    },
  },
  dingtalk: {
    kind: 'dingtalk',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      // 钉钉群机器人：加签时 sign = base64(HMAC-SHA256(secret, timestamp + "\n" + secret))，拼在 URL 上
      let url = need(c, 'webhook', 'webhook');
      const secret = c.config.secret?.trim();
      if (secret) {
        const ts = Date.now().toString();
        url += `${url.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${encodeURIComponent(await hmacBase64(secret, `${ts}\n${secret}`))}`;
      }
      const res = await post(url, { msgtype: 'markdown', markdown: { title: d.subject, text: `### ${d.subject}\n\n${toMarkdown(d, site, GREY.dingtalk)}` } });
      return expectOk(res, 'errcode', [0]);
    },
  },
  wecom: {
    kind: 'wecom',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const res = await post(need(c, 'webhook', 'webhook'), {
        msgtype: 'markdown',
        markdown: { content: `### ${d.subject}\n${toMarkdown(d, site, GREY.wecom)}`.slice(0, 4000) },
      });
      return expectOk(res, 'errcode', [0]);
    },
  },
  bark: {
    kind: 'bark',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const server = (c.config.server?.trim() || 'https://api.day.app').replace(/\/$/, '');
      await post(`${server}/push`, {
        device_key: need(c, 'key', 'deviceKey'),
        title: d.subject,
        body: toText(d, site),
        url: `${site}/`,
        group: t('notify.appName'),
      });
      return;
    },
  },
  ntfy: {
    kind: 'ntfy',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const server = (c.config.server?.trim() || 'https://ntfy.sh').replace(/\/$/, '');
      const auth: Record<string, string> = c.config.token?.trim() ? { authorization: `Bearer ${c.config.token.trim()}` } : {};
      await post(server, { topic: need(c, 'topic', 'topic'), title: d.subject, message: toText(d, site), click: `${site}/`, markdown: false }, auth);
      return;
    },
  },
  serverchan: {
    kind: 'serverchan',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const key = need(c, 'key', 'sendKey');
      // sctp 开头的是 Server酱³，地址不同
      const m = key.match(/^sctp(\d+)t/);
      const url = m ? `https://${m[1]}.push.ft07.com/send/${key}.send` : `https://sctapi.ftqq.com/${key}.send`;
      const res = await post(url, { title: d.subject, desp: toMarkdown(d, site) });
      return expectOk(res, 'code', [0]);
    },
  },
  discord: {
    kind: 'discord',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      await post(need(c, 'webhook', 'webhook'), {
        username: t('notify.appName'),
        embeds: [{ title: d.subject, description: toMarkdown(d, site).slice(0, 4000), url: `${site}/`, color: 0x3e63dd }],
      });
      return;
    },
  },
  slack: {
    kind: 'slack',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const md = toMarkdown(d, site)
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/\[(.+?)\]\((.+?)\)/g, '<$2|$1>');
      await post(need(c, 'webhook', 'webhook'), { text: `*${d.subject}*\n${md}` });
      return;
    },
  },
  webhook: {
    kind: 'webhook',
    async send(env, c, d) {
      const site = env.SITE_URL ?? '';
      const url = need(c, 'url', 'url');
      const headers: Record<string, string> = {};
      if (c.config.header?.includes(':')) {
        const [k, ...v] = c.config.header.split(':');
        headers[k.trim()] = v.join(':').trim();
      }
      const html = renderEmail(d, site).html;
      const { inline, attachments } = await loadEmailAttachments(env.ASSETS, emailAssetPaths(d));
      const inlineHtml = attachments.length ? renderEmail(d, site, inline).html : html;
      await post(
        url,
        {
          subject: d.subject,
          intro: d.intro,
          kind: d.kind,
          sections: d.sections,
          text: toText(d, site),
          markdown: toMarkdown(d, site),
          html,
          inlineHtml,
          attachments,
          url: `${site}/`,
        },
        headers,
      );
      return;
    },
  },
};

/** 按类型取适配器；未知类型（旧数据或手改的设置）返回 undefined，不按原型链误取 */
export function channelAdapter(kind: string): ChannelAdapter | undefined {
  return Object.hasOwn(CHANNEL_ADAPTERS, kind) ? CHANNEL_ADAPTERS[kind as ChannelKind] : undefined;
}
