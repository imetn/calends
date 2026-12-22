// 轻量事件往返：一个计数按钮
calends.surface('ping', {
  init: () => ({ n: 0 }),
  render({ state, form }) {
    const f = form('note', { note: '' });
    return ui.Stack({}, [
      ui.Text({ text: '计数 ' + state.n }),
      ui.Button({ key: 'inc', label: '加一', onPress: (_, api) => api.setState({ n: state.n + 1 }) }),
      // 失控行为：宿主应在 2 秒内停掉它，其余界面照常可用
      ui.Button({
        key: 'loop',
        label: '死循环',
        onPress: () => {
          for (;;);
        },
      }),
      ui.Button({
        key: 'flood',
        label: '消息洪水',
        onPress: () => {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker 的 postMessage 没有目标来源
          for (let i = 0; i < 100000; i++) self.postMessage({ type: 'ack', iid: 'x', eid: 'e' + i });
        },
      }),
      ui.Form({ id: 'note' }, [f.values.note ? ui.Notice({ text: '收到 ' + f.values.note }) : null, ui.TextField({ name: 'note', label: '备注' })]),
    ]);
  },
});
calends.card('spin', () => ({ kind: 'metric', title: 'spin', value: String(Date.now() % 1000) }));
