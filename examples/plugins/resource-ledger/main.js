// Resource Ledger: packages of shared resources with their income and cost entries, kept in the plugin's own records.
// Runs inside the host sandbox Worker; the host draws everything from the node tree returned here.

const queryAll = async (collection) => {
  const out = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const page = await calends.records.query(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...page.records);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return out;
};
const load = async () => {
  const [data, packages, entries] = await Promise.all([calends.getData(), queryAll('packages'), queryAll('entries')]);
  return { data, packages, entries };
};
const model = ({ data, packages, entries }) => ({
  base: (data.overview && data.overview.baseCurrency) || (data.fx && data.fx.base) || 'USD',
  subs: data.subscriptions || [],
  people: data.people || [],
  packages: [...packages].sort((a, b) => a.data.name.localeCompare(b.data.name)),
  entries: [...entries].sort((a, b) => b.data.date.localeCompare(a.data.date)),
});

const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clean = (data) => JSON.parse(JSON.stringify(data));

/** Net per currency; entries without an amount are counted, never treated as 0 */
const totals = (entries) => {
  const net = new Map();
  let unknown = 0;
  for (const e of entries) {
    if (typeof e.data.amount !== 'number') unknown++;
    else net.set(e.data.currency, (net.get(e.data.currency) || 0) + (e.data.kind === 'income' ? e.data.amount : -e.data.amount));
  }
  return { net: [...net], unknown };
};

const busy = new Set();
/** Proposals whose outcome never came back: not offered again, they may already be booked */
const unsure = new Set();
/** Runs a write once at a time and turns a host error into a line on the page */
const guard = async (api, key, fn) => {
  if (busy.has(key)) return;
  busy.add(key);
  try {
    api.setState({ flash: null });
    await fn();
  } catch (e) {
    const known = ['write_conflict', 'quota_exceeded', 'rate_limited'];
    api.setState({ flash: known.includes(e.code) ? e.code : 'error', code: e.code });
  } finally {
    busy.delete(key);
  }
};

const deletePackage = (api, m, pkg) =>
  guard(api, pkg.id, async () => {
    const ops = [
      { op: 'delete', collection: 'packages', recordId: pkg.id, expectedVersion: pkg.version },
      ...m.entries.filter((e) => e.data.packageId === pkg.id).map((e) => ({ op: 'delete', collection: 'entries', recordId: e.id })),
    ];
    for (let i = 0; i < ops.length; i += 50) await api.records.batch(ops.slice(i, i + 50));
  });

const propose = (api, pkg) =>
  guard(api, pkg.id, async () => {
    const d = pkg.data;
    if (unsure.has(pkg.id)) return api.setState({ flash: 'unknown' });
    if (typeof d.monthlyBudget !== 'number') return api.setState({ flash: 'needBudget' });
    const out = await api.propose('create_subscription', {
      name: d.name,
      price: d.monthlyBudget,
      currency: d.currency,
      cycle: { unit: 'month', every: 1 },
    });
    if (out.status === 'unknown') unsure.add(pkg.id);
    api.setState({ flash: out.status === 'confirmed' ? 'created' : out.status });
  });

/** Two fictional packages and four entries in one atomic batch */
const seed = (api, m, today) =>
  guard(api, 'seed', async () => {
    const put = (collection, recordId, data) => ({ op: 'put', collection, recordId, data: clean(data), expectedVersion: 0 });
    const sub = m.subs[0];
    const who = m.people[0];
    const entry = (n, data) => put('entries', `demo-e-${n}`, { currency: m.base, date: today, ...data });
    await api.records.batch([
      put('packages', 'demo-pkg-1', {
        name: 'Fictional family plan',
        status: 'active',
        monthlyBudget: 30,
        currency: m.base,
        subscriptionIds: sub ? [sub.id] : [],
      }),
      put('packages', 'demo-pkg-2', { name: 'Fictional VPS', status: 'paused', currency: m.base, subscriptionIds: [] }),
      entry(1, { packageId: 'demo-pkg-1', kind: 'cost', amount: 30 }),
      entry(2, { packageId: 'demo-pkg-1', kind: 'income', amount: 10, personId: who && who.id }),
      entry(3, { packageId: 'demo-pkg-1', kind: 'income', note: 'Amount not known yet' }),
      entry(4, { packageId: 'demo-pkg-2', kind: 'cost', amount: 6 }),
    ]);
  });

// The host refuses a tree over 4000 nodes, so entries share one row budget and one package at a time shows more
const ROWS = 240;
const card = (m, state, t, pkg) => {
  const d = pkg.data;
  const mine = m.entries.filter((e) => e.data.packageId === pkg.id);
  const shown = state.more === pkg.id ? state.rows : Math.max(1, Math.min(10, Math.floor(ROWS / m.packages.length)));
  const rest = mine.length - shown;
  const { net, unknown } = totals(mine);
  const known = new Set(m.subs.map((s) => s.id));
  const missing = (pkg.danglingRefs || []).length;
  const netVars = Object.fromEntries(net.slice(0, 16).map(([currency, value], i) => [`v${i}`, ui.Money({ value, currency, sign: true })]));
  return ui.Panel(
    {
      key: pkg.id,
      title: d.name,
      aside: [
        ui.Badge({ text: t(`status.${d.status}`), tone: d.status === 'active' ? 'gain' : 'muted' }),
        missing ? ui.Badge({ text: t('missing', { n: missing }), tone: 'loss' }) : null,
      ].filter(Boolean),
    },
    [
      typeof d.monthlyBudget === 'number'
        ? ui.Text({ text: { template: t('budget'), vars: { v: ui.Money({ value: d.monthlyBudget, currency: d.currency }) } }, tone: 'muted' })
        : ui.Text({ text: t('noBudget'), tone: 'muted' }),
      d.note ? ui.Text({ text: String(d.note).slice(0, 500), tone: 'muted' }) : null,
      d.subscriptionIds.some((id) => known.has(id))
        ? ui.Row(
            {},
            d.subscriptionIds.filter((id) => known.has(id)).flatMap((id) => [ui.SubIcon({ id }), ui.SubLink({ id })]),
          )
        : null,
      net.length
        ? ui.Text({
            text: {
              template: `${t('net')} ${Object.keys(netVars)
                .map((k) => `{${k}}`)
                .join(' + ')}`,
              vars: netVars,
            },
          })
        : null,
      unknown ? ui.Text({ text: t('unknown', { n: unknown }), tone: 'warn' }) : null,
      mine.length
        ? ui.Table({
            columns: [{ label: t('date') }, { label: t('entry') }, { label: t('amount'), align: 'end' }, { label: '', align: 'end' }],
            rows: mine.slice(0, shown).map((e) => {
              const x = e.data;
              const label = x.personId ? { template: `${t(`kind.${x.kind}`)} {p}`, vars: { p: ui.PersonName({ id: x.personId }) } } : t(`kind.${x.kind}`);
              return {
                key: e.id,
                cells: [
                  ui.Date({ value: x.date }),
                  ui.Stack({}, [ui.Text({ text: label }), x.note ? ui.Text({ text: x.note, tone: 'muted' }) : null].filter(Boolean)),
                  ui.Money({
                    value: typeof x.amount === 'number' ? x.amount : null,
                    currency: x.currency,
                    tone: x.kind === 'income' ? 'gain' : 'loss',
                  }),
                  ui.ConfirmButton({
                    key: `del-${e.id}`,
                    label: t('delete'),
                    onPress: (_, api) => guard(api, e.id, () => api.records.delete('entries', e.id, { expectedVersion: e.version, hard: true })),
                  }),
                ],
              };
            }),
          })
        : null,
      rest > 0 && shown < ROWS
        ? ui.Button({
            key: `more-${pkg.id}`,
            label: t('more', { n: rest }),
            onPress: (_, api) => api.setState({ more: pkg.id, rows: Math.min(ROWS, shown + 50) }),
          })
        : rest > 0
          ? ui.Text({ text: t('older', { n: rest }), tone: 'muted' })
          : null,
      ui.Row({}, [
        ui.Button({ key: `add-${pkg.id}`, label: t('addEntry'), primary: true, onPress: (_, api) => api.open('entry', { packageId: pkg.id }) }),
        ui.Button({ key: `edit-${pkg.id}`, label: t('edit'), onPress: (_, api) => api.open('package', { id: pkg.id }) }),
        ui.Button({ key: `sub-${pkg.id}`, label: t('propose'), onPress: (_, api) => propose(api, pkg) }),
        ui.ConfirmButton({ key: `rm-${pkg.id}`, label: t('delete'), onPress: (_, api) => deletePackage(api, m, pkg) }),
      ]),
    ],
  );
};

calends.surface('ledger', {
  load,
  init: () => ({ flash: null }),
  render: ({ data, state, ctx, t }) => {
    const m = model(data);
    return ui.Page(
      {
        title: t('title'),
        toolbar: [ui.Button({ key: 'new', label: t('newPackage'), primary: true, onPress: (_, api) => api.open('package', {}) })],
      },
      [
        state.flash
          ? ui.Notice({
              text: state.flash === 'error' ? t('flash.error', { c: state.code }) : t(`flash.${state.flash}`),
              tone: state.flash === 'created' ? 'gain' : 'warn',
            })
          : null,
        ...(m.packages.length
          ? m.packages.map((pkg) => card(m, state, t, pkg))
          : [ui.Empty({ title: t('empty'), kind: 'wallet' }), ui.Button({ key: 'seed', label: t('seed'), onPress: (_, api) => seed(api, m, ctx.today) })]),
      ],
    );
  },
});

let t0 = (key) => key;
const saveFailure = (e) => t0(e.code === 'write_conflict' ? 'flash.write_conflict' : 'flash.error', { c: e.code });

const savePackage = async ({ values }, api, m, pkg) => {
  const errors = {};
  const name = String(values.name || '').trim();
  const currency = String(values.currency || m.base).toUpperCase();
  if (!name) errors.name = t0('error.name');
  if (values.budget !== undefined && !(values.budget >= 0)) errors.budget = t0('error.amount');
  if (!/^[A-Z]{3}$/.test(currency)) errors.currency = t0('error.currency');
  if (Object.keys(errors).length) return api.setState({ errors });
  const key = pkg ? pkg.id : 'new';
  if (busy.has(key)) return;
  busy.add(key);
  try {
    // Fields this form does not edit stay as they were
    const data = clean(
      Object.assign({}, pkg && pkg.data, { name, currency, status: values.status, subscriptionIds: values.subs || [], monthlyBudget: values.budget }),
    );
    await api.records.put('packages', pkg ? pkg.id : newId('p'), data, pkg ? pkg.version : 0);
    api.close();
  } catch (e) {
    api.setState({ errors: { _: saveFailure(e) } });
  } finally {
    busy.delete(key);
  }
};

calends.surface('package', {
  load,
  init: () => ({ errors: {} }),
  render: ({ data, state, ctx, form, t }) => {
    t0 = t;
    const m = model(data);
    const pkg = ctx.params.id ? m.packages.find((p) => p.id === ctx.params.id) : undefined;
    const d = pkg && pkg.data;
    const { values } = form(
      'package',
      d
        ? { name: d.name, budget: d.monthlyBudget, currency: d.currency, status: d.status, subs: d.subscriptionIds }
        : { status: 'active', currency: m.base, subs: [] },
    );
    return ui.Sheet(
      {
        title: t(pkg ? 'edit' : 'newPackage'),
        submit: { form: 'package', label: t('save') },
        foot: [ui.Button({ key: 'cancel', label: t('cancel'), onPress: (_, api) => api.close() })],
      },
      [
        ui.Form({ id: 'package', errors: state.errors, onSubmit: (p, api) => savePackage(p, api, m, pkg) }, [
          ui.Group({}, [
            ui.TextField({ name: 'name', label: t('name') }),
            ui.MoneyField({ name: 'budget', label: t('monthlyBudget'), currency: values.currency || m.base }),
            ui.CurrencyField({ name: 'currency', label: t('currency') }),
            ui.ChipsField({
              name: 'status',
              label: t('statusLabel'),
              options: ['active', 'paused', 'ended'].map((value) => ({ value, label: t(`status.${value}`) })),
            }),
          ]),
          ui.Text({ text: t('linked'), tone: 'muted' }),
          m.subs.length
            ? ui.CheckList({
                name: 'subs',
                items: m.subs.slice(0, 500).map((s) => ({
                  key: s.id,
                  value: s.id,
                  icon: ui.SubIcon({ id: s.id }),
                  label: { template: '{n}', vars: { n: ui.SubName({ id: s.id }) } },
                })),
              })
            : ui.Notice({ text: t('noSubs'), tone: 'muted' }),
        ]),
      ],
    );
  },
});

const saveEntry = async ({ values }, api, pkg) => {
  const errors = {};
  if (!values.date) errors.date = t0('error.date');
  if (values.amount !== undefined && !(values.amount >= 0)) errors.amount = t0('error.amount');
  if (Object.keys(errors).length) return api.setState({ errors });
  const key = `entry:${pkg.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const data = clean({
      packageId: pkg.id,
      kind: values.kind,
      date: values.date,
      currency: pkg.data.currency,
      amount: values.amount,
      personId: values.person,
      note:
        String(values.note || '')
          .trim()
          .slice(0, 200) || undefined,
    });
    await api.records.put('entries', newId('e'), data, 0);
    api.close();
  } catch (e) {
    api.setState({ errors: { _: saveFailure(e) } });
  } finally {
    busy.delete(key);
  }
};

calends.surface('entry', {
  load,
  init: () => ({ errors: {} }),
  render: ({ data, state, ctx, form, t }) => {
    t0 = t;
    const m = model(data);
    const pkg = m.packages.find((p) => p.id === ctx.params.packageId);
    if (!pkg) return ui.Sheet({}, [ui.Empty({ title: t('gone'), kind: 'wallet' })]);
    form('entry', { kind: 'cost', date: ctx.today });
    return ui.Sheet(
      {
        title: t('addEntry'),
        submit: { form: 'entry', label: t('save') },
        foot: [ui.Button({ key: 'cancel', label: t('cancel'), onPress: (_, api) => api.close() })],
      },
      [
        ui.Form({ id: 'entry', errors: state.errors, onSubmit: (p, api) => saveEntry(p, api, pkg) }, [
          ui.Group({ title: pkg.data.name }, [
            ui.ChipsField({ name: 'kind', label: t('entry'), options: ['cost', 'income'].map((value) => ({ value, label: t(`kind.${value}`) })) }),
            ui.DateField({ name: 'date', label: t('date') }),
            ui.MoneyField({ name: 'amount', label: t('amount'), currency: pkg.data.currency }),
            m.people.length ? ui.PersonPicker({ name: 'person', label: t('person') }) : null,
            ui.TextField({ name: 'note', label: t('note') }),
          ]),
        ]),
      ],
    );
  },
});
