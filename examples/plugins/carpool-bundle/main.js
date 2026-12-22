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

// ---------- Native UI ----------
const PAGE_LIMIT = 100;
const queryAll = async (collection) => {
  const out = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const page = await calends.records.query(collection, { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
    out.push(...page.records);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return out;
};
/** Charges ahead only: the next date is all a bundle needs, and a plan may renew every other year */
const load = async ({ today }) => {
  const [data, bundles, members] = await Promise.all([
    calends.getData({ from: today, to: addMonths(today, 30) }),
    queryAll('bundles'),
    queryAll('memberships'),
  ]);
  return { data, bundles, members };
};

/** Everything a render needs, derived from the loaded projection and records */
const model = ({ data, bundles, members }) => {
  const base = (data.overview && data.overview.baseCurrency) || (data.fx && data.fx.base) || 'USD';
  const subs = new Map((data.subscriptions || []).map((s) => [s.id, s]));
  const shares = new Map((data.shares || []).map((s) => [s.subscriptionId, s]));
  const owned = new Set((data.shares || []).filter((s) => s.role === 'owner').map((s) => s.subscriptionId));
  const cols = (data.shareCollections || []).filter((c) => owned.has(c.subscriptionId));
  return {
    base,
    subs,
    shares,
    cols,
    fx: data.fx,
    people: data.people || [],
    bundles,
    members,
    /** The date set by hand, else the first projected charge */
    nextOf: (s) =>
      s.nextDue ||
      (data.charges || [])
        .filter((c) => c.projected && c.subscriptionId === s.id)
        .map((c) => c.date)
        .sort()[0],
    bundle: (id) => bundles.find((r) => r.id === id),
    membersOf: (bundleId, status = 'active') => members.filter((r) => r.data.bundleId === bundleId && r.data.status === status),
  };
};

const lower = (v) =>
  String(v || '')
    .trim()
    .toLowerCase();
/** Member row of an active membership in one plan: pinned id, roster person, then exact name */
const colFor = (m, md, subId) => {
  const rows = m.cols.filter((c) => c.subscriptionId === subId);
  const link = (md.links || []).find((l) => l.subscriptionId === subId);
  const pinned = link && rows.find((c) => c.memberId === link.memberId);
  if (pinned) return pinned;
  if (md.personId) {
    const mine = rows.find((c) => c.personId === md.personId && c.status !== 'left') || rows.find((c) => c.personId === md.personId);
    if (mine) return mine;
  }
  return rows.find((c) => !(md.personId && c.personId) && lower(c.name) === lower(md.name) && c.status !== 'left');
};
/** A pending membership may only claim the same person on a plan it covers, never anyone else */
const exactCol = (m, md, subId) =>
  m.cols.find((c) => c.subscriptionId === subId && c.status !== 'left' && (md.personId ? c.personId === md.personId : lower(c.name) === lower(md.name)));

const colsOf = (m, md) => md.coveredSubIds.map((id) => colFor(m, md, id)).filter((c) => c && c.status !== 'left');

// ---------- money ----------
// Same precision as the ledger: it books whole units for these and two decimals for everything else
const ZERO_DECIMALS = ['JPY', 'KRW', 'VND', 'IDR', 'CLP', 'HUF', 'TWD', 'PYG', 'MGA', 'BIF'];
const decimals = (cur) => (ZERO_DECIMALS.includes(cur) ? 0 : 2);
const toUnits = (n, cur) => Math.round(n * 10 ** decimals(cur));
/** No more decimals than the currency has: what is checked is exactly what is stored */
const exact = (n, cur) => n >= 0 && toUnits(n, cur) / 10 ** decimals(cur) === n;
/** Splits a total by weight in the currency's smallest unit; the remainder goes to the largest fractions so parts always add up */
const split = (total, ids, weights, cur) => {
  const factor = 10 ** decimals(cur);
  const units = Math.round(total * factor);
  let w = ids.map((id) => weights(id));
  if (w.some((x) => !(x >= 0)) || !w.some((x) => x > 0)) w = ids.map(() => 1);
  const sum = w.reduce((a, b) => a + b, 0);
  const exact = w.map((x) => (units * x) / sum);
  const out = exact.map(Math.floor);
  const order = ids.map((_, i) => i).sort((a, b) => exact[b] - out[b] - (exact[a] - out[a]) || w[b] - w[a] || a - b);
  let rest = units - out.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0 && order.length; i++, rest--) out[order[i % order.length]] += 1;
  return Object.fromEntries(ids.map((id, i) => [id, out[i] / factor]));
};
const monthlyCost = (s) => {
  const months = s && cycleMonths(s.cycle);
  return months ? s.price / months : null;
};
/** Auto split of the bundle price over its plans by monthly cost; even when a rate is missing */
const autoSplit = (m, fee, ids, currency) => {
  const convert = converter(m.fx, currency);
  const costs = ids.map((id) => {
    const s = m.subs.get(id);
    const v = monthlyCost(s);
    return v === null ? 0 : convert(v, s.currency);
  });
  const even = costs.some((v) => v === null);
  return { parts: split(fee, ids, (id) => (even ? 1 : costs[ids.indexOf(id)]), currency), even };
};
const bundleSplit = (m, b) => {
  if (b.splitMode === 'manual') {
    const set = new Map((b.manualSplits || []).map((x) => [x.subscriptionId, x.amount]));
    return { parts: Object.fromEntries(b.subscriptionIds.map((id) => [id, set.get(id) || 0])), even: false };
  }
  return autoSplit(m, b.defaultFee, b.subscriptionIds, b.currency);
};
/** One member's price over the plans they cover: by the bundle split in its currency, by converted cost otherwise */
const memberSplit = (m, b, amount, ids, currency) => {
  if (currency !== b.currency) return autoSplit(m, amount, ids, currency).parts;
  const whole = bundleSplit(m, b).parts;
  return split(amount, ids, (id) => whole[id] || 0, currency);
};
const pairs = (parts) => Object.entries(parts).map(([subscriptionId, amount]) => ({ subscriptionId, amount }));

/** A multi-currency total the host converts; no parts is a real zero */
const sumMoney = (m, parts, extra) =>
  parts.length ? ui.Money(Object.assign({ parts }, extra)) : ui.Money(Object.assign({ value: 0, currency: m.base }, extra));

const value = (node) => ({ template: '{v}', vars: { v: node } });
const costMoney = (m, s) =>
  sumMoney(
    m,
    s.cost.map((p) => ({ value: -p.value, currency: p.currency })),
    { sign: true },
  );
/** Colour of a signed total; none when part of it cannot be converted */
const signTone = (m, parts) => {
  const convert = converter(m.fx, m.base);
  let sum = 0;
  for (const p of parts) {
    const v = p.value === null ? null : convert(p.value, p.currency);
    if (v === null) return 'default';
    sum += v;
  }
  return sum >= 0.005 ? 'gain' : sum <= -0.005 ? 'loss' : 'default';
};

const yearlyCost = (m, ids) =>
  ids.flatMap((id) => {
    const s = m.subs.get(id);
    if (!s || !BILLING.includes(s.status)) return [];
    const v = monthlyCost(s);
    return v === null ? [] : [{ value: v * 12, currency: s.currency }];
  });

/** Figures of one bundle, or of several together: a plan or a member row they share counts once */
const bundleStats = (m, recs) => {
  const active = recs.flatMap((r) => m.membersOf(r.id));
  const seen = new Set();
  const income = [];
  const pending = [];
  const owing = [];
  for (const r of active) {
    const cols = colsOf(m, r.data);
    let owes = false;
    for (const c of cols) {
      const again = seen.has(`${c.subscriptionId}:${c.memberId}`);
      seen.add(`${c.subscriptionId}:${c.memberId}`);
      if (c.pendingAmount === null || c.pendingAmount > 0) owes = true;
      if (again) continue;
      if (c.status !== 'exempt' && c.fee !== 0) {
        const value = c.fee === null || !(c.billEvery > 0) ? null : (c.fee * 12) / c.billEvery;
        income.push({ value, currency: c.feeCurrency || c.currency });
      }
      if (c.pendingAmount === null || c.pendingAmount > 0) {
        pending.push({ value: c.pendingAmount, currency: c.currency });
      }
    }
    if (owes) owing.push(r);
  }
  const cost = yearlyCost(m, [...new Set(recs.flatMap((r) => r.data.subscriptionIds))]);
  const net = [...income, ...cost.map((p) => ({ value: -p.value, currency: p.currency }))];
  return { active, cost, income, net, pending, owing };
};

// ---------- small pieces ----------
const perCycle = (t, months) => t(`cycle.${months}`);
/** A plan's own cycle, which may be any length; a one-off price has none */
const planPrice = (t, s) => {
  const price = ui.Money({ value: s.price, currency: s.currency });
  const c = s.cycle || {};
  if (!cycleMonths(c)) return { template: '{v}', vars: { v: price } };
  const every = c.every > 0 ? c.every : 1;
  return { template: t('per', { c: every === 1 ? t(`unit.${c.unit}`) : t(`units.${c.unit}`, { n: every }) }), vars: { v: price } };
};
const fee = (t, value, currency, months) => ({
  template: t('per', { c: perCycle(t, months) }),
  vars: { v: ui.Money({ value, currency }) },
});
const subName = (id) => ({ template: '{n}', vars: { n: ui.SubName({ id }) } });
const person = (md) => (md.personId ? { id: md.personId, name: md.name } : { name: md.name });
const day = (value) => ui.Date({ value });
const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const bare = (data) => JSON.parse(JSON.stringify(data));
const overdueDays = (today, from) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
const addMonths = (d, n) => {
  const [y, mo, dd] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, mo - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo - 1 + n, Math.min(dd, last))).toISOString().slice(0, 10);
};
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Status of one member row, as a text node */
const colStatus = (t, c, today) => {
  if (!c) return ui.Text({ text: t('status.notJoined'), tone: 'warn' });
  if (c.status === 'left') return ui.Text({ text: t('status.left'), tone: 'muted' });
  if (c.status === 'exempt') return ui.Text({ text: t('status.exempt'), tone: 'muted' });
  if (c.pendingAmount === null) return ui.Text({ text: t('status.unknown'), tone: 'warn' });
  if (c.pendingAmount > 0) {
    const late = c.dueFor && c.dueFor < today ? overdueDays(today, c.dueFor) : 0;
    return ui.Text({
      text: { template: late ? t('status.overdue', { n: late }) : t('status.owed'), vars: { v: ui.Money({ value: c.pendingAmount, currency: c.currency }) } },
      tone: late ? 'loss' : 'warn',
    });
  }
  return c.paidThrough
    ? ui.Text({ text: { template: t('status.paidThrough'), vars: { d: day(c.paidThrough) } }, tone: 'muted' })
    : ui.Text({ text: t('status.settled'), tone: 'gain' });
};

const attach = async (api, targets) => {
  try {
    const out = await api.attachReceiptFiles(targets);
    api.setState({ attached: out.attached > 0, attachFailed: false });
  } catch {
    // The receipts are already booked: only the file is missing, and it can be added again
    api.setState({ attachFailed: true });
  }
};
const attachNotice = (state, t) =>
  state.attachFailed
    ? ui.Notice({ text: t('collect.attachFailed'), tone: 'warn' })
    : state.attached
      ? ui.Notice({ text: t('collect.attached'), tone: 'gain' })
      : null;

// ---------- timelines ----------
const ownerRow = (t, id, extra) => Object.assign({ key: `sub-${id}`, kind: 'item', track: { subscriptionId: id } }, extra);

/** Paid up to the earliest paid-through date, then due periods up to today and one upcoming */
const memberTrack = (t, m, md, today) => {
  const cols = colsOf(m, md);
  if (!cols.length) return { segments: [] };
  if (cols.every((c) => c.status === 'exempt' || c.fee === 0)) return { state: 'exempt' };
  const paying = cols.filter((c) => c.status !== 'exempt' && c.fee !== 0);
  const joined = paying
    .map((c) => c.joined)
    .filter(Boolean)
    .sort()[0];
  if (!joined) return { segments: [] };
  const segments = [];
  const through = paying.every((c) => c.paidThrough) ? paying.map((c) => c.paidThrough).sort()[0] : null;
  let start = joined;
  if (through && through >= joined) {
    segments.push({ from: joined, until: through, kind: 'paid', tip: t('tip.paid') });
    start = addDays(through, 1);
  }
  const every = md.billEvery;
  const anchor = start;
  let k = 0;
  for (; start <= today && k < 60; k++) {
    const next = addMonths(anchor, every * (k + 1));
    segments.push({ from: start, until: addDays(next, -1), kind: 'due', tip: t('tip.due') });
    start = next;
  }
  segments.push({ from: start, until: addDays(addMonths(anchor, every * (k + 1)), -1), kind: 'future', tip: t('tip.future') });
  return { segments };
};

// ---------- list ----------
const bundleCard = (m, rec, t, today) => {
  const b = rec.data;
  const s = bundleStats(m, [rec]);
  const stopped = b.subscriptionIds.every((id) => !m.subs.get(id) || !BILLING.includes(m.subs.get(id).status));
  const free = b.seats - 1 - s.active.length;
  const badge = stopped
    ? { text: t('seats.stopped'), tone: 'muted' }
    : free > 0
      ? { text: t('seats.free', { n: free }) }
      : { text: t('seats.full'), tone: 'gain' };
  const live = b.subscriptionIds.filter((id) => m.subs.has(id) && BILLING.includes(m.subs.get(id).status)).slice(0, 5);
  const footer = [
    s.active.length ? ui.PersonAvatars({ people: s.active.map((r) => person(r.data)) }) : null,
    s.owing.length ? null : ui.Text({ text: t(s.active.length ? 'status.settled' : 'card.noMembers'), tone: 'muted' }),
  ].filter(Boolean);
  return ui.EntityCard(
    {
      key: rec.id,
      title: b.name,
      icon: ui.SubIcons({ ids: b.subscriptionIds }),
      badge: ui.Badge(badge),
      meta: {
        template: t('card.meta', { n: b.subscriptionIds.length, m: s.active.length, c: perCycle(t, b.billEvery) }),
        vars: { v: ui.Money({ value: b.defaultFee, currency: b.currency }) },
      },
      footer,
      onPress: (_, api) => api.open('detail', { id: rec.id }),
    },
    [
      live.length
        ? ui.Timeline({
            compact: true,
            window: { start: addMonths(today, -3), end: addMonths(today, 3) },
            rows: live.map((id) => ownerRow(t, id, { name: [ui.SubIcon({ id }), ui.SubName({ id })] })),
          })
        : null,
      ui.Metrics({
        items: [
          { label: t('metric.cost'), value: value(costMoney(m, s)) },
          { label: t('metric.income'), value: value(sumMoney(m, s.income, { sign: true })), tone: signTone(m, s.income) },
          s.owing.length
            ? { label: t('metric.owing', { n: s.owing.length }), value: value(sumMoney(m, s.pending)), tone: 'warn' }
            : { label: t('metric.net'), value: value(sumMoney(m, s.net, { sign: true })), tone: signTone(m, s.net) },
        ],
      }),
      rec.danglingRefs && rec.danglingRefs.length ? ui.Notice({ text: t('card.dangling', { n: rec.danglingRefs.length }), tone: 'warn' }) : null,
    ],
  );
};

const bundleList = (m, state, t, today) => {
  const active = m.bundles.filter((r) => r.data.status === 'active');
  const archived = m.bundles.filter((r) => r.data.status === 'archived');
  if (!m.bundles.length)
    return [
      ui.Empty({ title: t('empty.title'), body: t('empty.body'), kind: 'carpool' }),
      ui.Button({ key: 'first', label: t('bundle.new'), primary: true, onPress: (_, api) => api.open('edit', {}) }),
    ];
  // Totals only once there is more than one bundle; with one the card already carries the same numbers
  const all = bundleStats(m, active);
  const people = (rows) => new Set(rows.map((r) => r.data.personKey)).size;
  return [
    active.length > 1
      ? ui.Metrics({
          items: [
            { label: t('metric.net'), value: value(sumMoney(m, all.net, { sign: true })), tone: signTone(m, all.net) },
            ...(all.pending.length
              ? [{ label: t('metric.pending'), value: value(sumMoney(m, all.pending)), note: t('metric.owing', { n: people(all.owing) }), tone: 'warn' }]
              : []),
            {
              label: t('metric.count'),
              value: String(active.length),
              note: t('metric.countNote', {
                s: new Set(active.flatMap((r) => r.data.subscriptionIds)).size,
                m: people(all.active),
              }),
            },
          ],
        })
      : null,
    ui.Grid(
      {},
      active.map((r) => bundleCard(m, r, t, today)),
    ),
    archived.length
      ? ui.Button({
          key: 'archived',
          label: t('list.archived', { n: archived.length }),
          onPress: (_, api) => api.setState({ archived: !state.archived }),
        })
      : null,
    state.archived
      ? ui.Grid(
          {},
          archived.map((r) => bundleCard(m, r, t, today)),
        )
      : null,
  ];
};

const byMember = (m, t, today) => {
  const groups = new Map();
  for (const r of m.members) {
    const b = m.bundle(r.data.bundleId);
    if (r.data.status !== 'active' || !b || b.data.status !== 'active') continue;
    if (!groups.has(r.data.personKey)) groups.set(r.data.personKey, []);
    groups.get(r.data.personKey).push([r, b]);
  }
  if (!groups.size) return [ui.Empty({ title: t('card.noMembers'), kind: 'people' })];
  return [...groups.values()].map((list) => {
    const md = list[0][0].data;
    const owed = list.flatMap(([r]) => colsOf(m, r.data)).filter((c) => c.pendingAmount === null || c.pendingAmount > 0);
    // One owed plan already shows on its own line: the total only appears when it adds something up
    const due =
      owed.length > 1
        ? ui.Text({
            text: {
              template: t('status.owed'),
              vars: {
                v: sumMoney(
                  m,
                  owed.map((c) => ({ value: c.pendingAmount, currency: c.currency })),
                ),
              },
            },
            tone: 'warn',
          })
        : null;
    return ui.Panel(
      {
        key: md.personKey,
        title: { template: '{p}', vars: { p: ui.PersonName(person(md)) } },
        aside: [ui.Badge({ text: t('member.bundles', { n: list.length }) }), due].filter(Boolean),
      },
      list.map(([r, b]) =>
        ui.Group({ key: r.id }, [
          ui.Cell({ label: b.data.name, sub: fee(t, r.data.fee, r.data.currency, r.data.billEvery) }, [
            ui.SubIcons({ ids: r.data.coveredSubIds }),
            ui.Button({ key: 'collect', label: t('collect.action'), onPress: (_, api) => api.open('collect', { id: r.id }) }),
          ]),
          ...r.data.coveredSubIds.map((id) => {
            const c = colFor(m, r.data, id);
            return ui.Cell({ key: id, label: subName(id) }, [
              colStatus(t, c, today),
              !c && m.subs.has(id) ? ui.Button({ key: 'join', label: t('member.join'), onPress: (_, api) => rejoin(api, m, b, r, id) }) : null,
            ]);
          }),
        ]),
      ),
    );
  });
};

/** Adds a covered plan this member is missing */
const rejoin = async (api, m, b, r, id) => {
  const md = r.data;
  const key = `join:${r.id}:${id}`;
  if (unsure.has(key)) return api.setState({ flash: 'unknown' });
  if (busy.has(key)) return;
  const share = m.shares.get(id);
  if (share && (share.role !== 'owner' || share.activeMemberCount + 1 >= share.seats)) return api.setState({ flash: 'seatFull' });
  const own = (md.splits || []).find((x) => x.subscriptionId === id);
  const amount = own ? own.amount : autoSplit(m, md.fee, md.coveredSubIds, md.currency).parts[id];
  const steps = [];
  if (!share) steps.push({ action: 'set_share', args: { subscription: id, role: 'owner', seats: b.data.seats } });
  steps.push({
    action: 'save_share_member',
    args: Object.assign({ subscription: id }, md.personId ? { person: md.personId } : { name: md.name }, {
      fee: amount,
      fee_currency: md.currency,
      bill_every: md.billEvery,
    }),
  });
  busy.add(key);
  try {
    const out = await api.proposeBatch(steps);
    if (out.status === 'unknown') unsure.add(key);
    if (out.status !== 'confirmed') return api.setState({ flash: out.status });
    const links = (md.links || []).filter((l) => l.subscriptionId !== id);
    for (const x of out.results) if (x.action === 'save_share_member') links.push({ subscriptionId: id, memberId: x.memberId });
    await api.records.put('memberships', r.id, bare(Object.assign({}, md, { links })), r.version);
    api.setState({ flash: null });
  } catch (e) {
    api.setState({ flash: 'error', code: e.code });
  } finally {
    busy.delete(key);
  }
};
const busy = new Set();
/** Proposals whose outcome never came back: not offered again, they may already be booked */
const unsure = new Set();

const flash = (state, t) =>
  state.flash ? ui.Notice({ text: state.flash === 'error' ? t('error.submit', { c: state.code }) : t(`flash.${state.flash}`), tone: 'warn' }) : null;

/** Memberships written ahead of a proposal whose outcome never came back; matching is by person and plan only */
const pendingNotices = (m, state, t, records) =>
  records.map((r) =>
    ui.Group({ key: `p-${r.id}` }, [
      ui.Cell(
        {
          label: { template: t('pending.title'), vars: { p: ui.PersonName(person(r.data)) } },
          sub: state.unmatched === r.id ? t('pending.unmatched') : t('pending.sub'),
        },
        [
          ui.Button({ key: `v-${r.id}`, label: t('pending.check'), onPress: (_, api) => verify(api, m, r) }),
          state.unmatched === r.id
            ? ui.ConfirmButton({
                key: `d-${r.id}`,
                label: t('pending.drop'),
                onPress: (_, api) => api.records.delete('memberships', r.id, { expectedVersion: r.version, hard: true }),
              })
            : null,
        ],
      ),
    ]),
  );
const verify = async (api, m, r) => {
  const found = r.data.coveredSubIds.map((id) => [id, exactCol(m, r.data, id)]);
  if (!found.every(([, c]) => c)) return api.setState({ unmatched: r.id });
  const links = found.map(([subscriptionId, c]) => ({ subscriptionId, memberId: c.memberId }));
  await api.records.put(
    'memberships',
    r.id,
    bare(
      Object.assign(
        {},
        identified(
          r.data,
          found.map(([, c]) => c),
        ),
        { links, status: 'active' },
      ),
    ),
    r.version,
  );
  api.setState({ unmatched: null });
};

calends.surface('bundles', {
  load,
  init: () => ({ view: 'bundles' }),
  render: ({ data, state, ctx, t }) => {
    const m = model(data);
    return ui.Page(
      {
        title: t('title'),
        toolbar: [ui.Button({ key: 'new', label: t('bundle.new'), primary: true, onPress: (_, api) => api.open('edit', {}) })],
      },
      [
        m.bundles.length
          ? ui.Seg({
              value: state.view,
              options: [
                { value: 'bundles', label: t('tab.bundles') },
                { value: 'members', label: t('tab.members') },
              ],
              onChange: ({ value }, api) => api.setState({ view: value }),
            })
          : null,
        flash(state, t),
        ...pendingNotices(
          m,
          state,
          t,
          m.members.filter((r) => r.data.status === 'pending'),
        ),
        ...(state.view === 'members' ? byMember(m, t, ctx.today) : bundleList(m, state, t, ctx.today)),
      ],
    );
  },
});

// ---------- detail ----------
const scope = (t, md, b) =>
  b.subscriptionIds.every((id) => md.coveredSubIds.includes(id))
    ? t('member.all')
    : t('member.some', { k: md.coveredSubIds.filter((id) => b.subscriptionIds.includes(id)).length, n: b.subscriptionIds.length });

const memberMenu = (t, m, r) => {
  const items = colsOf(m, r.data).map((c) => ({
    key: c.subscriptionId,
    label: m.subs.get(c.subscriptionId) ? m.subs.get(c.subscriptionId).name : c.subscriptionId,
    onPress: (_, api) => api.openCore('member', { subscriptionId: c.subscriptionId, memberId: c.memberId }),
  }));
  return items.length ? ui.Menu({ key: `menu-${r.id}`, label: t('member.manage'), items }) : null;
};

const detailRows = (m, rec, state, t, today) => {
  const b = rec.data;
  const active = m.membersOf(rec.id);
  const free = Math.min(Math.max(b.seats - 1 - active.length, 0), 10);
  const bySub = state.view === 'sub' && b.subscriptionIds.length > 1;
  const open = (r) => (_, api) => api.open('collect', { id: r.id });
  const addMember = (_, api) => api.open('member', { bundleId: rec.id });
  const addButton = b.status === 'active' ? ui.Button({ key: 'add', label: t('member.add'), onPress: addMember }) : undefined;
  if (!bySub) {
    const rows = [
      { key: 'costs', kind: 'group', name: [ui.Text({ text: t('detail.pool', { n: b.subscriptionIds.length }) })] },
      ...b.subscriptionIds.map((id) => {
        const s = m.subs.get(id);
        return ownerRow(t, id, {
          name: [ui.SubIcon({ id }), ui.SubLink({ id })],
          meta: s ? [ui.Text({ text: planPrice(t, s) })] : [],
          status: s && m.nextOf(s) ? [ui.Text({ text: { template: t('detail.next'), vars: { d: day(m.nextOf(s)) } }, tone: 'muted' })] : [],
        });
      }),
      { key: 'members', kind: 'group', name: [ui.Text({ text: t('detail.members', { n: active.length }) })], action: addButton },
      ...active.map((r) => {
        const cols = colsOf(m, r.data);
        const owed = cols.filter((c) => c.pendingAmount === null || c.pendingAmount > 0);
        const late = owed
          .map((c) => c.dueFor)
          .filter((d) => d && d < today)
          .sort()[0];
        const missing = r.data.coveredSubIds.find((id) => m.subs.has(id) && !colFor(m, r.data, id));
        const free0 = cols.length && cols.every((c) => c.status === 'exempt' || c.fee === 0);
        const gone = !cols.length && r.data.coveredSubIds.some((id) => (colFor(m, r.data, id) || {}).status === 'left');
        const status = !cols.length
          ? ui.Text({ text: t(gone ? 'status.left' : 'status.notJoined'), tone: gone ? 'muted' : 'warn' })
          : !owed.length
            ? ui.Text({ text: t(free0 ? 'status.exempt' : 'status.settled'), tone: free0 ? 'muted' : 'gain' })
            : ui.Text({
                text: {
                  template: late ? t('status.overdue', { n: overdueDays(today, late) }) : t('status.owed'),
                  vars: {
                    v: sumMoney(
                      m,
                      owed.map((c) => ({ value: c.pendingAmount, currency: c.currency })),
                    ),
                  },
                },
                tone: late ? 'loss' : 'warn',
              });
        return {
          key: r.id,
          kind: 'item',
          name: [ui.PersonName(person(r.data))],
          meta: [
            ui.Text({ text: free0 ? t('status.exempt') : fee(t, r.data.fee, r.data.currency, r.data.billEvery) }),
            ui.Text({ text: scope(t, r.data, b), tone: 'muted' }),
          ],
          status: [
            status,
            missing ? ui.Button({ key: `join-${r.id}`, label: t('member.join'), onPress: (_, api) => rejoin(api, m, rec, r, missing) }) : null,
          ].filter(Boolean),
          track: memberTrack(t, m, r.data, today),
          onPress: open(r),
        };
      }),
      ...Array.from({ length: b.status === 'active' ? free : 0 }, (_, i) => ({
        key: `free-${i}`,
        kind: 'vacant',
        name: [ui.Text({ text: t('detail.vacant') })],
        track: { state: 'vacant' },
        onPress: addMember,
      })),
    ];
    return rows;
  }
  return b.subscriptionIds.flatMap((id) => {
    const s = m.subs.get(id);
    const covered = active.filter((r) => r.data.coveredSubIds.includes(id));
    const monthly = covered.map((r) => colFor(m, r.data, id)).filter((c) => c && c.status !== 'left' && c.status !== 'exempt' && c.fee !== 0);
    const recovery = monthly.map((c) => ({ value: c.fee === null || !(c.billEvery > 0) ? null : c.fee / c.billEvery, currency: c.feeCurrency || c.currency }));
    const cost = monthlyCost(s);
    const net = cost === null ? recovery : [...recovery, { value: -cost, currency: s.currency }];
    return [
      {
        key: `g-${id}`,
        kind: 'group',
        name: [ui.SubIcon({ id }), ui.SubLink({ id })],
        meta: [ui.Text({ text: t('detail.members', { n: covered.length }) })],
        status: [
          ui.Text({ text: { template: t('detail.recovery'), vars: { v: sumMoney(m, recovery) } }, tone: 'muted' }),
          ui.Text({ text: { template: t('detail.net'), vars: { v: sumMoney(m, net, { sign: true }) } }, tone: 'muted' }),
        ],
      },
      ownerRow(t, id, { key: `o-${id}`, name: [ui.Text({ text: t('detail.cost') })], meta: s ? [ui.Text({ text: planPrice(t, s) })] : [] }),
      ...covered.map((r) => {
        const c = colFor(m, r.data, id);
        const own = (r.data.splits || []).find((x) => x.subscriptionId === id);
        return {
          key: `${id}-${r.id}`,
          kind: 'child',
          name: [ui.PersonName(person(r.data))],
          meta: c
            ? [ui.Text({ text: fee(t, c.fee, c.feeCurrency || c.currency, c.billEvery || r.data.billEvery) })].concat(
                r.data.coveredSubIds.length > 1 && own && r.data.fee > 0
                  ? [ui.Text({ text: t('member.share', { p: Math.round((own.amount / r.data.fee) * 100) }), tone: 'muted' })]
                  : [ui.Text({ text: t('member.only'), tone: 'muted' })],
              )
            : [],
          status: [colStatus(t, c, today)],
          track: memberTrack(t, m, Object.assign({}, r.data, { coveredSubIds: [id] }), today),
          onPress: open(r),
        };
      }),
    ];
  });
};

/** Receipts grouped by member and date, newest eight */
const recentPayments = (m, rec, t) => {
  const groups = new Map();
  for (const r of m.members.filter((x) => x.data.bundleId === rec.id && x.data.status !== 'pending'))
    for (const id of r.data.coveredSubIds) {
      const c = colFor(m, r.data, id);
      for (const x of c ? c.receipts : []) {
        const key = `${r.id}:${x.date}`;
        const g = groups.get(key) || {
          key,
          date: x.date,
          md: r.data,
          parts: [],
          targets: [],
          core: { subscriptionId: id, memberId: c.memberId, receiptId: x.id },
        };
        g.parts.push({ value: x.amount, currency: x.currency });
        if (x.hasFile === false) g.targets.push({ subId: id, date: x.date, receiptId: x.id });
        g.files = g.files || x.hasFile === true;
        groups.set(key, g);
      }
    }
  return [...groups.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
};

calends.surface('detail', {
  load,
  init: () => ({ view: 'member' }),
  render: ({ data, state, ctx, t }) => {
    const m = model(data);
    const rec = m.bundle(ctx.params.id);
    if (!rec) return ui.Sheet({ size: 'detail' }, [ui.Empty({ title: t('detail.gone'), kind: 'carpool' })]);
    const b = rec.data;
    const s = bundleStats(m, [rec]);
    const payments = recentPayments(m, rec, t);
    return ui.Sheet(
      {
        size: 'detail',
        title: b.name,
        head: [ui.Button({ key: 'edit', label: t('bundle.edit'), onPress: (_, api) => api.open('edit', { id: rec.id }) })],
      },
      [
        ui.Row({}, [
          ui.SubIcons({ ids: b.subscriptionIds }),
          b.status === 'archived' ? ui.Badge({ text: t('bundle.archived') }) : null,
          ui.Text({
            text: {
              template: t('detail.meta', { n: s.active.length, k: 1 + s.active.length, t: b.seats, c: perCycle(t, b.billEvery) }),
              vars: { v: ui.Money({ value: b.defaultFee, currency: b.currency }) },
            },
            tone: 'muted',
          }),
        ]),
        ui.Metrics({
          items: [
            { label: t('metric.cost'), value: value(costMoney(m, s)) },
            { label: t('metric.income'), value: value(sumMoney(m, s.income, { sign: true })), tone: signTone(m, s.income) },
            { label: t('metric.net'), value: value(sumMoney(m, s.net, { sign: true })), tone: signTone(m, s.net) },
            ...(s.pending.length
              ? [{ label: t('metric.pending'), value: value(sumMoney(m, s.pending)), note: t('metric.owing', { n: s.owing.length }), tone: 'warn' }]
              : []),
          ],
        }),
        flash(state, t),
        attachNotice(state, t),
        ...pendingNotices(m, state, t, m.membersOf(rec.id, 'pending')),
        ui.Panel(
          {
            title: t('detail.plan'),
            aside:
              b.subscriptionIds.length > 1
                ? [
                    ui.Seg({
                      value: state.view,
                      options: [
                        { value: 'member', label: t('detail.byMember') },
                        { value: 'sub', label: t('detail.bySub') },
                      ],
                      onChange: ({ value: view }, api) => api.setState({ view }),
                    }),
                  ]
                : [],
          },
          [
            ui.Timeline({
              pan: true,
              window: { start: addMonths(ctx.today, -12), end: addMonths(ctx.today, 12) },
              columns: [t('detail.name'), t('detail.fee'), t('detail.status')],
              rows: detailRows(m, rec, state, t, ctx.today),
            }),
          ],
        ),
        payments.length
          ? ui.Panel({ title: t('detail.recent') }, [
              ui.Table({
                columns: [{ label: t('collect.date') }, { label: t('detail.name') }, { label: t('collect.total'), align: 'end' }, { label: '', align: 'end' }],
                rows: payments.map((g) => ({
                  key: g.key,
                  cells: [
                    day(g.date),
                    ui.PersonName(person(g.md)),
                    sumMoney(m, g.parts),
                    g.targets.length
                      ? ui.Button({ key: `a-${g.key}`, label: t('attach'), onPress: (_, api) => attach(api, g.targets.slice(0, 8)) })
                      : ui.Text({ text: g.files ? t('collect.hasFile') : '', tone: 'muted' }),
                  ],
                  onPress: (_, api) => api.openCore('member', g.core),
                })),
              }),
            ])
          : null,
      ],
    );
  },
});

// ---------- new / edit bundle ----------
const EVERY = [1, 3, 6, 12];
const eligible = (m, b) =>
  [...m.subs.values()].filter((s) => (m.shares.get(s.id) || {}).role !== 'member' && (BILLING.includes(s.status) || (b && b.subscriptionIds.includes(s.id))));

/** History of which plan served which slot: closed on replace or removal, the newest 40 kept */
const serviceHistory = (m, old, pairsList, today) => {
  const history = (old && old.services ? old.services : []).map((x) => Object.assign({}, x));
  const kept = new Set(pairsList.map((p) => p.to));
  const open = history.filter((x) => !x.until);
  for (const x of open) if (!kept.has(x.subscriptionId)) x.until = today;
  for (const p of pairsList) {
    if (history.some((x) => !x.until && x.subscriptionId === p.to)) continue;
    const replaced = p.from !== p.to && history.find((x) => x.subscriptionId === p.from);
    history.push({
      serviceId: replaced ? replaced.serviceId : newId('s'),
      label: String((m.subs.get(p.to) || {}).name || p.to).slice(0, 80),
      subscriptionId: p.to,
      from: today,
    });
  }
  return history.slice(-40);
};

const saveBundle = async ({ values }, api, m, rec, today) => {
  const errors = {};
  const name = String(values.name || '').trim();
  const picked = values.subs || [];
  const swap = (values.swapping && values.swap) || {};
  // A replaced plan keeps its slot: the new one takes over its history and members
  const slots = picked.map((id) => ({ from: id, to: swap[id] && swap[id] !== id ? swap[id] : id }));
  const ids = [...new Set(slots.map((x) => x.to))];
  const currency = String(values.currency || '').toUpperCase();
  const every = Number(values.every);
  const amount = values.fee;
  if (!name) errors.name = t0('error.name');
  if (ids.length < 2) errors.subs = t0('error.subs');
  if (!exact(amount, currency)) errors.fee = amount > 0 ? t0('error.places', { c: currency }) : t0('error.fee');
  if (!/^[A-Z]{3}$/.test(currency)) errors.currency = t0('error.currency');
  let manualSplits;
  if (values.manual && !errors.fee && !errors.currency) {
    const typed = values.split || {};
    const auto = autoSplit(m, amount, ids, currency).parts;
    manualSplits = ids.map((id) => {
      const from = (slots.find((x) => x.to === id) || {}).from;
      const own = typed[from] !== undefined ? typed[from] : typed[id];
      return { subscriptionId: id, amount: own !== undefined ? own : auto[id] };
    });
    const sum = manualSplits.reduce((a, x) => a + toUnits(x.amount, currency), 0);
    if (manualSplits.some((x) => x.amount > 0 && !exact(x.amount, currency))) errors._ = t0('error.places', { c: currency });
    else if (manualSplits.some((x) => !exact(x.amount, currency)) || sum !== toUnits(amount, currency)) errors._ = t0('error.splitSum');
  }
  if (Object.keys(errors).length) return api.setState({ errors });
  const key = rec ? rec.id : 'new';
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const old = rec && rec.data;
    const data = bare({
      name,
      status: old ? old.status : 'active',
      subscriptionIds: ids,
      seats: values.seats,
      currency,
      billEvery: every,
      defaultFee: amount,
      splitMode: values.manual ? 'manual' : 'auto',
      manualSplits,
      services: serviceHistory(m, old, slots, today),
    });
    const id = rec ? rec.id : newId('b');
    const ops = [{ op: 'put', collection: 'bundles', recordId: id, data, expectedVersion: rec ? rec.version : 0 }];
    const moved = new Map(slots.filter((x) => x.from !== x.to).map((x) => [x.from, x.to]));
    if (rec && moved.size)
      for (const r of m.members.filter((x) => x.data.bundleId === rec.id && x.data.coveredSubIds.some((s) => moved.has(s)))) {
        const to = (s) => moved.get(s) || s;
        const next = bare(
          Object.assign({}, r.data, {
            coveredSubIds: [...new Set(r.data.coveredSubIds.map(to))],
            splits: r.data.splits && r.data.splits.map((x) => Object.assign({}, x, { subscriptionId: to(x.subscriptionId) })),
            manualSplits: r.data.manualSplits && r.data.manualSplits.map((x) => Object.assign({}, x, { subscriptionId: to(x.subscriptionId) })),
            links: r.data.links && r.data.links.filter((l) => !moved.has(l.subscriptionId)),
          }),
        );
        ops.push({ op: 'put', collection: 'memberships', recordId: r.id, data: next, expectedVersion: r.version });
      }
    for (let i = 0; i < ops.length; i += 50) await api.records.batch(ops.slice(i, i + 50));
    api.close({ id });
  } catch (e) {
    api.setState({ errors: { _: t0(e.code === 'write_conflict' ? 'error.conflict' : 'error.save', { c: e.code }) } });
  } finally {
    busy.delete(key);
  }
};
/** Handlers run outside render, so keep the translator of the last render */
let t0 = (key) => key;

const archive = async (api, rec) => {
  const status = rec.data.status === 'archived' ? 'active' : 'archived';
  await api.records.put('bundles', rec.id, bare(Object.assign({}, rec.data, { status })), rec.version);
  api.close();
};

calends.surface('edit', {
  load,
  init: () => ({ errors: {} }),
  render: ({ data, state, ctx, form, t }) => {
    t0 = t;
    const m = model(data);
    const rec = ctx.params.id ? m.bundle(ctx.params.id) : undefined;
    const b = rec && rec.data;
    if (ctx.params.id && !rec) return ui.Sheet({}, [ui.Empty({ title: t('detail.gone'), kind: 'carpool' })]);
    const initial = b
      ? {
          name: b.name,
          seats: b.seats,
          subs: b.subscriptionIds,
          swapping: false,
          swap: Object.fromEntries(b.subscriptionIds.map((id) => [id, id])),
          every: String(b.billEvery),
          fee: b.defaultFee,
          currency: b.currency,
          manual: b.splitMode === 'manual',
          split: Object.fromEntries((b.manualSplits || []).map((x) => [x.subscriptionId, x.amount])),
        }
      : { seats: 4, subs: [], every: '1', currency: m.base, manual: false };
    const { values } = form('bundle', initial);
    const list = eligible(m, b);
    const picked = (values.subs || []).filter((id) => m.subs.has(id));
    const currency = values.currency || m.base;
    const amount = values.fee;
    const auto = amount >= 0 && picked.length ? autoSplit(m, amount, picked, currency) : null;
    const others = list.filter((s) => !picked.includes(s.id));
    const swappable = b ? picked.filter((id) => b.subscriptionIds.includes(id)) : [];
    return ui.Sheet(
      {
        title: t(b ? 'bundle.editTitle' : 'bundle.new'),
        submit: { form: 'bundle', label: t('save') },
        foot: [
          rec
            ? ui.ConfirmButton({
                key: 'archive',
                label: t(b.status === 'archived' ? 'bundle.restore' : 'bundle.archive'),
                onPress: (_, api) => archive(api, rec),
              })
            : null,
          ui.Button({ key: 'cancel', label: t('cancel'), onPress: (_, api) => api.close() }),
        ].filter(Boolean),
      },
      [
        ui.Form({ id: 'bundle', errors: state.errors, onSubmit: (p, api) => saveBundle(p, api, m, rec, ctx.today) }, [
          ui.Group({ title: t('edit.basic') }, [
            ui.TextField({ name: 'name', label: t('edit.name'), placeholder: t('edit.namePlaceholder') }),
            ui.StepperField({ name: 'seats', label: t('edit.seats'), min: 2, max: 50 }),
          ]),
          list.length
            ? ui.CheckList({
                name: 'subs',
                title: t('edit.subs', { n: picked.length }),
                items: list.map((s) => ({
                  key: s.id,
                  value: s.id,
                  icon: ui.SubIcon({ id: s.id }),
                  label: subName(s.id),
                  sub: BILLING.includes(s.status)
                    ? planPrice(t, s)
                    : { template: t('edit.notBilling'), vars: { v: ui.Money({ value: s.price, currency: s.currency }) } },
                })),
              })
            : ui.Notice({ text: t('edit.noSubs'), tone: 'muted' }),
          swappable.length && others.length
            ? ui.Group({}, [
                ui.ToggleField({ name: 'swapping', label: t('edit.replace') }),
                ...(values.swapping ? swappable : []).map((id) =>
                  ui.SelectField({
                    name: 'swap',
                    item: id,
                    label: subName(id),
                    options: [{ value: id, label: t('edit.keep') }, ...others.map((s) => ({ value: s.id, label: s.name }))],
                  }),
                ),
              ])
            : null,
          ui.Group({ title: t('edit.price') }, [
            ui.ChipsField({ name: 'every', label: t('edit.every'), options: EVERY.map((n) => ({ value: String(n), label: t(`every.${n}`) })) }),
            ui.MoneyField({ name: 'fee', label: t('edit.fee'), currency }),
            ui.CurrencyField({ name: 'currency', label: t('currency') }),
            ui.ToggleField({ name: 'manual', label: t('split.manual') }),
          ]),
          picked.length > 1 && auto
            ? ui.Group(
                { title: t('split.title') },
                picked.map((id) =>
                  values.manual
                    ? ui.MoneyField({ name: 'split', item: id, label: subName(id), currency, placeholder: auto.parts[id] })
                    : ui.Cell({ key: id, label: subName(id) }, [ui.Money({ value: auto.parts[id], currency })]),
                ),
              )
            : null,
          auto && auto.even && !values.manual ? ui.Notice({ text: t('split.even'), tone: 'warn' }) : null,
        ]),
      ],
    );
  },
});

// ---------- add member ----------
/** The ledger puts a typed name on the roster when it books the member: take over that person's id */
const identified = (md, cols) => {
  const id = md.personId || (cols.find((c) => c && c.personId) || {}).personId;
  return id ? Object.assign({}, md, { personId: id, personKey: `p:${id}` }) : md;
};
const coveredOf = (values, b) => (values.all ? b.subscriptionIds : (values.subs || []).filter((id) => b.subscriptionIds.includes(id)));

const addMember = async ({ values }, api, m, rec) => {
  const b = rec.data;
  const errors = {};
  const picked = values.person ? m.people.find((p) => p.id === values.person) : undefined;
  const name = String((picked && picked.name) || values.name || '')
    .trim()
    .slice(0, 60);
  const personId = picked ? picked.id : undefined;
  const covered = coveredOf(values, b);
  const currency = String(values.currency || b.currency).toUpperCase();
  const whole = bundleSplit(m, b).parts;
  const usual = covered.reduce((a, id) => a + toUnits(whole[id] || 0, b.currency), 0) / 10 ** decimals(b.currency);
  let amount = values.fee !== undefined ? values.fee : currency === b.currency ? usual : undefined;
  if (!name) errors.name = t0('error.who');
  if (!covered.length) errors.subs = t0('error.cover');
  if (!exact(amount, currency)) errors.fee = amount > 0 ? t0('error.places', { c: currency }) : t0('error.fee');
  const same = m.members.find(
    (r) =>
      r.data.bundleId === rec.id &&
      r.data.status !== 'left' &&
      (personId && r.data.personId ? r.data.personId === personId : lower(r.data.name) === lower(name)),
  );
  if (name && same) errors.name = t0(same.data.status === 'pending' ? 'error.unfinished' : 'error.duplicate');
  let parts = {};
  if (!Object.keys(errors).length) {
    const auto = memberSplit(m, b, amount, covered, currency);
    const typed = values.split || {};
    parts = Object.fromEntries(covered.map((id) => [id, values.custom && typed[id] !== undefined ? typed[id] : auto[id]]));
    const sum = covered.reduce((a, id) => a + toUnits(parts[id], currency), 0);
    if (covered.some((id) => parts[id] > 0 && !exact(parts[id], currency))) errors._ = t0('error.places', { c: currency });
    else if (covered.some((id) => !exact(parts[id], currency)) || sum !== toUnits(amount, currency)) errors._ = t0('error.splitSum');
  }
  const links = [];
  const steps = [];
  if (!Object.keys(errors).length)
    for (const id of covered) {
      // Someone already aboard this plan is carried over, not added twice
      const existing = m.cols.find(
        (c) => c.subscriptionId === id && c.status !== 'left' && (personId && c.personId ? c.personId === personId : lower(c.name) === lower(name)),
      );
      if (existing) {
        // They keep paying what they pay there, so the record says that and not the bundle's share
        const free = existing.status === 'exempt' || existing.fee === 0;
        if (!free && !(existing.fee > 0 && (existing.feeCurrency || existing.currency) === currency && existing.billEvery === b.billEvery)) {
          errors._ = t0('error.terms', { s: (m.subs.get(id) || {}).name || id });
          break;
        }
        if (!free && !exact(existing.fee, currency)) {
          errors._ = t0('error.decimals', { s: (m.subs.get(id) || {}).name || id, c: currency });
          break;
        }
        parts[id] = free ? 0 : toUnits(existing.fee, currency) / 10 ** decimals(currency);
        links.push({ subscriptionId: id, memberId: existing.memberId });
        continue;
      }
      const share = m.shares.get(id);
      if (share && (share.role !== 'owner' || share.activeMemberCount + 1 >= share.seats)) {
        errors._ = t0('error.seatFull', { s: (m.subs.get(id) || {}).name || id });
        break;
      }
      if (!share) steps.push({ action: 'set_share', args: { subscription: id, role: 'owner', seats: b.seats } });
      steps.push({
        action: 'save_share_member',
        args: Object.assign({ subscription: id }, personId ? { person: personId } : { name }, {
          fee: parts[id],
          fee_currency: currency,
          bill_every: b.billEvery,
        }),
      });
    }
  if (steps.length > 8) errors._ = t0('error.steps');
  if (!Object.keys(errors).length && links.length) {
    const units = covered.reduce((a, id) => a + toUnits(parts[id], currency), 0);
    const actual = units / 10 ** decimals(currency);
    // A typed price must not change silently
    if (values.fee !== undefined && units !== toUnits(amount, currency)) errors.fee = t0('error.kept', { v: `${actual} ${currency}` });
    amount = actual;
  }
  if (Object.keys(errors).length) return api.setState({ errors, outcome: null });
  const key = `add:${rec.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  const id = newId('m');
  const record = bare({
    bundleId: rec.id,
    personKey: personId ? `p:${personId}` : `n:${lower(name)}`,
    personId,
    name,
    coveredSubIds: covered,
    fee: amount,
    currency,
    billEvery: b.billEvery,
    splitMode: values.custom ? 'manual' : b.splitMode,
    splits: pairs(parts),
    links,
    status: steps.length ? 'pending' : 'active',
  });
  try {
    const put = await api.records.put('memberships', id, record, 0);
    if (!steps.length) {
      const cols = links.map((l) => m.cols.find((c) => c.subscriptionId === l.subscriptionId && c.memberId === l.memberId));
      if (!personId && cols.some((c) => c && c.personId)) await api.records.put('memberships', id, identified(record, cols), put.version);
      return api.close({ id });
    }
    const drop = () => api.records.delete('memberships', id, { expectedVersion: put.version, hard: true });
    let out;
    try {
      out = await api.proposeBatch(steps);
    } catch (e) {
      await drop();
      throw e;
    }
    if (out.status === 'cancelled') {
      await drop();
      return api.setState({ errors: {}, outcome: 'cancelled' });
    }
    // Not replayed: the pending record waits for a check against the ledger
    if (out.status !== 'confirmed') return api.setState({ errors: {}, outcome: 'unknown' });
    const added = out.results.filter((x) => x.action === 'save_share_member').map((x) => ({ subscriptionId: x.subscriptionId, memberId: x.memberId }));
    try {
      const all = links.concat(added);
      const fresh = personId ? null : await calends.getData().catch(() => null);
      const cols = ((fresh && fresh.shareCollections) || []).filter((c) => all.some((l) => l.subscriptionId === c.subscriptionId && l.memberId === c.memberId));
      await api.records.put('memberships', id, Object.assign({}, identified(record, cols), { links: all, status: 'active' }), put.version);
    } catch {
      // The ledger is already written: the pending record is matched by a check, the form must not submit again
      return api.setState({ errors: {}, outcome: 'unlinked' });
    }
    api.close({ id });
  } catch (e) {
    api.setState({ errors: { _: t0(e.code === 'write_conflict' ? 'error.conflict' : 'error.submit', { c: e.code }) } });
  } finally {
    busy.delete(key);
  }
};

calends.surface('member', {
  load,
  init: () => ({ errors: {}, outcome: null }),
  render: ({ data, state, ctx, form, t }) => {
    t0 = t;
    const m = model(data);
    const rec = m.bundle(ctx.params.bundleId);
    if (!rec) return ui.Sheet({}, [ui.Empty({ title: t('detail.gone'), kind: 'carpool' })]);
    const b = rec.data;
    const { values } = form('member', { all: true, subs: b.subscriptionIds, currency: b.currency, custom: false });
    const covered = coveredOf(values, b);
    const currency = values.currency || b.currency;
    const whole = bundleSplit(m, b).parts;
    const usual = covered.reduce((a, id) => a + toUnits(whole[id] || 0, b.currency), 0) / 10 ** decimals(b.currency);
    const amount = values.fee !== undefined ? values.fee : currency === b.currency ? usual : undefined;
    const auto = amount >= 0 && covered.length ? memberSplit(m, b, amount, covered, currency) : null;
    return ui.Sheet(
      {
        title: t('member.add'),
        submit: state.outcome === 'unknown' || state.outcome === 'unlinked' ? undefined : { form: 'member', label: t('save') },
        foot: [ui.Button({ key: 'cancel', label: t('cancel'), onPress: (_, api) => api.close() })],
      },
      [
        state.outcome ? ui.Notice({ text: t(`flash.${state.outcome}`), tone: 'warn' }) : null,
        ui.Form({ id: 'member', errors: state.errors, onSubmit: (p, api) => addMember(p, api, m, rec) }, [
          ui.Group({ title: t('member.who') }, [
            ui.PersonPicker({ name: 'person', label: t('member.person') }),
            values.person ? null : ui.TextField({ name: 'name', label: t('member.name'), placeholder: t('member.namePlaceholder') }),
          ]),
          b.subscriptionIds.length > 1 ? ui.Group({ title: t('member.cover') }, [ui.ToggleField({ name: 'all', label: t('member.coverAll') })]) : null,
          b.subscriptionIds.length > 1 && !values.all
            ? ui.CheckList({
                name: 'subs',
                items: b.subscriptionIds.map((id) => {
                  const picked = values.person ? m.cols.some((c) => c.subscriptionId === id && c.personId === values.person && c.status !== 'left') : false;
                  return { key: id, value: id, icon: ui.SubIcon({ id }), label: subName(id), sub: picked ? t('member.already') : undefined };
                }),
              })
            : null,
          ui.Group({ title: t('member.price') }, [
            ui.MoneyField({
              name: 'fee',
              label: t('member.fee', { c: perCycle(t, b.billEvery) }),
              currency,
              placeholder: currency === b.currency ? usual : null,
            }),
            ui.CurrencyField({ name: 'currency', label: t('currency') }),
            covered.length > 1 ? ui.ToggleField({ name: 'custom', label: t('split.manual') }) : null,
          ]),
          covered.length > 1 && auto
            ? ui.Group(
                { title: t('split.title') },
                covered.map((id) =>
                  values.custom
                    ? ui.MoneyField({ name: 'split', item: id, label: subName(id), currency, placeholder: auto[id] })
                    : ui.Cell({ key: id, label: subName(id) }, [ui.Money({ value: auto[id], currency })]),
                ),
              )
            : null,
        ]),
      ],
    );
  },
});

// ---------- collect ----------
const collectable = (m, md) =>
  md.coveredSubIds.map((id) => ({ id, col: colFor(m, md, id) })).filter((x) => x.col && x.col.status !== 'left' && x.col.status !== 'exempt');

/** Per plan: what a typed total splits into, by the member's own split */
const totalParts = (md, ids, total, currency) => {
  const own = new Map((md.splits || []).map((x) => [x.subscriptionId, x.amount]));
  return split(total, ids, (id) => own.get(id) || 0, currency);
};

/** What the ledger books for one plan when no amount is typed: a first period can be shorter than a full one. Null when it cannot be told from here */
const usualAmount = (c) => {
  if (c.fee === null || c.pendingAmount === null) return null;
  if (!(c.pendingAmount > 0)) return c.fee;
  if (c.currency !== (c.feeCurrency || c.currency)) return null;
  const [due, full] = [toUnits(c.pendingAmount, c.currency), toUnits(c.fee, c.currency)];
  return due <= full ? c.pendingAmount : full && due % full === 0 ? c.fee : null;
};
/** The same over the picked plans; null unless every one is known in this currency */
const usualTotal = (all, picked, currency) => {
  const cols = all.filter((x) => picked.includes(x.id)).map((x) => x.col);
  if (!cols.length || cols.some((c) => usualAmount(c) === null || (c.feeCurrency || c.currency) !== currency)) return null;
  return cols.reduce((a, c) => a + toUnits(usualAmount(c), currency), 0) / 10 ** decimals(currency);
};

const collect = async ({ values }, api, m, rec) => {
  const md = rec.data;
  const errors = {};
  const rows = collectable(m, md).filter((x) => (values.rows || []).includes(x.id));
  const currency = String(values.currency || md.currency).toUpperCase();
  const amounts = values.amounts || {};
  const total = values.total;
  if (!values.date) errors.date = t0('error.date');
  if (!rows.length) errors.rows = t0('error.rows');
  let parts = null;
  if (total !== undefined && rows.length) {
    if (!(total > 0)) errors.total = t0('error.fee');
    else
      parts = totalParts(
        md,
        rows.map((x) => x.id),
        total,
        currency,
      );
  }
  const resolved = rows.map((x) => ({
    ...x,
    amount: amounts[x.id] !== undefined ? amounts[x.id] : parts ? parts[x.id] : undefined,
    currency: parts ? currency : x.col.feeCurrency || x.col.currency,
  }));
  if (resolved.some((x) => x.amount !== undefined && !(x.amount > 0))) errors._ = t0('error.amount');
  else if (parts && resolved.reduce((a, x) => a + toUnits(x.amount, currency), 0) !== toUnits(total, currency)) errors._ = t0('error.splitSum');
  if (resolved.length > 8) errors._ = t0('error.steps');
  if (Object.keys(errors).length) return api.setState({ errors, outcome: null });
  const key = `collect:${rec.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const out = await api.proposeBatch(
      resolved.map((x) => ({
        action: 'record_receivable',
        args: Object.assign(
          { subscription: x.id, member: x.col.memberId, count: 1, date: values.date },
          x.amount !== undefined ? { amount: x.amount, currency: x.currency } : {},
        ),
      })),
    );
    if (out.status !== 'confirmed') return api.setState({ errors: {}, outcome: out.status });
    api.setState({
      errors: {},
      outcome: null,
      done: {
        count: out.results.length,
        targets: out.results.filter((x) => x.receiptId).map((x) => ({ subId: x.subscriptionId, date: x.date, receiptId: x.receiptId })),
      },
    });
  } catch (e) {
    api.setState({ errors: { _: t0('error.submit', { c: e.code }) } });
  } finally {
    busy.delete(key);
  }
};

calends.surface('collect', {
  load,
  init: () => ({ errors: {}, outcome: null }),
  render: ({ data, state, ctx, form, t }) => {
    t0 = t;
    const m = model(data);
    const rec = m.members.find((r) => r.id === ctx.params.id);
    if (!rec) return ui.Sheet({}, [ui.Empty({ title: t('detail.gone'), kind: 'carpool' })]);
    const md = rec.data;
    const title = { template: t('collect.title'), vars: { p: ui.PersonName(person(md)) } };
    const close = ui.Button({ key: 'close', label: t(state.done ? 'done' : 'cancel'), onPress: (_, api) => api.close() });
    if (state.done)
      return ui.Sheet({ title, foot: [close] }, [
        ui.Notice({ text: t('collect.done', { n: state.done.count }), tone: 'gain' }),
        attachNotice(state, t),
        state.done.targets.length && !state.attached
          ? ui.Button({ key: 'attach', label: t('collect.attachOne'), primary: true, onPress: (_, api) => attach(api, state.done.targets) })
          : null,
      ]);
    const all = collectable(m, md);
    const owed = all.filter((x) => x.col.pendingAmount === null || x.col.pendingAmount > 0);
    const { values } = form('collect', { date: ctx.today, currency: md.currency, rows: (owed.length ? owed : all).map((x) => x.id) });
    const currency = values.currency || md.currency;
    const picked = (values.rows || []).filter((id) => all.some((x) => x.id === id));
    const parts = values.total > 0 && picked.length ? totalParts(md, picked, values.total, currency) : null;
    const others = md.coveredSubIds.filter((id) => !all.some((x) => x.id === id));
    return ui.Sheet(
      {
        title,
        head: [memberMenu(t, m, rec)].filter(Boolean),
        submit: state.outcome === 'unknown' || !all.length ? undefined : { form: 'collect', label: t('collect.action') },
        foot: [close],
      },
      [
        state.outcome ? ui.Notice({ text: t(`flash.${state.outcome}`), tone: 'warn' }) : null,
        all.length
          ? ui.Form({ id: 'collect', errors: state.errors, onSubmit: (p, api) => collect(p, api, m, rec) }, [
              ui.Group({ title: t('collect.payment') }, [
                ui.DateField({ name: 'date', label: t('collect.date') }),
                ui.MoneyField({ name: 'total', label: t('collect.total'), currency, placeholder: usualTotal(all, picked, currency) }),
                ui.CurrencyField({ name: 'currency', label: t('currency') }),
              ]),
              ui.CheckList({
                name: 'rows',
                items: all.map(({ id, col }) => ({
                  key: id,
                  value: id,
                  icon: ui.SubIcon({ id }),
                  label: subName(id),
                  sub: colStatus(t, col, ctx.today).text,
                  trailing: ui.MoneyField({
                    name: 'amounts',
                    item: id,
                    currency: parts ? currency : col.feeCurrency || col.currency,
                    placeholder: parts && picked.includes(id) ? parts[id] : usualAmount(col) === null ? t('collect.byLedger') : usualAmount(col),
                  }),
                })),
              }),
            ])
          : ui.Empty({ title: t('collect.nothing'), kind: 'due' }),
        ...others.map((id) => ui.Cell({ key: id, label: subName(id) }, [colStatus(t, colFor(m, md, id), ctx.today)])),
      ],
    );
  },
});

// ---------- sections ----------
calends.surface('subscription', {
  load,
  render: ({ data, ctx, t }) => {
    const m = model(data);
    const hit = m.bundles.filter((r) => r.data.status === 'active' && r.data.subscriptionIds.includes(ctx.params.subscriptionId));
    if (!hit.length) return null;
    return ui.Panel(
      { title: t('title') },
      hit.map((r) =>
        ui.Group({ key: r.id }, [
          ui.Cell({
            key: r.id,
            label: r.data.name,
            sub: {
              template: t('card.meta', { n: r.data.subscriptionIds.length, m: m.membersOf(r.id).length, c: perCycle(t, r.data.billEvery) }),
              vars: { v: ui.Money({ value: r.data.defaultFee, currency: r.data.currency }) },
            },
            onPress: (_, api) => api.open('detail', { id: r.id }),
          }),
        ]),
      ),
    );
  },
});

calends.surface('person', {
  load,
  render: ({ data, ctx, t }) => {
    const m = model(data);
    const hit = m.members
      .filter((r) => r.data.status === 'active' && r.data.personId === ctx.params.personId)
      .map((r) => [r, m.bundle(r.data.bundleId)])
      .filter(([, b]) => b && b.data.status === 'active');
    if (!hit.length) return null;
    return ui.Panel(
      { title: t('title') },
      hit.map(([r, b]) => {
        const owed = colsOf(m, r.data).filter((c) => c.pendingAmount === null || c.pendingAmount > 0);
        return ui.Group({ key: r.id }, [
          ui.Cell(
            {
              key: r.id,
              label: b.data.name,
              sub: fee(t, r.data.fee, r.data.currency, r.data.billEvery),
              onPress: (_, api) => api.open('detail', { id: b.id }),
            },
            [
              owed.length
                ? ui.Text({
                    text: {
                      template: t('status.owed'),
                      vars: {
                        v: sumMoney(
                          m,
                          owed.map((c) => ({ value: c.pendingAmount, currency: c.currency })),
                        ),
                      },
                    },
                    tone: 'warn',
                  })
                : ui.Text({ text: t('status.settled'), tone: 'muted' }),
            ],
          ),
        ]);
      }),
    );
  },
});
