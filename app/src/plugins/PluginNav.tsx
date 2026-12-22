// 插件在宿主界面里的入口：桌面侧栏的「插件」分组与详情页的行操作（手机「更多」、⌘K 与设置直接问注册表）。
// 没有启用的插件声明这些贡献时，一律不渲染任何元素、不产生任何条目。
import { t } from '../../../shared/i18n.ts';
import { Icon } from '../components/icons.tsx';
import type { Subscription } from '../../../shared/types.ts';
import { shownPluginNav } from '../registry.ts';
import { go, href } from '../router.ts';
import { useStore } from '../store.ts';
import { cardBusy, MAX_PLUGIN_SHEETS, openLayer, pluginSheetCount, setPageParams } from './host-ui.ts';
import { actionsFor, pluginPagePath, titleOf, usePlugins, type ActionEntry } from './runtime.ts';

const DEFAULT_ICON = 'file';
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

/** 执行插件动作：打开它的整页（带上参数）或弹窗。弹窗留在当前页面之上 */
export function runPluginAction({ plugin, surface }: ActionEntry, params: Record<string, unknown> = {}): void {
  if (surface.slot === 'nav.page') {
    const path = pluginPagePath(plugin.id, surface.id);
    setPageParams(path, params);
    go(path);
  } else if (!cardBusy() && pluginSheetCount() < MAX_PLUGIN_SHEETS) {
    openLayer({ kind: 'plugin', pluginId: plugin.id, surfaceId: surface.id, params, settle: () => {} });
  }
}

/** 详情页的插件行操作。代付订阅对插件始终不可见，不给任何入口 */
export function usePluginRowActions(
  sub: Pick<Subscription, 'id' | 'proxy'>,
  onLeave: () => void,
): Array<{ key: string; label: string; icon: string; run: () => void }> {
  const snap = usePlugins();
  const readonly = useStore().state?.readonly;
  if (sub.proxy || readonly) return [];
  return actionsFor(snap, 'subscription').map((entry) => ({
    key: `${entry.plugin.id}/${entry.action.id}`,
    label: titleOf(entry.action.title),
    icon: entry.action.icon ?? entry.surface.icon ?? DEFAULT_ICON,
    run: () => {
      // 整页要先离开详情；弹窗叠在详情上，关掉即回到原处
      if (entry.surface.slot === 'nav.page') onLeave();
      runPluginAction(entry, { subscriptionId: sub.id });
    },
  }));
}
