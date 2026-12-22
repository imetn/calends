// Carpool Calendar: a month view of payments received and due across the plans I organize.
// Runs inside the host sandbox Worker; the host draws everything from the node tree returned here.

const pad = (n) => String(n).padStart(2, '0');
/** Adds whole months and clamps to the last day (Jan 31 + 1 month = Feb 28/29) */
const addMonths = (d, n) => {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  const x = new Date(Date.UTC(y, m - 1 + n, Math.min(day, last)));
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};
const monthOf = (d) => d.slice(0, 7);
const monthEnd = (m) => addMonths(`${m}-01`, 0).slice(0, 8) + pad(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate());
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

const load = () => calends.getData();

const model = (data) => {
  const base = (data.overview && data.overview.baseCurrency) || (data.fx && data.fx.base) || 'USD';
  const owned = new Set((data.shares || []).filter((s) => s.role === 'owner').map((s) => s.subscriptionId));
  return { base, cols: (data.shareCollections || []).filter((c) => owned.has(c.subscriptionId)) };
};

/** Everything on the calendar: receipts, the next due period of each member and its projected repeats */
const items = (cols, today, until) => {
  const out = [];
  for (const c of cols) {
    const who = { subId: c.subscriptionId, memberId: c.memberId, name: c.name, personId: c.personId };
    for (const r of c.receipts || [])
      out.push(
        Object.assign(
          { key: `r-${c.subscriptionId}-${r.id}`, kind: 'paid', date: r.date, amount: r.amount, currency: r.currency, hasFile: r.hasFile, receiptId: r.id },
          who,
        ),
      );
    if (c.status === 'left' || c.status === 'exempt' || !c.dueFor) continue;
    const owed = c.status === 'owed';
    const state = c.dueFor < today && owed ? 'overdue' : c.dueFor === today ? 'today' : 'upcoming';
    out.push(
      Object.assign(
        {
          key: `d-${c.subscriptionId}-${c.memberId}`,
          kind: 'due',
          date: c.dueFor,
          amount: owed ? c.pendingAmount : c.fee,
          currency: owed ? c.currency : c.feeCurrency || c.currency,
          actionable: true,
          state,
        },
        who,
      ),
    );
    if (!(c.billEvery > 0) || c.fee === null || c.fee === undefined) continue;
    for (let i = 1; i <= 36; i++) {
      const d = addMonths(c.dueFor, c.billEvery * i);
      if (d > until || (c.left && d > c.left)) break;
      // Periods up to today are already inside the member's pending amount: only project future ones
      if (d <= today) continue;
      out.push(
        Object.assign(
          {
            key: `p-${c.subscriptionId}-${c.memberId}-${d}`,
            kind: 'due',
            date: d,
            amount: c.fee,
            currency: c.feeCurrency || c.currency,
            state: 'upcoming',
          },
          who,
        ),
      );
    }
  }
  return out;
};

const byCurrency = (list) => {
  const sums = new Map();
  for (const x of list) if (x.amount !== null && x.amount !== undefined) sums.set(x.currency, (sums.get(x.currency) || 0) + x.amount);
  return [...sums];
};
const parts = (list) => list.map((x) => ({ value: x.amount === undefined ? null : x.amount, currency: x.currency }));

/** A total as one label: converted by the host, or the original amounts side by side */
const total = (m, state, list) => {
  if (!list.length) return { template: '{v}', vars: { v: ui.Money({ value: 0, currency: m.base }) } };
  if (state.convert) return { template: '{v}', vars: { v: ui.Money({ parts: parts(list) }) } };
  const sums = byCurrency(list).slice(0, 16);
  if (!sums.length) return '—';
  const unknown = list.some((x) => x.amount === null);
  return {
    template: sums.map((_, i) => `{v${i}}`).join(' + '),
    vars: Object.fromEntries(sums.map(([currency, value], i) => [`v${i}`, ui.Money({ value, currency, incomplete: unknown && i === 0 })])),
  };
};
const amountOf = (m, state, x) =>
  state.convert ? ui.Money({ parts: parts([x]) }) : ui.Money({ value: x.amount === undefined ? null : x.amount, currency: x.currency });

/** One line per kind and day; several currencies without conversion become a count */
const dayLine = (state, t, list, tone) => {
  if (state.convert) return ui.Money({ parts: parts(list), tone });
  const sums = byCurrency(list);
  if (sums.length === 1 && list.every((x) => x.amount !== null)) return ui.Money({ value: sums[0][1], currency: sums[0][0], tone });
  return ui.Text({ text: t('count', { n: list.length }), tone });
};

/** Today when it has something, else the latest past day, the first day of the month with anything, or the whole month */
const defaultSelection = (list, month, today) => {
  const dates = list
    .filter((x) => monthOf(x.date) === month)
    .map((x) => x.date)
    .sort();
  if (monthOf(today) === month && dates.includes(today)) return today;
  const past = dates.filter((d) => d <= today);
  if (past.length) return past[past.length - 1];
  if (dates.length) return dates[0];
  return monthOf(today) === month ? today : 'all';
};

const busy = new Set();
/** Collections whose outcome never came back: not offered again, they may already be booked */
const unsure = new Set();
const attach = async (api, targets) => {
  try {
    const out = await api.attachReceiptFiles(targets);
    if (out.attached > 0) api.setState({ flash: 'attached', targets: null });
  } catch {
    api.setState({ flash: 'attachFailed' });
  }
};
const record = async (api, x, today) => {
  // A booked period moves the due date, which makes this a new key
  const key = `${x.key}:${x.date}`;
  if (unsure.has(key)) return api.setState({ flash: 'unknown', targets: null });
  if (busy.has(x.key)) return;
  busy.add(x.key);
  try {
    const out = await api.propose('record_receivable', { subscription: x.subId, member: x.memberId, count: 1, date: today });
    if (out.status === 'unknown') unsure.add(key);
    if (out.status !== 'confirmed') return api.setState({ flash: out.status, targets: null });
    const hit = out.results.find((r) => r.receiptId && r.date);
    api.setState({
      flash: 'recorded',
      sel: today,
      month: monthOf(today),
      targets: hit ? [{ subId: hit.subscriptionId, date: hit.date, receiptId: hit.receiptId }] : null,
    });
  } catch (e) {
    api.setState({ flash: 'error', code: e.code, targets: null });
  } finally {
    busy.delete(x.key);
  }
};

const who = (x) => ({ template: '{p}', vars: { p: ui.PersonName(x.personId ? { id: x.personId, name: x.name } : { name: x.name }) } });

const row = (m, state, t, today, x, dated) => {
  const extra = [ui.SubLink({ id: x.subId }), dated ? ui.Date({ value: x.date }) : null, amountOf(m, state, x)];
  if (x.kind === 'paid') {
    if (x.hasFile === true) extra.push(ui.Badge({ text: t('hasFile'), tone: 'gain' }));
    else if (x.hasFile === false)
      extra.push(
        ui.Button({
          key: `a-${x.key}`,
          label: t('addFile'),
          onPress: (_, api) => attach(api, [{ subId: x.subId, date: x.date, receiptId: x.receiptId }]),
        }),
      );
  } else {
    extra.push(
      x.state === 'overdue'
        ? ui.Badge({ text: t('overdue', { n: daysBetween(x.date, today) }), tone: 'loss' })
        : ui.Badge({ text: t(x.state === 'today' ? 'dueToday' : 'upcoming'), tone: x.state === 'today' ? 'warn' : 'muted' }),
    );
    if (x.actionable) extra.push(ui.Button({ key: `b-${x.key}`, label: t('record'), primary: true, onPress: (_, api) => record(api, x, today) }));
  }
  return ui.Cell({ key: x.key, label: who(x) }, extra.filter(Boolean));
};

calends.surface('calendar', {
  load,
  init: ({ today }) => ({ month: monthOf(today), sel: null, convert: false }),
  render: ({ data, state, ctx, t }) => {
    const m = model(data);
    const today = ctx.today;
    const month = state.month;
    const end = monthEnd(month);
    const all = items(m.cols, today, end > today ? end : today);
    const inMonth = all.filter((x) => monthOf(x.date) === month);
    const current = month === monthOf(today);
    // The current month also counts what is still overdue from earlier months
    const carried = current ? all.filter((x) => x.kind === 'due' && x.state === 'overdue' && x.date < `${month}-01`) : [];
    const paid = inMonth.filter((x) => x.kind === 'paid');
    const due = inMonth.filter((x) => x.kind === 'due').concat(carried);
    const sel = state.sel && (state.sel === 'all' || monthOf(state.sel) === month) ? state.sel : defaultSelection(all, month, today);
    const isAll = sel === 'all';

    const days = new Map();
    for (const x of inMonth) days.set(x.date, (days.get(x.date) || []).concat(x));
    const list = isAll ? inMonth.concat(carried) : inMonth.filter((x) => x.date === sel);
    const shownPaid = list.filter((x) => x.kind === 'paid').sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
    const shownDue = list.filter((x) => x.kind === 'due').sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    const knowFiles = paid.every((x) => typeof x.hasFile === 'boolean');

    const flash = state.flash
      ? ui.Notice({
          text: state.flash === 'error' ? t('errSubmit', { c: state.code }) : t(state.flash),
          tone: state.flash === 'recorded' || state.flash === 'attached' ? 'gain' : 'warn',
        })
      : null;
    return ui.Stack({}, [
      ui.Seg({
        value: state.convert ? 'base' : 'orig',
        options: [
          { value: 'orig', label: t('orig') },
          { value: 'base', label: t('base', { c: m.base }) },
        ],
        onChange: ({ value }, api) => api.setState({ convert: value === 'base' }),
      }),
      flash,
      state.targets ? ui.Button({ key: 'attach', label: t('addFile'), primary: true, onPress: (_, api) => attach(api, state.targets) }) : null,
      ui.Metrics({
        items: [
          { label: t('received'), value: total(m, state, paid), note: t('countPaid', { n: paid.length }), tone: 'gain' },
          {
            label: t('due'),
            value: total(m, state, due),
            note: t(due.some((x) => x.amount === null) ? 'countUnknown' : 'countDue', { n: due.length }),
            tone: due.some((x) => x.state === 'overdue') ? 'loss' : due.length ? 'warn' : 'default',
          },
          {
            label: t('files'),
            value: knowFiles ? `${paid.filter((x) => x.hasFile === true).length} / ${paid.length}` : '—',
            ...(knowFiles ? {} : { note: t('filesUnknown') }),
          },
        ],
      }),
      ui.MonthGrid({
        month,
        selected: isAll ? undefined : sel,
        days: [...days].map(([date, of]) => {
          const p = of.filter((x) => x.kind === 'paid');
          const d = of.filter((x) => x.kind === 'due');
          return {
            date,
            lines: [
              p.length ? dayLine(state, t, p, 'gain') : null,
              d.length ? dayLine(state, t, d, d.some((x) => x.state === 'overdue') ? 'loss' : 'warn') : null,
            ].filter(Boolean),
          };
        }),
        onSelect: ({ date }, api) => api.setState({ sel: date }),
        onMonthChange: ({ month: next, date }, api) => api.setState({ month: next, sel: date || null, flash: null, targets: null }),
      }),
      !m.cols.length
        ? ui.Empty({ title: t('noShares'), kind: 'calendar' })
        : ui.Panel(
            {
              title: isAll
                ? { template: '{d}', vars: { d: ui.Date({ value: `${month}-01`, style: 'month' }) } }
                : { template: '{d}', vars: { d: ui.Date({ value: sel, style: 'full' }) } },
              aside: [
                ui.Button({
                  key: 'all',
                  label: t('allMonth'),
                  primary: isAll,
                  onPress: (_, api) => api.setState({ sel: isAll ? null : 'all' }),
                }),
              ],
            },
            [
              !list.length ? ui.Notice({ text: t(isAll ? 'nothingMonth' : 'nothing'), tone: 'muted' }) : null,
              shownPaid.length
                ? ui.Group(
                    { title: t('paidGroup') },
                    shownPaid.map((x) => row(m, state, t, today, x, isAll)),
                  )
                : null,
              shownDue.length
                ? ui.Group(
                    { title: t('dueGroup') },
                    shownDue.map((x) => row(m, state, t, today, x, isAll)),
                  )
                : null,
            ],
          ),
    ]);
  },
});
