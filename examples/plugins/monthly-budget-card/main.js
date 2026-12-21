// Monthly budget card for Calends (Tier 2). Runs inside the host sandbox Worker: no DOM, no network.
// The host passes { slot, cardId, today, locale, config, data } and renders the returned CardSpec natively.
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

const COPY = {
  zh: {
    title: '月度预算',
    budget: '预算',
    noFx: '汇率暂未就绪',
    usage: (p, b, c) => `已用 ${p}%，预算 ${b} ${c}`,
    tracked: '公开订阅数',
  },
  zhHant: {
    title: '月度預算',
    budget: '預算',
    noFx: '匯率尚未就緒',
    usage: (p, b, c) => `已用 ${p}%，預算 ${b} ${c}`,
    tracked: '公開訂閱數',
  },
  ja: {
    title: '月間予算',
    budget: '予算',
    noFx: '為替レートが未取得です',
    usage: (p, b, c) => `予算 ${b} ${c} の ${p}% を使用`,
    tracked: '公開サブスク数',
  },
  ko: {
    title: '월간 예산',
    budget: '예산',
    noFx: '환율 정보가 아직 준비되지 않았습니다',
    usage: (p, b, c) => `예산 ${b} ${c}의 ${p}% 사용`,
    tracked: '공개 구독 수',
  },
  en: {
    title: 'Monthly budget',
    budget: 'Budget',
    noFx: 'Exchange rates are not ready yet',
    usage: (p, b, c) => `${p}% of ${b} ${c}`,
    tracked: 'Tracked subscriptions',
  },
};

const pickCopy = (loc) => {
  const s = String(loc || 'en').toLowerCase();
  if (s.startsWith('zh-tw') || s.startsWith('zh-hk') || s.startsWith('zh-hant')) return COPY.zhHant;
  if (s.startsWith('zh')) return COPY.zh;
  if (s.startsWith('ja')) return COPY.ja;
  if (s.startsWith('ko')) return COPY.ko;
  return COPY.en;
};

calends.card('budget', (input) => {
  const copy = pickCopy(input && input.locale);
  const overview = input.data && input.data.overview;
  const budget = Number(input.config && input.config.budget) > 0 ? Number(input.config.budget) : 100;
  if (!overview || overview.monthly === null) {
    return { template: 'rows', title: copy.title, rows: [{ label: copy.budget, value: budget }], note: copy.noFx };
  }
  const used = overview.monthly;
  return {
    template: 'number',
    title: copy.title,
    unit: overview.baseCurrency,
    value: Math.round(used * 100) / 100,
    delta: Math.round((used - budget) * 100) / 100,
    note: copy.usage(pct(used, budget), budget, overview.baseCurrency),
  };
});

// Public page widget: computed by the owner's browser from the masked public projection only.
calends.card('tracked', (input) => {
  const copy = pickCopy(input && input.locale);
  const pub = input.data && input.data.public;
  const subs = pub && Array.isArray(pub.subscriptions) ? pub.subscriptions : [];
  return { template: 'number', title: copy.tracked, value: subs.length };
});
