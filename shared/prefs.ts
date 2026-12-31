// 界面配置（视图、排序、主题、展开状态等）：存在服务端，多台设备共用一份。
// 按项合并：两台设备同时改不同的项互不覆盖；同一项以后写的为准
import { isValidSiteUrl } from './base.ts';
import { isLocale } from './i18n.ts';

export type Prefs = Record<string, string>;

/** 需要同步的配置项；值都是字符串（列表类的用 JSON） */
export const PREF_KEYS = [
  'list-view',
  'list-sort',
  'list-dir',
  'list-ccy',
  'gantt-zoom',
  'gantt-color',
  'gantt-label-w',
  'gantt-label-w-m',
  'theme',
  'sidebar-collapsed',
  'car-open',
  'share-style',
  'sub-share-style',
  'list-status',
  'list-report',
  'car-filter',
  'car-sort',
  'car-dir',
  'proxy-filter',
  'cal-mode',
  'cal-report-mode',
  'car-view',
  'proxy-view',
  'proxy-sort',
  'proxy-dir',
  'report-daily',
  'report-flow',
  'overview-period',
  'report-pick',
  'list-cat',
  'list-pay',
  'files-view',
  'files-group',
  'files-sort',
  'files-dir',
  'apps-dock',
] as const;
export type PrefKey = (typeof PREF_KEYS)[number];

const KEY_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const MAX_KEYS = 100;
const MAX_LEN = 4000;

/** 把一次修改合并进现有配置：值为 null 表示删除；键名、长度、数量不合规的项丢弃 */
export function mergePrefs(cur: Prefs, patch: unknown): Prefs {
  const next: Prefs = { ...cur };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (!KEY_RE.test(k)) continue;
    if (v === null) delete next[k];
    else if (typeof v === 'string' && v.length <= MAX_LEN && (k in next || Object.keys(next).length < MAX_KEYS)) next[k] = v;
  }
  return next;
}

export interface ImplicitSettingsInput {
  readonly?: boolean;
  settings: {
    language?: string;
    languageSeen?: string;
    siteUrl?: string;
  };
}

/** 自动补记依赖的运行期状态标记：历史脏值（如非字符串 siteUrl、非语言码 languageSeen）视为未设置 */
export function implicitSettingsFlags(settings: ImplicitSettingsInput['settings'] | undefined) {
  return {
    hasLanguageSeen: isLocale(settings?.languageSeen),
    siteIsHttps: isValidSiteUrl(settings?.siteUrl) && /^https:\/\//i.test(settings.siteUrl),
  };
}

/** 登录后首屏就绪时应自动补记的跟随语言与站点地址；离线、只读、未就绪或无需变更时返回 undefined */
export function implicitSettingsPatch(
  state: ImplicitSettingsInput | undefined,
  phase: string,
  wantLocale: string,
  origin: string,
  basePath = '/',
): { languageSeen?: string; siteUrl?: string } | undefined {
  if (phase !== 'ready' || !state || state.readonly) return undefined;
  const patch: { languageSeen?: string; siteUrl?: string } = {};
  // 只在尚未记录合法 languageSeen 时补记一次，避免不同语言设备互相覆盖，同时可修复历史脏值
  if (!isLocale(state.settings.language) && !isLocale(state.settings.languageSeen) && isLocale(wantLocale)) {
    patch.languageSeen = wantLocale;
  }
  const cleanBase = basePath.replace(/\/$/, '');
  const currentSiteUrl = origin ? `${origin}${cleanBase}` : '';
  const curSiteUrl = isValidSiteUrl(state.settings.siteUrl) ? state.settings.siteUrl : '';
  // 已有 https:// 站点地址时不被局域网 HTTP 或第二域名覆盖；允许从空值/脏值补记或从 http:// 升级到 https://
  if (
    isValidSiteUrl(currentSiteUrl) &&
    !/^http:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|$)/i.test(origin) &&
    (!curSiteUrl || (/^http:\/\//i.test(curSiteUrl) && /^https:\/\//i.test(currentSiteUrl)))
  ) {
    patch.siteUrl = currentSiteUrl;
  }
  return patch.languageSeen !== undefined || patch.siteUrl !== undefined ? patch : undefined;
}

/** 会话级自动补记去重器：乐观更新或失败回滚都不会清空已尝试标记，仅退出登录（phase=login）时重置 */
export function createImplicitSettingsTracker() {
  const attempted = new Set<string>();
  return {
    next(
      state: ImplicitSettingsInput | undefined,
      phase: string,
      wantLocale: string,
      origin: string,
      basePath = '/',
    ): { languageSeen?: string; siteUrl?: string } | undefined {
      if (phase === 'login') {
        attempted.clear();
        return undefined;
      }
      const candidate = implicitSettingsPatch(state, phase, wantLocale, origin, basePath);
      if (!candidate) return undefined;
      const out: { languageSeen?: string; siteUrl?: string } = {};
      if (candidate.languageSeen !== undefined) {
        const key = `lang:${candidate.languageSeen}`;
        if (!attempted.has(key)) {
          attempted.add(key);
          out.languageSeen = candidate.languageSeen;
        }
      }
      if (candidate.siteUrl !== undefined) {
        const key = `site:${candidate.siteUrl}`;
        if (!attempted.has(key)) {
          attempted.add(key);
          out.siteUrl = candidate.siteUrl;
        }
      }
      return out.languageSeen !== undefined || out.siteUrl !== undefined ? out : undefined;
    },
  };
}
