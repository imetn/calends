/** 一层层点进去的弹窗：订阅详情和账户弹窗可以互相点开，关掉一层回到上一层 */
export interface Stop {
  kind: 'sub' | 'method';
  id: string;
}

/** 点开的那一层已经在路上时退回去，不重复叠：PayPal → ChatGPT → PayPal 仍是一层 PayPal */
export function visit(trail: readonly Stop[], next: Stop): Stop[] {
  const at = trail.findIndex((x) => x.kind === next.kind && x.id === next.id);
  return at < 0 ? [...trail, next] : trail.slice(0, at + 1);
}

/** 关掉一层，回到它的上一层；这一层已经关过（按住 Esc、连点返回）时什么也不做，不连带关掉下面的 */
export function leave(trail: readonly Stop[], stop: Stop): Stop[] {
  const at = trail.indexOf(stop);
  return at < 0 ? [...trail] : trail.slice(0, at);
}

/** 订阅或账户已经删掉的那几层不再算 */
export function standing(trail: readonly Stop[], state: { subscriptions: readonly { id: string }[]; methods: readonly { id: string }[] }): Stop[] {
  return trail.filter((x) => (x.kind === 'sub' ? state.subscriptions : state.methods).some((y) => y.id === x.id));
}

/** 会飞的元素标着自己是谁（data-fly），两边同名的才接得上，见 components/fly.ts */
export const flyName = (kind: Stop['kind'], id: string) => `${kind} ${id}`;
