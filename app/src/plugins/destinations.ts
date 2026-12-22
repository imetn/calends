import type { PluginContributes, PluginManifest } from '../../../shared/plugin-contract.ts';

const CONFIG_URL_RE = /^\{\{\s*config\.([a-zA-Z0-9]+)\s*\}\}$/;

/**
 * 插件会把数据发往哪里：清单声明的主机，加上提醒渠道里由用户自己填的地址。
 * 用户填的地址不在清单的 egress 里，漏掉它权限里就会显示「无」。没填好的记成 null，由界面写「你填写的地址」。
 */
export function sendDestinations(
  egress: PluginManifest['capabilities']['egress'],
  webhooks: PluginContributes['webhooks'] = [],
  config: Record<string, unknown> = {},
): Array<string | null> {
  const out = new Set<string | null>(egress);
  for (const w of webhooks) {
    const key = CONFIG_URL_RE.exec(w.url)?.[1];
    if (key) out.add(originOf(Object.hasOwn(config, key) ? config[key] : undefined));
  }
  return [...out];
}

function originOf(raw: unknown): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw.trim())) return null;
  const { origin } = new URL(raw.trim());
  return origin === 'null' ? null : origin;
}
