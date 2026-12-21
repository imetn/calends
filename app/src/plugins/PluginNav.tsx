// 插件在宿主导航里的入口：桌面侧栏的「插件」分组、手机「更多」里的页面、详情页的行操作、⌘K 里的命令。
// 没有启用的插件声明这些贡献时，一律不渲染任何元素、不产生任何条目。
import { t } from '../../../shared/i18n.ts';
import { Icon } from '../components/icons.tsx';
import type { MobileItem } from '../components/MobileNav.tsx';
import { href } from '../router.ts';
import { commandsFor, pagesFor, pluginPagePath, rowActionsFor, usePlugins } from './runtime.ts';

const DEFAULT_ICON = 'file';
const iconOf = (pages: ReturnType<typeof pagesFor>, pluginId: string, pageId: string) =>
  pages.find((x) => x.plugin.id === pluginId && x.page.id === pageId)?.page.icon ?? DEFAULT_ICON;

/** 当前路由是否落在某个插件页上 */
const onPage = (route: string, pluginId: string, pageId: string, first: boolean) =>
  route === pluginPagePath(pluginId, pageId) || (first && route === `plugins/${encodeURIComponent(pluginId)}`);

/** 桌面侧栏：核心导航下方的「插件」分组；遵循设置里的 hiddenNav 显隐开关，没有可见插件页时返回 null（零 DOM） */
export function PluginNav({ route, hiddenNav }: { route: string; hiddenNav?: string[] }) {
  const pages = pagesFor(usePlugins());
  if (!pages.length) return null;
  const hidden = new Set(hiddenNav ?? []);
  const shown = pages.filter(({ plugin, page }) => !hidden.has(pluginPagePath(plugin.id, page.id)));
  if (!shown.length) return null;
  return (
    <>
      <div className="side-label">{t('plugins.nav.section')}</div>
      {shown.map(({ plugin, page }) => {
        const first = pages.find((x) => x.plugin.id === plugin.id)?.page.id === page.id;
        const active = onPage(route, plugin.id, page.id, first);
        return (
          <a key={`${plugin.id}/${page.id}`} className={`side-item ${active ? 'active' : ''}`} href={href(pluginPagePath(plugin.id, page.id))}>
            <Icon name={page.icon ?? DEFAULT_ICON} active={active} />
            <span>{page.title}</span>
          </a>
        );
      })}
    </>
  );
}

/** 手机「更多」圆弧里的插件页；只进「更多」，同样遵循 hiddenNav，绝不占底栏胶囊的位置 */
export function usePluginMobileItems(hiddenNav?: string[]): MobileItem[] {
  const hidden = new Set(hiddenNav ?? []);
  return pagesFor(usePlugins())
    .filter(({ plugin, page }) => !hidden.has(pluginPagePath(plugin.id, page.id)))
    .map(({ plugin, page }) => {
      const path = pluginPagePath(plugin.id, page.id);
      return { key: path, path, label: page.title, icon: page.icon ?? DEFAULT_ICON };
    });
}

/** 详情页的插件行操作：打开插件页并带上订阅 ID */
export function usePluginRowActions(subId: string): Array<{ key: string; label: string; icon: string; path: string }> {
  const snap = usePlugins();
  const pages = pagesFor(snap);
  return rowActionsFor(snap).map(({ plugin, action }) => ({
    key: `${plugin.id}/${action.id}`,
    label: action.title,
    icon: iconOf(pages, plugin.id, action.page),
    path: pluginPagePath(plugin.id, action.page, subId),
  }));
}

/** ⌘K 里的插件命令 */
export function usePluginCommands(): Array<{ key: string; label: string; source: string; icon: string; path: string }> {
  const snap = usePlugins();
  const pages = pagesFor(snap);
  return commandsFor(snap).map(({ plugin, command }) => ({
    key: `cmd:${plugin.id}/${command.id}`,
    label: command.title,
    source: plugin.manifest.name,
    icon: iconOf(pages, plugin.id, command.page),
    path: pluginPagePath(plugin.id, command.page),
  }));
}
