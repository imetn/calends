// 官方插件目录：随宿主一起打包的 5 个官方插件（examples/plugins/*/bundle.json），用静态 JSON 导入，
// Cloudflare Workers 与 Docker 运行时都不读文件系统。安装仍走 previewBundle / installBundle 的全部清单、哈希与风险扩大检查，
// 只是来源由服务端标成 official；客户端请求体里写的来源一律不采信。
import { assessPluginRisk, isPluginSvgIcon, validatePluginManifest, type PluginManifest, type PluginRisk } from '../../shared/plugin-contract.ts';
import bankCsvImporter from '../../examples/plugins/bank-csv-importer/bundle.json' with { type: 'json' };
import barkWebhook from '../../examples/plugins/bark-webhook/bundle.json' with { type: 'json' };
import fxProviderAdapter from '../../examples/plugins/fx-provider-adapter/bundle.json' with { type: 'json' };
import monthlyBudgetCard from '../../examples/plugins/monthly-budget-card/bundle.json' with { type: 'json' };
import nordTheme from '../../examples/plugins/nord-theme/bundle.json' with { type: 'json' };
import { canonicalJson, type PluginBundle } from './store.ts';

/** 目录条目：给界面看的元数据，安装时由服务端按 id 取回原包 */
export interface OfficialCatalogItem {
  id: string;
  name: string;
  version: string;
  tier: 1 | 2 | 3;
  description?: string;
  author?: string;
  icon?: string;
  origin: 'official';
  capabilities: PluginManifest['capabilities'];
  /** 贡献点摘要：每类贡献的条目数，只列非空的 */
  contributes: Record<string, number>;
  risk: PluginRisk;
}

interface OfficialEntry {
  item: OfficialCatalogItem;
  bundle: PluginBundle;
  manifest: PluginManifest;
}

const RAW: readonly unknown[] = [nordTheme, monthlyBudgetCard, barkWebhook, bankCsvImporter, fxProviderAdapter];

function summarize(m: PluginManifest): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(m.contributes)) {
    if (Array.isArray(v) && v.length) out[k] = v.length;
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = 1;
      // 远程钩子再按子项细分（remote.fxProvider 等），市场据此分类
      for (const [rk, rv] of Object.entries(v)) if (rv) out[`${k}.${rk}`] = 1;
    }
  }
  return out;
}

/** 首次使用时校验并缓存；任何一个官方包的清单不合格都直接报错（构建期测试兜底，不会静默丢一个） */
let cache: Map<string, OfficialEntry> | undefined;
function entries(): Map<string, OfficialEntry> {
  if (cache) return cache;
  const map = new Map<string, OfficialEntry>();
  for (const raw of RAW) {
    const b = raw as { manifest?: unknown; assets?: unknown };
    const r = validatePluginManifest(b.manifest);
    if (!r.ok) throw new Error(`official plugin manifest is invalid: ${r.issues.map((i) => `${i.path} ${i.code}`).join('; ')}`);
    const { risk: _r, ...manifest } = r.value;
    if (map.has(manifest.id)) throw new Error(`duplicate official plugin ${manifest.id}`);
    map.set(manifest.id, {
      manifest,
      bundle: { manifest: b.manifest, ...(b.assets && typeof b.assets === 'object' ? { assets: b.assets } : {}) },
      item: {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        tier: manifest.tier,
        ...(manifest.description ? { description: manifest.description } : {}),
        ...(manifest.author ? { author: manifest.author } : {}),
        ...(manifest.icon ? { icon: manifest.icon } : {}),
        origin: 'official',
        capabilities: manifest.capabilities,
        contributes: summarize(manifest),
        risk: assessPluginRisk(manifest),
      },
    });
  }
  cache = map;
  return map;
}

export const officialCatalog = (): OfficialCatalogItem[] => [...entries().values()].map((e) => e.item);

/** 官方原包的副本：调用方改动不影响缓存 */
export function officialBundle(id: string): PluginBundle | undefined {
  const e = entries().get(id);
  return e ? (JSON.parse(JSON.stringify(e.bundle)) as PluginBundle) : undefined;
}

/** 官方内置包的随包 SVG 图标（供市场安装前隔离展示；只有 manifest.icon 指向 .svg 资源时返回） */
export function officialIconSvg(id: string): { content: string; sha256: string } | undefined {
  const e = entries().get(id);
  const icon = e?.manifest.icon;
  if (!e || !isPluginSvgIcon(icon)) return undefined;
  const sha256 = e.manifest.assets?.[icon];
  const content = e.bundle.assets && typeof e.bundle.assets === 'object' ? (e.bundle.assets as Record<string, unknown>)[icon] : undefined;
  return sha256 && typeof content === 'string' ? { content, sha256 } : undefined;
}

/** 已装插件的清单是否与某个官方包逐字节一致（规范 JSON）：只有一致时才认作官方 */
export function isOfficialBundle(id: string, manifest: PluginManifest): boolean {
  const e = entries().get(id);
  if (!e) return false;
  const r = validatePluginManifest(manifest);
  if (!r.ok) return false;
  const { risk: _r, ...m } = r.value;
  return canonicalJson(m) === canonicalJson(e.manifest);
}
