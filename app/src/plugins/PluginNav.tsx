// 插件在宿主界面里的入口：桌面侧栏的「插件」分组与详情页的行操作（手机「更多」、⌘K 与设置直接问注册表）。
// 没有启用的插件声明这些贡献时，一律不渲染任何元素、不产生任何条目。
import { t } from '../../../shared/i18n.ts';
import { Icon } from '../components/icons.tsx';
import { shownPluginNav } from '../registry.ts';
import { href } from '../router.ts';
import { pagesFor, pluginPagePath, rowActionsFor, usePlugins } from './runtime.ts';

const DEFAULT_ICON = 'file';
const iconOf = (pages: ReturnType<typeof pagesFor>, pluginId: string, pageId: string) =>
  pages.find((x) => x.plugin.id === pluginId && x.page.id === pageId)?.page.icon ?? DEFAULT_ICON;

/** 桌面侧栏：核心导航下方的「插件」分组；没有可见插件页时返回 null（零 DOM） */
export function PluginNav({ route, hiddenNav }: { route: string; hiddenNav?: string[] }) {
  const shown = shownPluginNav(usePlugins(), hiddenNav);
  if (!shown.length) return null;
  return (
    <>
      <div className="side-label">{t('plugins.nav.section')}</div>
      {shown.map((e) => {
        const active = e.active(route);
        return (
          <a key={e.path} className={`side-item ${active ? 'active' : ''}`} href={href(e.path)}>
            <Icon name={e.icon} active={active} />
            <span>{e.label}</span>
          </a>
        );
      })}
    </>
  );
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
