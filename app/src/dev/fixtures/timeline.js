// 虚构时间线：按成员与按订阅两个视角，合计约 1200 个节点。刷新一次就改每一行的文字，作为最坏情况。
calends.surface('timeline', {
  async load({ params }) {
    return await calends.records.get('timelines', params.id);
  },
  init: () => ({ round: 0 }),
  render({ data, state }) {
    const d = data.data;
    const round = state.round;
    const row = (view, i) => {
      const key = view + ':' + i;
      const start = d.days[(i * 3) % 20];
      return {
        key,
        kind: 'item',
        name: [view === 'member' ? ui.PersonName({ name: '成员 ' + (i + 1) }) : ui.SubName({ id: d.subscriptionIds[i % d.subscriptionIds.length] })],
        meta: [ui.Text({ text: '第 ' + (round + 1) + ' 轮', tone: 'muted' })],
        status: [ui.Money({ value: 10 + ((i + round) % 40), currency: d.currency })],
        track: { segments: [{ from: start, until: d.days[((i * 3) % 20) + 12], kind: (i + round) % 5 === 0 ? 'due' : 'paid' }] },
      };
    };
    const view = (name, count) =>
      ui.Timeline({
        window: d.window,
        pan: true,
        columns: [name === 'member' ? '成员' : '订阅', '周期', '金额'],
        rows: Array.from({ length: count }, (_, i) => row(name, i)),
      });
    return ui.Page({ title: '时间线', toolbar: [ui.Button({ key: 'bump', label: '改动全部行', onPress: (_, api) => api.setState({ round: round + 1 }) })] }, [
      ui.Metrics({ items: [{ label: '轮次', value: String(round + 1) }] }),
      ui.Tabs({
        tabs: [
          { value: 'member', label: '按成员', children: [view('member', d.rows)] },
          { value: 'sub', label: '按订阅', children: [view('sub', d.rows)] },
        ],
      }),
    ]);
  },
});
