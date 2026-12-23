/** 面向用户的方舟 Token 数统一以一亿为单位，留足小用量有效数字。 */
const formatter = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 5 });
export function formatAgentPlanTokens(tokens: number): string {
  return Number.isFinite(tokens) ? formatter.format(tokens / 100_000_000) + '亿' : '—';
}
