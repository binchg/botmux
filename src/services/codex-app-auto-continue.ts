/**
 * Codex App 上游限流后的自动续跑策略，集中约束识别条件、退避时间和续跑提示。
 */

export const CODEX_APP_RATE_LIMIT_MAX_CONTINUES = 5;
export const CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES = 3;

const CODEX_APP_RATE_LIMIT_BASE_DELAY_MS = 15_000;
const CODEX_APP_RATE_LIMIT_MAX_DELAY_MS = 120_000;
const CODEX_APP_OUTPUT_LIMIT_BASE_DELAY_MS = 2_000;
const CODEX_APP_OUTPUT_LIMIT_MAX_DELAY_MS = 15_000;

/** 判断错误是否为 Codex 内部重试耗尽后的 HTTP 429 限流。 */
export function isCodexAppRetryLimit429(message: string): boolean {
  const normalized = message.trim().toLowerCase();
  const hasRateLimitStatus = normalized.includes('429') || normalized.includes('too many requests');
  const hasRetryLimit = normalized.includes('exceeded retry limit')
    || normalized.includes('retry limit')
    || normalized.includes('rate limit');
  return hasRateLimitStatus && hasRetryLimit;
}

/** 按自动续跑序号计算指数退避，并限制最长等待时间。 */
export function codexAppAutoContinueDelayMs(continueNumber: number): number {
  const exponent = Math.max(0, Math.floor(continueNumber) - 1);
  return Math.min(
    CODEX_APP_RATE_LIMIT_BASE_DELAY_MS * (2 ** exponent),
    CODEX_APP_RATE_LIMIT_MAX_DELAY_MS,
  );
}

/** 生成安全续跑提示，要求复用现场且避免重复副作用。 */
export function codexAppAutoContinuePrompt(locale?: string): string {
  if (locale === 'zh') {
    return '继续执行刚才因 429 限流中断的未完成任务。复用已有上下文，不要重复已完成或可能产生副作用的操作。';
  }
  return 'Continue the unfinished task interrupted by the 429 rate limit. Reuse the existing context and do not repeat completed or potentially side-effecting actions.';
}

/** 单轮输出达到模型上限时不是鉴权或额度问题，沿原线程继续即可完成剩余内容。 */
export function isCodexAppOutputLimit(message: string): boolean {
  return /\bmax_output_tokens\b/i.test(message);
}

/** 带 ±20% 抖动的指数退避，避免多个会话同时续跑造成抖动放大。 */
export function codexAppOutputLimitDelayMs(continueNumber: number, random: () => number = Math.random): number {
  const envMs = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const baseMs = envMs('BOTMUX_OUTPUT_LIMIT_BASE_DELAY_MS', CODEX_APP_OUTPUT_LIMIT_BASE_DELAY_MS);
  const maxMs = envMs('BOTMUX_OUTPUT_LIMIT_MAX_DELAY_MS', CODEX_APP_OUTPUT_LIMIT_MAX_DELAY_MS);
  const exponent = Math.max(0, Math.floor(continueNumber) - 1);
  const base = Math.min(baseMs * (2 ** exponent), maxMs);
  const jitter = 0.8 + random() * 0.4;
  return Math.min(maxMs, Math.round(base * jitter));
}

/** 续跑提示保留原任务与授权边界，避免重放副作用或把续跑提示当成新任务。 */
export function codexAppOutputLimitPrompt(locale?: string): string {
  if (locale === 'zh') {
    return '上一轮因单轮输出达到上限而中断（max_output_tokens）。原任务与授权范围保持不变，请复用当前线程上下文，先核对已完成操作和未落盘结果，从已完成进度继续；不要重复已完成或可能产生副作用的操作。若剩余内容较长，请分段落盘或先输出关键部分，避免再次超出单轮输出上限；不要把本提示当作新任务或最终完成。';
  }
  return 'The previous turn stopped because it reached the single-turn output limit (max_output_tokens). Keep the original task and authorization unchanged, reuse the current thread context, first verify completed actions and unwritten results, then continue from completed progress; do not repeat completed or potentially side-effecting actions. If the remaining work is large, persist it in smaller chunks or output the key part first to avoid hitting the limit again; do not treat this prompt as a new task or final completion.';
}
