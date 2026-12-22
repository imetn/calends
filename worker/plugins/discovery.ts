// 已装插件的发现：get_settings 告诉 AI 装了什么、开关开没开。单独成文件，核心工具引用它不会牵出整套插件引擎。
import type { ToolCtx } from '../ai/tool-kit.ts';
import { knownRevokedIds } from './github.ts';
import { listPlugins, type InstalledPlugin } from './store.ts';

/** 插件操作可用时才给 AI 的一句话：只说名字时核心工具查不到插件记录，模型会反复换词搜订阅，或张冠李戴 */
export const PLUGIN_NAMES_HINT =
  'Installed plugins keep their own records under their own names (for example a bundle covering several subscriptions). When the user names something that list_subscriptions, get_carpool or list_people does not find, call list_plugin_tools next and pass that name as given to the fitting plugin tool. Do this before searching for variants, reporting it missing or using a similar subscription instead.';
export const pluginHint = (tools: readonly { name: string }[] = []): string[] => (tools.some((x) => x.name === 'list_plugin_tools') ? [PLUGIN_NAMES_HINT] : []);

/** 组装工具时顺手记下的已装插件，同一请求里不再查一次；null 表示没读到 */
export interface PluginSnapshot {
  plugins?: InstalledPlugin[] | null;
}

/** get_settings 里的已装插件：只给标识符与开关，不带插件写的文字；没装时不多这一项，读不到时给 null */
export async function installedForAi(ctx: ToolCtx): Promise<Record<string, unknown>> {
  const all =
    ctx.installed?.plugins !== undefined
      ? ctx.installed.plugins
      : await listPlugins(ctx.env)
          .then((x) => x.plugins)
          .catch(() => null);
  if (!all) return { plugins: null };
  if (!all.length) return {};
  const revoked = await knownRevokedIds(ctx.env).catch(() => undefined);
  if (!revoked) return { plugins: null };
  const plugins = all.map((p) => {
    const gone = revoked.has(p.id);
    const { collections, tools } = p.manifest.contributes;
    return {
      id: p.id,
      version: p.version,
      enabled: p.status === 'enabled' && !gone,
      ...(gone ? { revoked: true } : {}),
      ...(collections?.some((c) => c.mcpReadable) ? { ai_read: !gone && p.userConfig.mcpReadEnabled === true } : {}),
      ...(tools?.length ? { ai_tools: !gone && p.userConfig.mcpToolsEnabled === true } : {}),
    };
  });
  return {
    plugins,
    plugins_note:
      ctx.access?.scope === 'read'
        ? 'this connection is read-only, so plugin actions are not available here.'
        : 'enabled and ai_tools=true: use list_plugin_tools, describe_plugin_tool, then run_plugin_tool. ai_tools=false: the user can allow it for that plugin in Settings > Plugins; you cannot install plugins or switch this on.',
  };
}
