// 公开页插件卡片：访客浏览器绝不执行插件代码。所有者在只喂入 maskForPublic 的沙箱里算好 CardSpec 快照交给服务端，
// 服务端复核并盖上四重内容哈希：脱敏数据、公开页配置、插件清单、所有者当天日期。访客读取时实时重算，任一不符就不下发。
// 公开上下文读不到插件 kv、扩展数据与密钥：这里只碰快照表与清单。
import { todayIn } from '../../shared/billing.ts';
import { maskForPublic } from '../../shared/mask.ts';
import { validateCardSpec, validateThemePack, type CardSpec, type ThemeVariant } from '../../shared/plugin-contract.ts';
import type { AppState } from '../../shared/types.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { loadState } from '../store.ts';
import {
  bumpPluginRevStmt,
  canonicalJson,
  getActiveTheme,
  getPlugin,
  guardFailure,
  listPlugins,
  pluginLiveGuardStmt,
  pluginUnavailable,
  sha256Hex,
  type InstalledPlugin,
} from './store.ts';
import { knownRevokedIds } from './github.ts';

export interface PublicHashes {
  mask: string;
  page: string;
  day: string;
}

/** 当前账本的公开哈希（与插件无关的三项）；剔除定时刷新的 fx / fxHistory，避免汇率刷新把公开快照击穿；manifest 哈希按插件另算 */
export async function publicHashes(state: AppState): Promise<PublicHashes> {
  const { fx: _fx, fxHistory: _fxHistory, ...projected } = maskForPublic(state);
  return {
    mask: await sha256Hex(canonicalJson(projected)),
    page: await sha256Hex(canonicalJson(state.settings.publicPage ?? null)),
    day: todayIn(state.settings.timezone),
  };
}

export const manifestHash = (p: InstalledPlugin) => sha256Hex(canonicalJson(p.manifest));

const publicCards = (p: InstalledPlugin) =>
  p.status === 'enabled' && p.grantedCaps.contexts.includes('public') ? (p.manifest.contributes.cards ?? []).filter((c) => c.slot === 'public.widget') : [];

/**
 * 所有者提交一张公开卡片的快照。rev：算快照时依据的账本版本，与当前不符说明数据已变，拒收（409）让浏览器重算。
 * 卡片按公开模式重新校验（禁网址、必须带插件来源），来源名一律换成清单里的插件名，防止冒充官方指标。
 */
export async function putPublicSnapshot(
  env: Env,
  pluginId: string,
  b: { cardId?: unknown; spec?: unknown; rev?: unknown },
): Promise<{ cardId: string; spec: CardSpec }> {
  const p = await getPlugin(env, pluginId);
  if (!p) throw new HttpError(404, 'plugin not found', 'not_found');
  const cardId = typeof b?.cardId === 'string' ? b.cardId : '';
  if (!publicCards(p).some((c) => c.id === cardId)) throw new HttpError(400, 'unknown public card', 'unknown_card');
  if (typeof b.rev !== 'number' || !Number.isInteger(b.rev)) throw new HttpError(400, 'rev required', 'invalid_request');
  const state = await loadState(env, false);
  if (b.rev !== state.rev) throw new HttpError(409, 'ledger changed', 'write_conflict');
  const raw =
    b.spec && typeof b.spec === 'object' ? { ...(b.spec as Record<string, unknown>), source: { pluginId: p.id, pluginName: p.manifest.name } } : b.spec;
  const checked = validateCardSpec(raw, { publicMode: true });
  if (!checked.ok) throw Object.assign(new HttpError(400, 'invalid card', 'invalid_card'), { issues: checked.issues });
  const h = await publicHashes(state);
  try {
    await env.DB.batch([
      pluginLiveGuardStmt(env, p),
      env.DB.prepare(
        `INSERT INTO plugin_public_snapshots (plugin_id, card_id, mask_hash, page_hash, manifest_hash, owner_day, spec, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(plugin_id, card_id) DO UPDATE SET mask_hash = excluded.mask_hash, page_hash = excluded.page_hash, manifest_hash = excluded.manifest_hash,
           owner_day = excluded.owner_day, spec = excluded.spec, updated_at = excluded.updated_at`,
      ).bind(p.id, cardId, h.mask, h.page, await manifestHash(p), h.day, JSON.stringify(checked.value), new Date().toISOString()),
      bumpPluginRevStmt(env),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'live') throw pluginUnavailable();
    throw e;
  }
  return { cardId, spec: checked.value };
}

export interface PublicPluginView {
  cards: Array<{ pluginId: string; cardId: string; spec: CardSpec }>;
  theme?: { light?: ThemeVariant; dark?: ThemeVariant };
}

/** 访客读取：只回四重哈希全部吻合、且再次通过公开模式校验的快照，以及面向公开页的主题令牌 */
export async function readPublicPlugins(env: Env, getState: () => Promise<AppState> = () => loadState(env, false)): Promise<PublicPluginView> {
  const installed = (await listPlugins(env)).plugins;
  const out: PublicPluginView = { cards: [] };
  if (!installed.length) return out;
  // 已吊销的插件不再出现在公开页：卡片与公开主题一并撤下
  const revoked = await knownRevokedIds(env);
  const plugins = installed.filter((p) => !revoked.has(p.id));
  const rows = (
    await env.DB.prepare(
      'SELECT plugin_id, card_id, mask_hash, page_hash, manifest_hash, owner_day, spec FROM plugin_public_snapshots ORDER BY plugin_id, card_id',
    ).all<{
      plugin_id: string;
      card_id: string;
      mask_hash: string;
      page_hash: string;
      manifest_hash: string;
      owner_day: string;
      spec: string;
    }>()
  ).results;
  if (rows.length) {
    const h = await publicHashes(await getState());
    for (const r of rows) {
      const p = plugins.find((x) => x.id === r.plugin_id);
      if (!p || !publicCards(p).some((c) => c.id === r.card_id)) continue;
      if (r.mask_hash !== h.mask || r.page_hash !== h.page || r.owner_day !== h.day || r.manifest_hash !== (await manifestHash(p))) continue;
      let spec: unknown;
      try {
        spec = JSON.parse(r.spec);
      } catch {
        continue;
      }
      const checked = validateCardSpec(spec, { publicMode: true });
      if (checked.ok && checked.value.source?.pluginId === p.id) out.cards.push({ pluginId: p.id, cardId: r.card_id, spec: checked.value });
      if (out.cards.length >= 4) break;
    }
  }
  const active = await getActiveTheme(env);
  const tp = active && plugins.find((x) => x.id === active.pluginId && x.status === 'enabled');
  const theme = tp?.manifest.contributes.themes?.find((x) => x.id === active!.themeId);
  if (theme?.targets.includes('public')) {
    const checked = validateThemePack(theme);
    if (checked.ok) out.theme = { ...(checked.value.light ? { light: checked.value.light } : {}), ...(checked.value.dark ? { dark: checked.value.dark } : {}) };
  }
  return out;
}
