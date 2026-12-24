/** 面向用户的方舟 Token 数统一以一亿为单位；大数固定三位小数，小用量最多显示到万位（0.0001亿）。 */
const compact = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const wan = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });
const tiny = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 2 });
export function formatAgentPlanTokens(tokens: number): string {
  if (!Number.isFinite(tokens)) return '—';
  const value = tokens / 100_000_000;
  const abs = Math.abs(value);
  // 不足万位时保留两位有效数字，避免小用量显示成 0亿。
  const formatter = abs >= 0.01 ? compact : abs >= 0.0001 ? wan : tiny;
  return formatter.format(value) + '亿';
}
