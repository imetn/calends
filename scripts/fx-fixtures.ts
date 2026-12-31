/** 模拟完整的 USD 实时汇率响应，只覆盖测试关心的汇率。 */
export function liveRates(overrides: Record<string, number> = {}): Record<string, number> {
  const codes = [...Intl.supportedValuesOf('currency'), 'CNH', 'GGP', 'IMP', 'JEP'];
  return { ...Object.fromEntries(codes.map((code) => [code, 1.5])), USD: 1, EUR: 0.9, CNY: 7, GBP: 0.8, JPY: 155, ...overrides };
}
