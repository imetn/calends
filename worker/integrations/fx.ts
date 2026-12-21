// 汇率源适配器：实时汇率（open.er-api.com）与历史汇率（fawazahmed0/currency-api 两个镜像、Frankfurter 欧洲央行）静态注册。
// worker/fx.ts 按注册顺序取用；对外函数签名、请求地址、边缘缓存、来源标记与失败判定都与迁入前一致。
import { FX_SOURCES, parseCurrencyApi, parseFrankfurter } from '../../shared/fx.ts';
import { t } from '../../shared/i18n.ts';
import { edgeCache } from '../http.ts';

/** 当前汇率源：返回 USD 基准的汇率表；接口出错时抛错，调用方保持原表不变 */
export interface LiveFxAdapter {
  id: string;
  /** 写进 fx_daily.source 的来源标记 */
  source: string;
  fetchLatest(): Promise<Record<string, number>>;
}

/** 历史汇率源：covers 判断这一天能不能查；查不到或数据不全时返回 undefined，由调用方换下一个源 */
export interface HistoryFxAdapter {
  id: string;
  source: string;
  covers(date: string): boolean;
  fetchDay(date: string, keep?: Set<string>): Promise<Record<string, number> | undefined>;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, edgeCache(86400 * 30, true));
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/** 少于 4 个币种的返回视为不完整 */
const complete = (r: Record<string, number> | undefined) => (r && Object.keys(r).length > 3 ? r : undefined);

export const erApi: LiveFxAdapter = {
  id: 'er-api',
  source: 'er-api',
  async fetchLatest() {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', edgeCache(3600));
    // 非 2xx（限流、上游故障页）不去解析正文，直接按汇率接口出错处理，当前汇率表保持不变
    if (!res.ok) throw new Error(t('server.fxApiError'));
    const body = (await res.json().catch(() => ({}))) as { result?: string; rates?: Record<string, number> };
    if (body.result !== 'success' || !body.rates) throw new Error(t('server.fxApiError'));
    return body.rates;
  },
};

export const currencyApi: HistoryFxAdapter = {
  id: 'currency-api',
  source: 'currency-api',
  covers: (date) => date >= FX_SOURCES.currencyApiSince,
  async fetchDay(date, keep) {
    for (const url of FX_SOURCES.currencyApi(date)) {
      try {
        const r = complete(parseCurrencyApi(await getJson(url), keep));
        if (r) return r;
      } catch {
        /* 换下一个镜像 */
      }
    }
    return undefined;
  },
};

export const frankfurter: HistoryFxAdapter = {
  id: 'frankfurter',
  // 旧数据里欧洲央行源一直记作 ecb，staleRow 据此判断不必重抓
  source: 'ecb',
  covers: () => true,
  async fetchDay(date, keep) {
    try {
      return complete(parseFrankfurter(await getJson(FX_SOURCES.frankfurter(date)), keep));
    } catch {
      return undefined;
    }
  },
};

/** 实时汇率源，按顺序取第一个 */
export const LIVE_FX_ADAPTERS: readonly LiveFxAdapter[] = [erApi];
/** 历史汇率源，按顺序尝试：全币种源优先，欧洲央行兜底 */
export const HISTORY_FX_ADAPTERS: readonly HistoryFxAdapter[] = [currencyApi, frankfurter];
