import { addDays, addMonths, chargesBetween, diffDays, memberLedger, nextCharge } from './billing.ts';
import { bundleView } from './bundle.ts';
import { isSettled } from './receivables.ts';
import type { Subscription } from './types.ts';

/** 详情的成员展示不改变收款账本；不分摊成员同样占一个位置。 */
export function carpoolRoster(s: Subscription, today: string) {
  const members = s.share?.members ?? [];
  const active = members.filter((m) => !m.left || m.left > today);
  const departed = members.filter((m) => m.left && m.left <= today);
  // 席位数包含车主自己（与 MCP 的 seats 约定一致）：我发起的车，我占一个座
  const taken = active.length + (s.share?.role === 'owner' ? 1 : 0);
  return { active, departed, taken, vacancies: Math.max(0, (s.share?.seats ?? 0) - taken) };
}

/** 时间范围覆盖全部加入历史，到在车成员第一段未来应收的期末再留两周。 */
export function carpoolTimeline(s: Subscription, today: string, ruleMonths: number) {
  const { active } = carpoolRoster(s, today);
  const start = [
    addMonths(today, -3),
    s.share?.collectFrom ?? s.share?.since ?? s.start,
    ...(s.share?.members ?? []).flatMap((m) => (m.joined ? [m.joined] : [])),
  ].sort()[0];
  const ends = active
    .filter((m) => !m.exempt)
    .flatMap((m) => {
      // 今天之后第一期还没收的（提前收了的期跳过），按真实收费期算，保留首期对齐与未来调价后的周期
      // 只取期的起止日，收费币种不影响，这里不需要设置
      const next = memberLedger(s, m, today, s.currency, addMonths(today, 120)).periods.find((p) => p.from > today && !isSettled(p));
      return next ? [next.until] : [];
    });
  // 右端最多到今天之后十年（长期预付仍可拖动看到）；买断的车只有一期、覆盖百年，拉长没有信息，只看到今天之后三个月
  const end = [
    [addDays(ends.sort().at(-1) ?? addMonths(today, ruleMonths), 14), addMonths(today, 1)].sort().at(-1)!,
    addMonths(today, s.cycle.unit === 'lifetime' ? 3 : 120),
  ].sort()[0];
  const desiredStart = [addMonths(end, -15), addMonths(today, -3)].sort()[0];
  const viewStart = [start, desiredStart].sort().at(-1)!;
  const totalDays = Math.max(1, diffDays(start, end));
  const viewDays = Math.max(1, diffDays(viewStart, end));
  return { start, end, totalDays, viewDays, maxOffset: Math.max(0, totalDays - viewDays) };
}

/** 订阅本身的每一期扣款铺在时间轴上：已扣的是实段，预测只画下一期；起止日裁到时间窗内 */
export function ownerSegments(subs: readonly Subscription[], s: Subscription, today: string, win: { start: string; end: string }) {
  const vs = bundleView(s, subs);
  const charges = chargesBetween(vs, addMonths(win.start, -24), win.end, today).filter((c) => !c.kind);
  return (
    charges
      .map((c, i) => {
        const until = addDays(charges[i + 1]?.date ?? nextCharge(vs, addDays(c.date, 1), false) ?? win.end, -1);
        return { c, from: c.date, until, kind: c.date <= today ? ('owner' as const) : ('future' as const) };
      })
      .filter((g) => g.until >= win.start && g.from <= win.end)
      // 预测只画下一期
      .filter((g, i, all) => g.kind === 'owner' || all.findIndex((x) => x.kind === 'future') === i)
      .map((g) => ({ ...g, start: g.from < win.start ? win.start : g.from, end: g.until > win.end ? win.end : g.until }))
  );
}
