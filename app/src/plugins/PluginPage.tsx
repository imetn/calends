// 插件整页（nav.page）：路由 plugins/<插件>/<界面>，只写插件 ID 时开它的第一页。
// 停用、卸载、安全模式或只读模式下回到概览，不白屏。
import { useEffect, useSyncExternalStore } from 'react';
import { t } from '../../../shared/i18n.ts';
import type { AppState } from '../../../shared/types.ts';
import { Toolbar } from '../components/ui.tsx';
import { href, replaceRoute } from '../router.ts';
import { clearPageParams, pageParamsOf, subscribeHostUi } from './host-ui.ts';
import { pluginPagePath, surfacesFor, titleOf, usePlugins } from './runtime.ts';
import { PluginSurface } from './surfaces.tsx';

export function PluginPage({ route, state }: { route: string; state: AppState }) {
  const snap = usePlugins();
  const [, pluginId = '', want] = route.split('/');
  const pages = surfacesFor(snap, 'nav.page').filter((x) => x.plugin.id === decodeURIComponent(pluginId));
  const hit = want ? pages.find((x) => x.surface.id === decodeURIComponent(want)) : pages[0];
  const readonly = !!state.readonly;
  const path = hit ? pluginPagePath(hit.plugin.id, hit.surface.id) : '';
  // 动作带来的参数：离开这一页就作废
  const passed = useSyncExternalStore(subscribeHostUi, () => pageParamsOf(path));
  useEffect(() => () => clearPageParams(path), [path]);
  useEffect(() => {
    if (readonly || (snap.loaded && !hit)) replaceRoute('overview');
  }, [readonly, snap.loaded, hit]);
  if (readonly || !hit) return null;
  const { plugin, surface } = hit;
  return (
    <PluginSurface
      key={`${path}:${passed?.seq ?? 0}`}
      plugin={plugin}
      surface={surface}
      params={passed?.params}
      frame="page"
      header={(title, actions) => (
        <Toolbar
          title={
            <span className="plg-page-title">
              {title ?? titleOf(surface.title)}
              {plugin.manifest.capabilities.data.length > 0 && (
                <a className="badge red" href={href(`settings/plugins?plugin=${encodeURIComponent(plugin.id)}`)}>
                  {t('plugins.page.readsData')}
                </a>
              )}
            </span>
          }
        >
          {actions}
        </Toolbar>
      )}
    />
  );
}
