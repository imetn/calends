// Component gallery: every node of the native UI protocol, for authors and for checking the look by eye.
// Content is made up. Entity nodes use whatever ids the granted projection returns; nothing is written.
const today = (ctx) => ctx.today;
const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

const load = async () => {
  const data = await calends.getData();
  return {
    subs: (data.subscriptions || []).slice(0, 5).map((s) => s.id),
    people: (data.people || []).slice(0, 7).map((p) => ({ id: p.id, name: p.name })),
  };
};

const sample = (data, t) => ({
  sub: data.subs[0] || 'sample-missing',
  person: data.people[0] || { name: t('person') },
  people: data.people.length ? data.people : ['A', 'B', 'C'].map((k) => ({ name: `${t('person')} ${k}` })),
});

const textNodes = (data, ctx, t) => {
  const { sub } = sample(data, t);
  return ui.Panel({ title: t('text') }, [
    ui.Text({ text: { template: t('sentence'), vars: { name: ui.SubName({ id: sub }), date: ui.Date({ value: today(ctx) }) } } }),
    ui.Row(
      {},
      ['default', 'muted', 'gain', 'loss', 'warn', 'stop', 'done'].map((tone) => ui.Text({ text: tone, tone })),
    ),
    ui.Row(
      {},
      ['default', 'gain', 'loss', 'warn'].map((tone) => ui.Badge({ text: tone, tone })),
    ),
    ui.Hint({ title: t('hintTitle'), text: t('hint') }),
    ui.Row({}, [
      ui.Money({ value: 128.5, currency: 'CNY' }),
      ui.Money({ value: -20, currency: 'USD', sign: true }),
      ui.Money({ value: 30, currency: 'EUR', approx: true, incomplete: true }),
      ui.Money({ value: null, currency: 'CNY' }),
      ui.Money({
        parts: [
          { value: 10, currency: 'USD' },
          { value: 68, currency: 'CNY' },
        ],
        approx: true,
      }),
    ]),
    ui.Row({}, [ui.Date({ value: today(ctx), style: 'full' }), ui.Date({ value: today(ctx), style: 'month' }), ui.Date({ value: null })]),
  ]);
};

const entityNodes = (data, t) => {
  const { sub, person, people } = sample(data, t);
  return ui.Panel({ title: t('entities') }, [
    ui.Row({}, [ui.SubIcon({ id: sub }), ui.SubName({ id: sub }), ui.SubLink({ id: sub, text: t('openDetail') })]),
    ui.Row(
      {},
      [1, 2, 3, 4, 5].map((n) => ui.SubIcons({ ids: Array.from({ length: n }, (_, i) => data.subs[i] || `sample-${i}`) })),
    ),
    ui.Row({}, [ui.PersonAvatar(person), ui.PersonName(person), ui.PersonAvatars({ people })]),
    ui.Row({}, [ui.SubIcon({ id: 'sample-missing' }), ui.SubName({ id: 'sample-missing' })]),
  ]);
};

const dataNodes = (data, state, ctx, t) => {
  const { sub, person, people } = sample(data, t);
  const now = today(ctx);
  return ui.Stack({}, [
    ui.Metrics({
      items: [
        { label: t('total'), value: { template: '{v}', vars: { v: ui.Money({ value: 1280, currency: 'CNY' }) } }, note: t('note') },
        { label: t('pending'), value: '3', tone: 'warn' },
        { label: t('received'), value: '12', tone: 'gain' },
      ],
    }),
    ui.Table({
      columns: [{ label: t('name') }, { label: t('date') }, { label: t('amount'), align: 'end' }],
      rows: [
        { key: 'year', heading: now.slice(0, 4) },
        {
          key: 'a',
          cells: [ui.Text({ text: t('rowA') }), ui.Date({ value: now }), ui.Money({ value: 45, currency: 'CNY' })],
          onPress: (_, api) => api.setState({ picked: 'a' }),
        },
        { key: 'b', cells: [ui.PersonName(person), ui.Date({ value: shift(now, -30) }), ui.Money({ value: null, currency: 'CNY' })] },
      ],
    }),
    ui.EntityCard(
      {
        key: 'card',
        title: t('cardTitle'),
        icon: ui.SubIcons({ ids: data.subs.slice(0, 3) }),
        badge: ui.Badge({ text: t('badge'), tone: 'warn' }),
        meta: t('cardMeta'),
        footer: [ui.PersonAvatars({ people }), ui.Money({ value: 68, currency: 'CNY' })],
        onPress: (_, api) => api.setState({ picked: 'card' }),
      },
      [ui.Text({ text: state.picked ? `${t('picked')} ${state.picked}` : t('cardBody') })],
    ),
    ui.Timeline({
      window: { start: shift(now, -365), end: shift(now, 180) },
      columns: [t('name'), t('amount'), t('status')],
      pan: true,
      rows: [
        { key: 'g', kind: 'group', name: [ui.Text({ text: t('group') })] },
        { key: 'auto', kind: 'item', name: [ui.SubName({ id: sub })], track: { subscriptionId: sub } },
        {
          key: 'manual',
          kind: 'child',
          name: [ui.PersonName(person)],
          meta: [ui.Money({ value: 15, currency: 'CNY' })],
          status: [ui.Text({ text: t('pending'), tone: 'warn' })],
          action: ui.Button({ key: 'collect', label: t('press'), onPress: (_, api) => api.setState({ picked: 'manual' }) }),
          track: {
            segments: [
              { from: shift(now, -120), until: shift(now, -91), kind: 'paid', tip: t('received') },
              { from: shift(now, -90), until: shift(now, -61), kind: 'waived' },
              { from: shift(now, -60), until: shift(now, -31), kind: 'unused' },
              { from: shift(now, -30), until: shift(now, -1), kind: 'due', tip: t('pending') },
              { from: now, until: shift(now, 29), kind: 'future' },
              { from: shift(now, -300), until: shift(now, -121), kind: 'owner' },
            ],
          },
        },
        { key: 'exempt', kind: 'item', name: [ui.Text({ text: t('rowA') })], track: { state: 'exempt' } },
        { key: 'vacant', kind: 'vacant', name: [ui.Text({ text: t('vacant') })], track: { state: 'vacant' } },
      ],
    }),
    ui.Timeline({
      compact: true,
      window: { start: shift(now, -90), end: shift(now, 90) },
      rows: [{ key: 'thumb', kind: 'item', name: [ui.SubName({ id: sub })], track: { subscriptionId: sub } }],
    }),
    ui.MonthGrid({
      month: state.month || now.slice(0, 7),
      selected: state.day || now,
      days: [{ date: now, lines: [ui.Money({ value: 45, currency: 'CNY', tone: 'gain' }), ui.Text({ text: t('pending'), tone: 'warn' })] }],
      onSelect: ({ date }, api) => api.setState({ day: date }),
      onMonthChange: ({ month, date }, api) => api.setState(date ? { month, day: date } : { month }),
    }),
  ]);
};

const actionNodes = (state, t) => {
  const pick = (value) => (_, api) => api.setState({ picked: value });
  return ui.Panel({ title: t('actions'), aside: [ui.IconButton({ key: 'icon', icon: 'sliders', label: t('press'), onPress: pick('icon') })] }, [
    ui.Row({}, [
      ui.Button({ key: 'primary', label: t('press'), primary: true, onPress: pick('button') }),
      ui.ConfirmButton({ key: 'confirm', label: t('remove'), onPress: pick('confirm') }),
      ui.Menu({
        label: t('menu'),
        items: [
          { key: 'one', label: t('rowA'), onPress: pick('one') },
          { key: 'two', label: t('rowB'), onPress: pick('two') },
        ],
      }),
    ]),
    ui.Seg({
      value: state.seg || 'a',
      options: [
        { value: 'a', label: t('rowA') },
        { value: 'b', label: t('rowB') },
      ],
      onChange: ({ value }, api) => api.setState({ seg: value }),
    }),
    ui.Tabs({
      tabs: [
        { value: 'a', label: t('rowA'), children: [ui.Text({ text: t('tabA') })] },
        { value: 'b', label: t('rowB'), children: [ui.Text({ text: t('tabB') })] },
      ],
    }),
    ui.Notice({ text: state.picked ? `${t('picked')} ${state.picked}` : t('notice'), tone: 'muted' }),
    ui.Empty({ title: t('emptyTitle'), body: t('emptyBody'), kind: 'search' }),
  ]);
};

const formNodes = (data, form, ctx, t) => {
  const { sub } = sample(data, t);
  const options = [
    { value: 'a', label: t('rowA') },
    { value: 'b', label: t('rowB') },
  ];
  form('sample', { date: today(ctx), option: 'a', chips: ['a'], one: 'b', on: true, count: 2 });
  return ui.Form({ id: 'sample', onSubmit: (_, api) => api.close() }, [
    ui.TextField({ name: 'title', label: t('name'), placeholder: t('rowA') }),
    ui.NoteField({ name: 'memo', label: t('note') }),
    ui.NumberField({ name: 'quantity', label: t('quantity') }),
    ui.MoneyField({ name: 'amount', label: t('amount'), currency: 'CNY', placeholder: 45 }),
    ui.DateField({ name: 'date', label: t('date') }),
    ui.CurrencyField({ name: 'currency', label: t('currency') }),
    ui.SelectField({ name: 'option', label: t('select'), options }),
    ui.ToggleField({ name: 'on', label: t('toggle') }),
    ui.StepperField({ name: 'count', label: t('stepper'), min: 1, max: 12 }),
    ui.ChipsField({ name: 'chips', label: t('chips'), options, multiple: true }),
    ui.ChipsField({ name: 'one', label: t('chipsOne'), options }),
    ui.SubPicker({ name: 'subscription', label: t('subscription') }),
    ui.PersonPicker({ name: 'person', label: t('person') }),
    ui.CheckList({
      name: 'rows',
      items: [
        {
          key: 'x',
          value: 'x',
          icon: ui.SubIcon({ id: sub }),
          label: { template: '{name}', vars: { name: ui.SubName({ id: sub }) } },
          sub: t('rowA'),
          trailing: ui.MoneyField({ name: 'amounts', item: sub, currency: 'CNY', placeholder: 45 }),
        },
      ],
    }),
  ]);
};

calends.surface('gallery', {
  load,
  render: ({ data, state, ctx, t }) =>
    ui.Page({ title: t('title'), toolbar: [ui.Button({ key: 'open', label: t('openForm'), onPress: (_, api) => api.open('form', {}) })] }, [
      textNodes(data, ctx, t),
      ui.Grid({}, [entityNodes(data, t), actionNodes(state, t)]),
      ui.Group({ title: t('group'), foot: t('note') }, [ui.Cell({ label: t('name'), sub: t('rowA') }, [ui.Text({ text: t('rowB') })])]),
      dataNodes(data, state, ctx, t),
    ]),
});

calends.surface('form', {
  load,
  render: ({ data, form, ctx, t }) => ui.Sheet({ title: t('openForm'), submit: { form: 'sample', label: t('done') } }, [formNodes(data, form, ctx, t)]),
});

const block = {
  load: async ({ params }) => ({ ...(await load()), params }),
  render: ({ data, ctx, t }) =>
    ui.Panel({ title: t('title') }, [
      data.params.subscriptionId
        ? ui.Row({}, [ui.SubIcon({ id: data.params.subscriptionId }), ui.SubName({ id: data.params.subscriptionId })])
        : ui.PersonName({ id: data.params.personId }),
      ui.Date({ value: today(ctx), style: 'full' }),
    ]),
};
calends.surface('subscription', block);
calends.surface('person', block);
