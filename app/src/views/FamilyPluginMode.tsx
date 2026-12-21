// 合租页 family.mode 插件视图：路由 family/view/<插件>/<视图>。只在插件声明了 family.mode 时才进得来；
// 插件被停用、卸载或进了安全模式时回到合租页，不白屏；只读模式（公开页快照）不跑插件，同样回到合租页。
// 沙箱帧按需加载，与插件独立页同一套安全机制；帧上方标明来源插件，点开是它的设置。
import { lazy, Suspense, useEffect } from 'react';
import { t } from '../../../shared/i18n.ts';
import type { AppState } from '../../../shared/types.ts';
import { Toolbar } from '../components/ui.tsx';
import { pluginViewKey, usePlugins, viewTitle, viewsFor } from '../plugins/runtime.ts';
import { replaceRoute } from '../router.ts';
import { FamilyTabs } from './person-fields.tsx';

const PluginSandboxFrame = lazy(() => import('../plugins/PluginPageView.tsx').then((m) => ({ default: m.PluginSandboxFrame })));

export function FamilyPluginMode({ route, state, today }: { route: string; state: AppState; today: string }) {
  const snap = usePlugins();
  const [, , pluginId = '', viewId = ''] = route.split('/');
  const hit = viewsFor(snap, 'family.mode').find((x) => x.plugin.id === pluginId && x.view.id === viewId);
  const readonly = !!state.readonly;
  useEffect(() => {
    if (readonly || (snap.loaded && !hit)) replaceRoute('family');
  }, [readonly, snap.loaded, hit]);
  if (readonly || !hit) return null;
  const { plugin, view } = hit;
  return (
    <>
      <Toolbar title={t('family.pool.title')}>
        <FamilyTabs tab={pluginViewKey(plugin.id, view.id)} />
      </Toolbar>
      <div className="page plg-page">
        <Suspense fallback={null}>
          <PluginSandboxFrame
            plugin={plugin}
            entry={view.entry}
            title={viewTitle(plugin, view)}
            frameKey={`view:${view.slot}:${view.id}`}
            contextExtra={{ slot: view.slot, viewId: view.id }}
            showSource
            state={state}
            today={today}
          />
        </Suspense>
      </div>
    </>
  );
}
