// Pure calculation. Repeating it after a worker restart has no side effects.
export function review({ revision, days }: { revision: number; days: string[] }) {
  const counts = new Map<string, number>();
  for (const day of days) counts.set(day, (counts.get(day) ?? 0) + 1);
  const busyDays = [...counts].filter(([, count]) => count > 1).map(([day, count]) => ({ day, count }));
  return { revision, busyDays };
}
