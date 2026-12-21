// Monthly budget card for Calends (Tier 2). Runs inside the host sandbox Worker: no DOM, no network.
// The host passes { slot, cardId, today, config, data } and renders the returned CardSpec natively.
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

calends.card('budget', (input) => {
  const overview = input.data && input.data.overview;
  const budget = Number(input.config && input.config.budget) > 0 ? Number(input.config.budget) : 100;
  if (!overview || overview.monthly === null) {
    return { template: 'rows', title: 'Monthly budget', rows: [{ label: 'Budget', value: budget }], note: 'Exchange rates are not ready yet' };
  }
  const used = overview.monthly;
  return {
    template: 'number',
    title: 'Monthly budget',
    unit: overview.baseCurrency,
    value: Math.round(used * 100) / 100,
    delta: Math.round((used - budget) * 100) / 100,
    note: `${pct(used, budget)}% of ${budget} ${overview.baseCurrency}`,
  };
});

// Public page widget: computed by the owner's browser from the masked public projection only.
calends.card('tracked', (input) => {
  const pub = input.data && input.data.public;
  const subs = pub && Array.isArray(pub.subscriptions) ? pub.subscriptions : [];
  return { template: 'number', title: 'Tracked subscriptions', value: subs.length };
});
