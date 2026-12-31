// 汇率源适配器：实时汇率（open.er-api.com 与 fawazahmed0/currency-api 两个镜像）与历史汇率（fawazahmed0/currency-api 两个镜像、Frankfurter 欧洲央行）静态注册。
// worker/fx.ts 按注册顺序取用；实时汇率按序降级，历史汇率边缘缓存、来源标记与失败判定与迁入前一致。
import { FX_SOURCES, parseCurrencyApi, parseFrankfurter } from '../../shared/fx.ts';
import { t } from '../../shared/i18n.ts';
import { edgeCache } from '../http.ts';

/** 当前汇率源：返回 USD 基准的汇率表；接口出错时抛错，调用方尝试下一个源或保持原表不变 */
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

export const FX_FETCH_TIMEOUT_MS = 8_000;

const withTimeout = (init: RequestInit, ms = FX_FETCH_TIMEOUT_MS): RequestInit =>
  typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? { ...init, signal: AbortSignal.timeout(ms) } : init;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, withTimeout(edgeCache(86400 * 30, true)));
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/** 历史汇率按需裁剪，少于 4 个币种的返回视为不完整 */
const complete = (r: Record<string, number> | undefined) => (r && Object.keys(r).length > 3 ? r : undefined);

/** 实时汇率只收 ISO 法定货币与项目兼容代码（静态表兜底），避免任何源的代币列表污染货币选择器 */
const STATIC_FIAT_CODES =
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNH CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP FOK GBP GEL GGP GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS IMP INR IQD IRR ISK JEP JMD JOD JPY KES KGS KHR KID KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TVD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL'.split(
    ' ',
  );
export const FIAT_KEEP: Set<string> = (() => {
  const out = new Set<string>(STATIC_FIAT_CODES);
  try {
    if (typeof Intl.supportedValuesOf === 'function') {
      for (const code of Intl.supportedValuesOf('currency')) out.add(code.toUpperCase());
    }
  } catch {
    /* 使用静态法定货币清单兜底 */
  }
  return out;
})();

// 实时刷新会整表替换，与客户端和官方云一样，在过滤无效值和代币后检查覆盖范围。
const FX_MIN_CURRENCIES = 100;
const CORE_LIVE_CURRENCIES = ['USD', 'EUR', 'CNY', 'JPY', 'GBP'] as const;

function validLiveRates(raw: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const code = k.toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !FIAT_KEEP.has(code)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[code] = v;
  }
  if (typeof out.USD !== 'number' || Math.abs(out.USD - 1) >= 1e-6) return undefined;
  out.USD = 1;
  if (Object.keys(out).length < FX_MIN_CURRENCIES) return undefined;
  for (const code of CORE_LIVE_CURRENCIES) {
    if (!(out[code] > 0)) return undefined;
  }
  return out;
}

export const erApi: LiveFxAdapter = {
  id: 'er-api',
  source: 'er-api',
  async fetchLatest() {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', withTimeout(edgeCache(3600)));
    // 非 2xx（限流、上游故障页）不去解析正文，直接按汇率接口出错处理，交由下一个源降级或保持原表不变
    if (!res.ok) throw new Error(t('server.fxApiError'));
    const body = (await res.json().catch(() => ({}))) as { result?: string; base_code?: string; rates?: Record<string, number> };
    const rates = body.result === 'success' && body.base_code === 'USD' ? validLiveRates(body.rates) : undefined;
    if (!rates) throw new Error(t('server.fxApiError'));
    return rates;
  },
};

function currencyApiLatest(id: string, url: string): LiveFxAdapter {
  return {
    id,
    source: 'currency-api',
    async fetchLatest() {
      const res = await fetch(url, withTimeout(edgeCache(3600)));
      if (!res.ok) throw new Error(t('server.fxApiError'));
      const body = (await res.json().catch(() => undefined)) as { usd?: Record<string, number> } | undefined;
      const usdVal = body?.usd && typeof body.usd === 'object' ? body.usd.usd : undefined;
      if (typeof usdVal !== 'number' || !Number.isFinite(usdVal) || Math.abs(usdVal - 1) >= 1e-6) {
        throw new Error(t('server.fxApiError'));
      }
      const rates = validLiveRates(parseCurrencyApi(body, FIAT_KEEP));
      if (!rates) throw new Error(t('server.fxApiError'));
      return rates;
    },
  };
}

const [LATEST_CURRENCY_API_CDN, LATEST_CURRENCY_API_PAGES] = FX_SOURCES.currencyApi('latest');
export const currencyApiLatestCdn = currencyApiLatest('currency-api-jsdelivr', LATEST_CURRENCY_API_CDN);
export const currencyApiLatestPages = currencyApiLatest('currency-api-pages', LATEST_CURRENCY_API_PAGES);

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

/** 实时汇率源，按顺序尝试：open.er-api.com 优先，fawazahmed0/currency-api 双镜像兜底 */
export const LIVE_FX_ADAPTERS: readonly LiveFxAdapter[] = [erApi, currencyApiLatestCdn, currencyApiLatestPages];
/** 历史汇率源，按顺序尝试：全币种源优先，欧洲央行兜底 */
export const HISTORY_FX_ADAPTERS: readonly HistoryFxAdapter[] = [currencyApi, frankfurter];
