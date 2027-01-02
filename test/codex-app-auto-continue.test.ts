import { describe, expect, it } from 'vitest';
import {
  CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES,
  CODEX_APP_RATE_LIMIT_MAX_CONTINUES,
  codexAppAutoContinueDelayMs,
  codexAppAutoContinuePrompt,
  codexAppOutputLimitDelayMs,
  codexAppOutputLimitPrompt,
  isCodexAppOutputLimit,
  isCodexAppRetryLimit429,
} from '../src/services/codex-app-auto-continue.js';

describe('Codex App 429 自动继续', () => {
  it('识别内部重试耗尽后的 429 错误', () => {
    expect(isCodexAppRetryLimit429('exceeded retry limit, last status: 429 Too Many Requests')).toBe(true);
    expect(isCodexAppRetryLimit429('rate limit: HTTP 429')).toBe(true);
    expect(isCodexAppRetryLimit429('500 Internal Server Error')).toBe(false);
  });

  it('使用有上限的指数退避', () => {
    expect(CODEX_APP_RATE_LIMIT_MAX_CONTINUES).toBe(5);
    expect([1, 2, 3, 4, 5].map(codexAppAutoContinueDelayMs)).toEqual([
      15_000,
      30_000,
      60_000,
      120_000,
      120_000,
    ]);
  });

  it('要求续跑时复用现场并避免重复副作用', () => {
    expect(codexAppAutoContinuePrompt('zh')).toContain('复用已有上下文');
    expect(codexAppAutoContinuePrompt('zh')).toContain('不要重复');
    expect(codexAppAutoContinuePrompt('en')).toContain('do not repeat');
  });

  it('识别 max_output_tokens 并在有限次数内带抖动退避续跑', () => {
    expect(isCodexAppOutputLimit('Incomplete response returned, reason: max_output_tokens')).toBe(true);
    expect(isCodexAppOutputLimit('max_output_tokens')).toBe(true);
    expect(isCodexAppOutputLimit('500 Internal Server Error')).toBe(false);
    expect(CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES).toBe(3);
    expect(codexAppOutputLimitDelayMs(1, () => 0.5)).toBe(2_000);
    expect(codexAppOutputLimitDelayMs(2, () => 0.5)).toBe(4_000);
    expect(codexAppOutputLimitDelayMs(3, () => 0.5)).toBe(8_000);
    expect(codexAppOutputLimitDelayMs(99, () => 0.5)).toBe(15_000);
    expect(codexAppOutputLimitDelayMs(1, () => 0)).toBe(1_600);
    expect(codexAppOutputLimitDelayMs(1, () => 1)).toBe(2_400);
  });

  it('续跑提示保留原任务和进度，不重放副作用', () => {
    expect(codexAppOutputLimitPrompt('zh')).toContain('原任务与授权范围保持不变');
    expect(codexAppOutputLimitPrompt('zh')).toContain('不要重复已完成或可能产生副作用的操作');
    expect(codexAppOutputLimitPrompt('zh')).toContain('不要把本提示当作新任务或最终完成');
    expect(codexAppOutputLimitPrompt('en')).toContain('do not repeat completed or potentially side-effecting actions');
  });
});
