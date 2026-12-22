// 合租页 family.mode 插件界面：路由 family/view/<插件>/<界面>。插件被停用、卸载、进了安全模式，
// 或处在只读模式（公开页快照不跑插件）时回到合租页，不白屏。
import { useEffect } from 'react';
import { t } from '../../../shared/i18n.ts';
import type { AppState } from '../../../shared/types.ts';
import { Toolbar } from '../components/ui.tsx';
import { pluginViewKey, surfacesFor, usePlugins } from '../plugins/runtime.ts';
import { PluginSurface } from '../plugins/surfaces.tsx';
import { replaceRoute } from '../router.ts';
import { FamilyTabs } from './person-fields.tsx';

export function FamilyPluginMode({ route, state }: { route: string; state: AppState }) {
  const snap = usePlugins();
  const [, , pluginId = '', surfaceId = ''] = route.split('/');
  const hit = surfacesFor(snap, 'family.mode').find((x) => x.plugin.id === decodeURIComponent(pluginId) && x.surface.id === decodeURIComponent(surfaceId));
  const readonly = !!state.readonly;
  useEffect(() => {
    if (readonly || (snap.loaded && !hit)) replaceRoute('family');
  }, [readonly, snap.loaded, hit]);
  if (readonly || !hit) return null;
  const { plugin, surface } = hit;
  return (
    <PluginSurface
      plugin={plugin}
      surface={surface}
      frame="page"
      header={(_title, actions) => (
        <Toolbar title={t('family.pool.title')}>
          {actions}
          <FamilyTabs tab={pluginViewKey(plugin.id, surface.id)} />
        </Toolbar>
      )}
    />
  );
}
