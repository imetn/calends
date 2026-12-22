// Carpool Bundles overview card for Calends (Tier 2). Runs inside the host sandbox Worker: no DOM, no network.
// Worker cards cannot read plugin records, so this card aggregates every shared plan I organize straight from the
// host projection (share:summary, share:collections, subscriptions:summary, fx:rates, overview:summary).
// A missing exchange rate or an amount the host could not compute is reported as such, never counted as 0.
const COPY = {
  zh: {
    title: '合租回收',
    pending: '待收',
    people: (n) => `${n} 人待收`,
    income: '每年约定回收',
    cost: '每年合租成本',
    net: '每年净额',
    plans: '合租订阅',
    plansNote: (m) => `${m} 位在座成员`,
    noFx: '缺汇率',
    unknown: '部分金额无法计算',
    empty: '还没有我组织的合租',
  },
  zhHant: {
    title: '合租回收',
    pending: '待收',
    people: (n) => `${n} 人待收`,
    income: '每年約定回收',
    cost: '每年合租成本',
    net: '每年淨額',
    plans: '合租訂閱',
    plansNote: (m) => `${m} 位在座成員`,
    noFx: '缺匯率',
    unknown: '部分金額無法計算',
    empty: '還沒有我組織的合租',
  },
  ja: {
    title: 'シェア回収',
    pending: '未回収',
    people: (n) => `${n} 人が未払い`,
    income: '年間の回収予定',
    cost: '年間のシェア費用',
    net: '年間の差額',
    plans: 'シェア中のサブスク',
    plansNote: (m) => `メンバー ${m} 人`,
    noFx: '為替レートなし',
    unknown: '一部の金額を計算できません',
    empty: '主催しているシェアはまだありません',
  },
  ko: {
    title: '공유 회수',
    pending: '미수금',
    people: (n) => `${n}명 미납`,
    income: '연간 회수 예정',
    cost: '연간 공유 비용',
    net: '연간 차액',
    plans: '공유 중인 구독',
    plansNote: (m) => `참여 멤버 ${m}명`,
    noFx: '환율 없음',
    unknown: '일부 금액을 계산할 수 없습니다',
    empty: '직접 운영하는 공유가 아직 없습니다',
  },
  en: {
    title: 'Carpool collections',
    pending: 'To collect',
    people: (n) => `${n} ${n === 1 ? 'person owes' : 'people owe'}`,
    income: 'Agreed income per year',
    cost: 'Shared cost per year',
    net: 'Net per year',
    plans: 'Shared plans',
    plansNote: (m) => `${m} ${m === 1 ? 'member' : 'members'} aboard`,
    noFx: 'Missing rate',
    unknown: 'Some amounts cannot be computed',
    empty: 'No shared plans organized by you yet',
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

const DAYS_PER_MONTH = 30.4375;
/** Months covered by one billing cycle; lifetime (or unknown) plans have no recurring cost */
const cycleMonths = (c) => {
  const every = c && Number(c.every) > 0 ? Number(c.every) : 1;
  switch (c && c.unit) {
    case 'month':
      return every;
    case 'year':
      return every * 12;
    case 'week':
      return (every * 7) / DAYS_PER_MONTH;
    case 'day':
      return every / DAYS_PER_MONTH;
    default:
      return null;
  }
};
const BILLING = ['active', 'trial', 'ending'];

/** Converts with the host rate table (units per rate base); null when either rate is missing */
const converter = (fx, base) => (amount, cur) => {
  if (!Number.isFinite(amount)) return null;
  if (!cur || cur === base) return amount;
  const rates = (fx && fx.rates) || {};
  const a = rates[cur];
  const b = rates[base];
  return a > 0 && b > 0 ? (amount / a) * b : null;
};

const money = (n, cur) => `${(Math.round(n * 100) / 100).toFixed(2)} ${cur}`;

calends.card('summary', (input) => {
  const copy = pickCopy(input && input.locale);
  const data = (input && input.data) || {};
  const base = (data.overview && data.overview.baseCurrency) || (data.fx && data.fx.base) || 'USD';
  const toBase = converter(data.fx, base);
  const subs = new Map((Array.isArray(data.subscriptions) ? data.subscriptions : []).map((s) => [s.id, s]));
  const owned = (Array.isArray(data.shares) ? data.shares : []).filter((s) => s && s.role === 'owner');
  if (!owned.length) return { template: 'rows', title: copy.title, rows: [{ label: copy.plans, value: 0 }], note: copy.empty };

  const ownedIds = new Set(owned.map((s) => s.subscriptionId));
  let missingFx = false;
  let unknown = false;
  let pending = 0;
  let income = 0;
  let cost = 0;
  const owing = new Set();
  let aboard = 0;
  for (const c of Array.isArray(data.shareCollections) ? data.shareCollections : []) {
    if (!c || !ownedIds.has(c.subscriptionId) || c.status === 'left') continue;
    aboard += 1;
    const who = c.personId ? `p:${c.personId}` : `n:${String(c.name || '').toLowerCase()}`;
    if (c.pendingAmount === null || c.pendingAmount === undefined) {
      unknown = true;
      owing.add(who);
    } else if (c.pendingAmount > 0) {
      const v = toBase(c.pendingAmount, c.currency);
      if (v === null) missingFx = true;
      else pending += v;
      owing.add(who);
    }
    if (c.status === 'exempt' || c.fee === 0) continue;
    if (c.fee === null || c.fee === undefined || !(c.billEvery > 0)) {
      unknown = true;
      continue;
    }
    const v = toBase((c.fee * 12) / c.billEvery, c.feeCurrency || c.currency);
    if (v === null) missingFx = true;
    else income += v;
  }
  for (const id of ownedIds) {
    const s = subs.get(id);
    if (!s || !BILLING.includes(s.status)) continue;
    const months = cycleMonths(s.cycle);
    if (!months) continue;
    const v = toBase((s.price * 12) / months, s.currency);
    if (v === null) missingFx = true;
    else cost += v;
  }
  const amount = (n) => (missingFx ? copy.noFx : money(n, base));
  const notes = [];
  if (missingFx) notes.push(copy.noFx);
  if (unknown) notes.push(copy.unknown);
  return {
    template: 'rows',
    title: copy.title,
    rows: [
      { label: copy.pending, value: amount(pending), note: copy.people(owing.size) },
      { label: copy.income, value: amount(income) },
      { label: copy.cost, value: amount(cost) },
      { label: copy.net, value: amount(income - cost) },
      { label: copy.plans, value: ownedIds.size, note: copy.plansNote(aboard) },
    ],
    ...(notes.length ? { note: notes.join(' / ') } : {}),
  };
});

// 占位界面：只说明现状，不展示任何数据
calends.surface('bundles', {
  render: ({ t }) => ui.Text({ text: t('bundles.pending') }),
});
