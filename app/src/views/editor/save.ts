import type { Subscription } from '../../../../shared/types.ts';
import { currentPhase, preserveRenewalHistory } from '../../../../shared/billing.ts';
import { sameRoute } from '../../../../shared/payment-chain.ts';
import { changePaymentRoute, changePrice, replacePaymentRoute, syncPhase, toEditForm } from '../../../../shared/phases.ts';
import { applyStopForm, type StopForm } from '../../../../shared/stop-form.ts';
import { mergeEdits } from '../../../../shared/ledger-edit.ts';

/**
 * 编辑表单里做了一次历程操作（调价、换套餐、改日期）后重建的表单。toEditForm 按已保存的换卡历史取支付方式，
 * 用户刚选、还没保存的不在里面，要接着带上；操作后当前方案换成了另一段时，用那一段自己的
 */
export function rebuildEditForm(prev: Subscription, next: Subscription, today: string, samePhase = false): Subscription {
  const form = toEditForm(next, today);
  const picked = { methodId: prev.methodId, viaMethodId: prev.viaMethodId, fundingMethodId: prev.fundingMethodId };
  if (sameRoute(picked, toEditForm(prev, today))) return form;
  return samePhase || currentPhase(next, today).start === currentPhase(prev, today).start ? { ...form, ...picked } : form;
}

export function prepareEditorSave(
  sub: Subscription,
  f: Subscription,
  today: string,
  isNew: boolean,
  basePrice: number,
  stop?: StopForm,
  subs?: readonly Subscription[],
  routeChange?: { mode: 'from' | 'replace'; from: string },
): Subscription {
  let out: Subscription = { ...f, name: f.name.trim(), account: f.account?.trim() || undefined };
  if (!isNew) out = preserveRenewalHistory(sub, out, today);
  const orig = isNew ? undefined : toEditForm(sub, today);
  const routeChanged =
    !isNew &&
    !!orig &&
    !sameRoute(
      { methodId: orig.methodId, viaMethodId: orig.viaMethodId, fundingMethodId: orig.fundingMethodId },
      { methodId: out.methodId, viaMethodId: out.viaMethodId, fundingMethodId: out.fundingMethodId },
    );
  const keepRouteFrom = routeChanged && routeChange?.mode === 'from' ? routeChange.from : undefined;
  if (routeChanged && orig) {
    // 先保留旧路由同步价格与其他字段，再按模式写路由：from 模式保留历史归属，replace 模式同步覆写 paymentHistory 当前节点
    const nextRoute = { methodId: out.methodId, viaMethodId: out.viaMethodId, fundingMethodId: out.fundingMethodId };
    const withOldRoute = { ...out, methodId: orig.methodId, viaMethodId: orig.viaMethodId, fundingMethodId: orig.fundingMethodId };
    if (basePrice !== withOldRoute.price) out = changePrice(syncPhase({ ...withOldRoute, price: basePrice }, today), today, withOldRoute.price);
    else out = syncPhase(withOldRoute, today);
    out = keepRouteFrom ? changePaymentRoute(out, keepRouteFrom, nextRoute, today) : replacePaymentRoute(out, nextRoute, today);
  } else if (!isNew && basePrice !== out.price) {
    out = changePrice(syncPhase({ ...out, price: basePrice }, today), today, out.price);
  } else {
    out = syncPhase(out, today);
  }
  if (stop && out.cycle.unit !== 'lifetime') out = applyStopForm(out, stop, today, subs);
  return out;
}

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

/**
 * 三方同字段冲突：本地与 latest 相对草稿依据 base 都改了同一字段且结果不同。
 * 合租只看编辑器管的身份字段（其余以 latest 为准，见下）；updatedAt 是版本本身，不算字段。
 */
export function editConflicts(base: Subscription, local: Subscription, latest: Subscription): string[] {
  const pick = (s: Subscription) => ({ ...s, updatedAt: undefined, share: s.share && { role: s.share.role, ownerName: s.share.ownerName } });
  const [b, l, r] = [pick(base), pick(local), pick(latest)] as Array<Record<string, unknown>>;
  return [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])].filter((k) => !same(b[k], l[k]) && !same(b[k], r[k]) && !same(l[k], r[k]));
}

/**
 * 编辑器保存：与 latest 三方合并。无冲突时采用 latest 的版本（合并已明确完成）；
 * 有同字段冲突时保持草稿打开时冻结的版本作 If-Match，由服务器 409 并提示「数据已在别处更新」，不拿旧输入盖掉别处的改动。
 */
export function mergeEditorSave(sub: Subscription, out: Subscription, latest: Subscription | undefined, isNew: boolean): Subscription {
  let final = isNew ? out : mergeEdits(sub, out, latest);
  if (!isNew && latest && editConflicts(sub, out, latest).length) final = { ...final, updatedAt: sub.updatedAt };
  // 合租：编辑器只管身份和付给谁；席位、收费标准、成员与收款都在合租详情里改，以账本里最新的为准
  if (!isNew && out.share && latest?.share && JSON.stringify(sub.share) !== JSON.stringify(out.share)) {
    final = { ...final, share: { ...latest.share, role: out.share.role, ownerName: out.share.ownerName } };
  }

  return final;
}
