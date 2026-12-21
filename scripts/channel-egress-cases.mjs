import { readFileSync } from 'node:fs';

// 11 个内置通知渠道的出站快照用例：渠道适配器化前后，同一份提醒发出的 URL、请求头与请求体必须逐字节一致。
// 快照 shared/fixtures/channel-egress.json 由重构前的 worker/channels.ts 生成；用虚构令牌与地址，不含真实凭据。

/** 固定时间：飞书按秒、钉钉按毫秒签名，时间不固定快照就不可复现 */
export const FIXED_NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

export const digest = {
  key: 'daily:2026-01-02',
  kind: 'daily',
  subject: 'Fictional digest: 2 renewals',
  intro: 'Two fictional subscriptions renew soon.',
  date: '2026-01-02',
  stats: [
    { label: 'This month', value: '$42.00' },
    { label: 'Charges', value: '3' },
  ],
  sections: [
    {
      heading: 'Due soon',
      rows: [
        { title: 'Fictional Music', amount: '$9.99', amountSub: '¥72.00', days: 1, detail: 'Jan 3 / Visa 0000', note: 'Intro price ends', icon: '🎵' },
        { title: 'Example <Cloud> & Co', amount: '€5.00', sub: 'Monthly', tone: 'warn' },
      ],
    },
    {
      heading: 'Monthly bill',
      rows: [{ title: 'Demo Storage', amount: '$2.00', detail: 'Paid', days: 0 }],
      total: { label: 'Total', amount: '$16.99' },
    },
  ],
};

const ch = (kind, config, name = `Fictional ${kind}`) => ({ id: `ch-${kind}`, name, kind, enabled: true, config });

export const cases = [
  { name: 'email-inline', channel: ch('email', { to: 'owner@example.test' }), email: { supportsInlineAttachments: true } },
  { name: 'email-plain', channel: ch('email', { to: 'owner@example.test' }), email: { supportsInlineAttachments: false } },
  { name: 'telegram', channel: ch('telegram', { token: '000:fictional-token', chatId: '-100123' }) },
  { name: 'lark', channel: ch('lark', { webhook: 'https://open.feishu.example.test/hook/abc' }) },
  { name: 'lark-signed', channel: ch('lark', { webhook: 'https://open.feishu.example.test/hook/abc', secret: 'fictional-secret' }) },
  { name: 'dingtalk', channel: ch('dingtalk', { webhook: 'https://oapi.dingtalk.example.test/robot/send?access_token=x' }) },
  { name: 'dingtalk-signed', channel: ch('dingtalk', { webhook: 'https://oapi.dingtalk.example.test/robot/send', secret: 'SECfictional' }) },
  { name: 'wecom', channel: ch('wecom', { webhook: 'https://qyapi.weixin.example.test/cgi-bin/webhook/send?key=k' }) },
  { name: 'bark', channel: ch('bark', { key: 'fictional-device' }) },
  { name: 'bark-server', channel: ch('bark', { key: 'fictional-device', server: 'http://192.168.1.2:8080/' }) },
  { name: 'ntfy', channel: ch('ntfy', { topic: 'fictional-topic' }) },
  { name: 'ntfy-token', channel: ch('ntfy', { topic: 'fictional-topic', server: 'http://ntfy.lan:81/', token: ' tk_fictional ' }) },
  { name: 'serverchan', channel: ch('serverchan', { key: 'SCTfictional' }) },
  { name: 'serverchan3', channel: ch('serverchan', { key: 'sctp1234tfictional' }) },
  { name: 'discord', channel: ch('discord', { webhook: 'https://discord.example.test/api/webhooks/1/x' }) },
  { name: 'slack', channel: ch('slack', { webhook: 'https://hooks.slack.example.test/services/T/B/X' }) },
  { name: 'webhook', channel: ch('webhook', { url: 'http://relay.lan:9000/hook', header: 'Authorization: Bearer fictional:tok' }) },
];

/** 各渠道判定成功需要的返回体 */
const okBody = { telegram: { ok: true }, lark: { code: 0 }, dingtalk: { errcode: 0 }, wecom: { errcode: 0 }, serverchan: { code: 0 } };

const bytes = (v) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : undefined);
const serialize = (v) =>
  JSON.parse(
    JSON.stringify(v, (_k, x) => {
      const b = bytes(x);
      return b ? { base64: Buffer.from(b).toString('base64') } : x;
    }),
  );

/** 用 mock fetch 与 mock 邮件绑定跑一遍全部用例，返回每个用例的出站记录；文案固定用英文 */
export async function capture(sendTo) {
  const { flatten, setLocale } = await import('../shared/i18n.ts');
  const messages = {};
  for (const ns of ['core', 'common', 'notify'])
    flatten(ns, JSON.parse(readFileSync(new URL(`../shared/locales/en/${ns}.json`, import.meta.url), 'utf8')), messages);
  setLocale('en', [messages]);
  const out = {};
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    for (const c of cases) {
      const calls = [];
      globalThis.fetch = async (input, init = {}) => {
        const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...init.headers };
        calls.push({ url: String(input), method: init.method, headers, body: init.body, timeout: !!init.signal });
        return new Response(JSON.stringify(okBody[c.channel.kind] ?? { ok: 1 }), { status: 200 });
      };
      const env = {
        SITE_URL: 'https://calends.example.test',
        ASSETS: { fetch: async () => new Response(new Uint8Array([137, 80, 78, 71, 1, 2, 3]), { headers: { 'content-type': 'image/png' } }) },
        ...(c.email
          ? {
              MAIL_FROM: 'bot@example.test',
              EMAIL: {
                kind: 'cloudflare',
                supportsInlineAttachments: c.email.supportsInlineAttachments,
                send: async (m) => void calls.push({ email: serialize(m) }),
              },
            }
          : {}),
      };
      await sendTo(env, c.channel, digest);
      out[c.name] = calls;
    }
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
  return out;
}
