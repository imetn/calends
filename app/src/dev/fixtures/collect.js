// 虚构收款表单：方案第 4 节的示例原样放在下面，只在后面补它用到的 plan 函数。同一个文件也注册一张卡片。
calends.card('collect', () => ({ kind: 'metric', title: 'collect', value: '1' }));

// prettier-ignore
calends.surface('collect', {
  async load({ params }) { return { bundle: await calends.records.get('bundles', params.id) }; },
  render({ data, form, ctx, t }) {
    const b = data.bundle.data;
    const f = form('collect', { total: b.defaultFee, date: ctx.today, picked: b.subscriptionIds, amounts: {} });
    const parts = plan(b, f.values);                 // 插件自己的纯函数
    return ui.Sheet({ title: t('collect.title'), submit: { form: 'collect', label: t('confirm') } }, [
      ui.Form({
        id: 'collect',
        errors: parts.errors,
        async onSubmit({ values }, api) {            // 提交时的完整快照，不用上面的 f.values
          const r = await api.proposeBatch(plan(b, values).steps);
          if (r.status === 'confirmed') api.close(r);  // 整个结果交回，打开者能看到 synced
        },
      }, [
        ui.MoneyField({ name: 'total', label: t('total'), currency: b.currency }),
        ui.DateField({ name: 'date', label: t('date') }),
        ui.CheckList({ name: 'picked', items: parts.rows.map((r) => ({
          key: r.id, value: r.id, icon: ui.SubIcon({ id: r.id }),
          label: { template: '{name}', vars: { name: ui.SubName({ id: r.id }) } },
          trailing: ui.MoneyField({ name: 'amounts', item: r.id, currency: b.currency, placeholder: r.auto }) })) }),
      ]),
    ]);
  },
});

// 按分计算：手填的行照填，其余勾选行均分剩下的钱，除不尽的分给前几行
function plan(bundle, values) {
  const picked = values.picked || [];
  const manual = values.amounts || {};
  const cents = (n) => Math.round(n * 100);
  const hand = picked.filter((id) => typeof manual[id] === 'number');
  const auto = picked.filter((id) => typeof manual[id] !== 'number');
  const total = typeof values.total === 'number' ? cents(values.total) : null;
  const rest = total === null ? null : total - hand.reduce((sum, id) => sum + cents(manual[id]), 0);
  const share = new Map();
  if (rest !== null && rest >= 0 && auto.length) {
    const each = Math.floor(rest / auto.length);
    auto.forEach((id, i) => share.set(id, (each + (i < rest - each * auto.length ? 1 : 0)) / 100));
  }
  const rows = bundle.subscriptionIds.map((id) => ({ id, auto: share.has(id) ? share.get(id) : null }));
  const errors = {};
  if (total === null) errors.total = '请填写合计';
  else if (rest < 0) errors._ = '逐行金额超过了合计';
  else if (!auto.length && rest > 0) errors._ = '逐行金额之和小于合计';
  if (!picked.length) errors.picked = '至少选一项';
  const steps = picked.map((id) => ({
    action: 'record_receivable',
    args: { subscriptionId: id, amount: typeof manual[id] === 'number' ? manual[id] : share.get(id), date: values.date },
  }));
  return { rows, errors, steps };
}
