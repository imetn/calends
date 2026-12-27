// 登记表：核心模块的导航项与路由，以及插件页的路由。顺序即默认的侧栏顺序。
// eager 页面静态导入、随首屏打包；其余用 lazy()，用到才下载。
import { lazy } from 'react';
import { Carpool } from './views/Carpool.tsx';
import { ProxyPage } from './views/Proxy.tsx';
import { PeopleView } from './views/People.tsx';
// 订阅详情与编辑页是 App 级弹窗，不在这里用；占住原来的导入位置，打包后的样式顺序才不变
import './views/Detail.tsx';
import './views/Editor.tsx';
import { List } from './views/List.tsx';
import { Overview, OVERVIEW_SECTIONS } from './views/Overview.tsx';
import { Report } from './views/Report.tsx';
import { Settings } from './views/Settings.tsx';
import { PublicPageEditor } from './views/PublicPageEditor.tsx';
import { sectionsFor, type ModuleDef, type RouteDef } from './registry.ts';

// AI 助手页带着 Markdown 渲染器（Streamdown），按需加载，不拖慢其他页面的首屏
export const loadAssistant = () => import('./views/Assistant.tsx');
const Assistant = lazy(() => loadAssistant().then((m) => ({ default: m.Assistant })));
// 日历、钱包、连接与年度回顾不在首屏：按需加载，首屏渲染后空闲时预取，切过去不用等
export const loadCalendar = () => import('./views/Calendar.tsx');
export const loadWallet = () => import('./views/Wallet.tsx');
export const loadAi = () => import('./views/Ai.tsx');
export const loadFiles = () => import('./views/Files.tsx');
const Calendar = lazy(() => loadCalendar().then((m) => ({ default: m.Calendar })));
const Wallet = lazy(() => loadWallet().then((m) => ({ default: m.Wallet })));
const Ai = lazy(() => loadAi().then((m) => ({ default: m.Ai })));
const Files = lazy(() => loadFiles().then((m) => ({ default: m.Files })));
const PluginsSettings = lazy(() => import('./views/PluginsSettings.tsx').then((m) => ({ default: m.PluginsSettings })));
// 插件整页：只有装了声明 nav.page 的插件并打开时才加载
const PluginPage = lazy(() => import('./plugins/PluginPage.tsx').then((m) => ({ default: m.PluginPage })));
const FamilyPluginMode = lazy(() => import('./views/FamilyPluginMode.tsx').then((m) => ({ default: m.FamilyPluginMode })));

export const MODULES: ModuleDef[] = [
  {
    id: 'overview',
    nav: { icon: 'home', label: 'overview', hideable: false },
    sections: OVERVIEW_SECTIONS,
    routes: [
      {
        match: 'overview',
        eager: true,
        render: (app) => (
          <Overview state={app.state} today={app.today} onOpen={app.onOpen} onAdd={app.onAdd} sections={sectionsFor(MODULES, 'overview.section')} />
        ),
      },
    ],
  },
  {
    id: 'list',
    nav: { icon: 'list', label: 'list', hideable: false, startOption: true },
    routes: [
      { match: 'list', eager: true, render: (app) => <List key="all" state={app.state} today={app.today} onOpen={app.onOpen} onAdd={app.onAdd} /> },
      {
        match: 'cat/*',
        eager: true,
        render: (app) => <List key={app.route} state={app.state} today={app.today} onOpen={app.onOpen} onAdd={app.onAdd} category={app.route.slice(4)} />,
      },
    ],
  },
  {
    id: 'calendar',
    nav: { icon: 'cal', label: 'calendar', hideable: true, startOption: true },
    routes: [{ match: 'calendar', eager: false, render: (app) => <Calendar state={app.state} today={app.today} onOpen={app.onOpen} onIcs={app.onIcs} /> }],
  },
  {
    id: 'report',
    nav: { icon: 'chart', label: 'report', hideable: true, startOption: true },
    routes: [{ match: 'report', eager: true, render: (app) => <Report state={app.state} today={app.today} onOpen={app.onOpen} onReview={app.onReview} /> }],
  },
  {
    id: 'wallet',
    nav: { icon: 'wallet', label: 'wallet', hideable: true, startOption: true },
    routes: [
      { match: 'wallet', eager: false, render: (app) => <Wallet state={app.state} today={app.today} onOpen={app.onOpen} onOpenMethod={app.onOpenMethod} /> },
    ],
  },
  {
    id: 'family',
    nav: { icon: 'users', label: 'family', hideable: true },
    routes: [
      { match: 'family', eager: true, render: (app) => <Carpool state={app.state} today={app.today} onOpen={app.onOpen} /> },
      {
        match: 'family/people',
        eager: true,
        render: (app) =>
          app.readonly ? (
            <Carpool state={app.state} today={app.today} onOpen={app.onOpen} />
          ) : (
            <PeopleView state={app.state} today={app.today} onOpen={app.onOpen} />
          ),
      },
      { match: 'family/view/*', eager: false, render: (app) => <FamilyPluginMode route={app.route} state={app.state} /> },
    ],
  },
  {
    id: 'behalf',
    nav: { icon: 'swap', label: 'behalf', hideable: true },
    routes: [{ match: 'behalf', eager: true, render: (app) => <ProxyPage state={app.state} today={app.today} onOpen={app.onOpen} /> }],
  },
  {
    id: 'files',
    nav: { icon: 'folder', label: 'files', hideable: true },
    routes: [{ match: 'files', eager: false, render: (app) => <Files state={app.state} today={app.today} onOpen={app.onOpen} /> }],
  },
  {
    id: 'assistant',
    nav: { icon: 'chat', label: 'assistant', hideable: true, phoneNeedsWrite: true },
    routes: [
      {
        match: 'assistant',
        eager: false,
        render: (app) => (app.readonly ? null : <Assistant state={app.state} today={app.today} onOpen={app.onOpen} switcher={app.switcher} />),
      },
    ],
  },
  {
    id: 'connect',
    // AI 接入关掉时不显示
    nav: { icon: 'bot', label: 'ai', hideable: true, when: (st) => st.aiEnabled !== false },
    routes: [{ match: 'connect', eager: false, render: (app) => <Ai state={app.state} switcher={app.switcher} /> }],
  },
];

/** 设置不在可排序的模块里：固定在侧栏底部、手机「更多」内圈和命令面板末尾 */
export const SETTINGS: Pick<ModuleDef, 'id' | 'routes'> = {
  id: 'settings',
  routes: [
    { match: 'settings', eager: true, render: (app) => (app.readonly ? null : <Settings state={app.state} today={app.today} modules={MODULES} />) },
    { match: 'settings/public', eager: true, render: (app) => (app.readonly ? null : <PublicPageEditor state={app.state} />) },
    { match: 'settings/plugins', eager: false, render: (app) => (app.readonly ? null : <PluginsSettings />) },
  ],
};

export const ROUTES: RouteDef[] = [
  ...MODULES.flatMap((m) => m.routes),
  ...SETTINGS.routes,
  { match: 'plugins/*', eager: false, render: (app) => <PluginPage route={app.route} state={app.state} /> },
];
