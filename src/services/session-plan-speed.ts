/** 回合耗时使用本地观测；输出速度须有同线程、同回合的实际 Token 增量。 */
import type { SessionModelRuntime } from './session-model-store.js';
import type { ModelExecutor } from './model-executor.js';

const observed = new Map<string, { turn: string; total: number; start?: number }>();
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function observeOutputTokens(threadId: string | undefined, turnId: string | undefined, usage: any): number | undefined {
  if (!threadId || !turnId || !count(usage?.total?.outputTokens)) return;
  const total: number = usage.total.outputTokens;
  const previous = observed.get(threadId);
  const start = previous ? (previous.turn === turnId ? previous.start : previous.total)
    : total === usage.last?.outputTokens ? 0 : undefined;
  if (observed.size >= 256 && !previous) observed.delete(observed.keys().next().value!);
  observed.set(threadId, { turn: turnId, total, start: start !== undefined && start <= total ? start : undefined });
  if (start !== undefined && total >= start) return total - start;
}

export function sessionPlanSpeed(metrics?: SessionModelRuntime['metrics'], executor?: ModelExecutor, compact = false): string | undefined {
  if (!metrics || !Number.isFinite(metrics.elapsedMs) || metrics.elapsedMs <= 0) return;
  const elapsed = `${(metrics.elapsedMs / 1000).toFixed(1)} 秒`;
  const first = Number.isFinite(metrics.firstSegmentMs) && metrics.firstSegmentMs! >= 0
    ? ` · ${executor === 'deepseek-harness' ? '首段回传' : '首段输出'} ${(metrics.firstSegmentMs! / 1000).toFixed(2)} 秒` : '';
  const speed = count(metrics.outputTokens) && metrics.outputTokens > 0
    ? ` · 回合平均 ${(1000 * metrics.outputTokens / metrics.elapsedMs).toFixed(1)} Token/s（含工具耗时）` : '';
  if (compact) return (first + speed).slice(3) || undefined;
  return `本地实测 · 回合 ${elapsed}${first}${speed}`;
}
