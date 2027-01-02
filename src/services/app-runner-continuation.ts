import { config } from '../config.js';
import type { Args, TurnOutcome } from './app-runner-types.js';
import { writeLine } from './app-runner-protocol.js';
import { beginSessionModelReplyEpoch } from './session-model-reply-budget.js';
import {
  CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES, CODEX_APP_RATE_LIMIT_MAX_CONTINUES,
  codexAppAutoContinueDelayMs, codexAppAutoContinuePrompt,
  codexAppOutputLimitDelayMs, codexAppOutputLimitPrompt,
} from './codex-app-auto-continue.js';
import { codexAuthRecoveryFailed, codexAuthRecoveryNotice } from './codex-app-auth-recovery.js';
import { deepseekStallRecoveryPrompt, readDeepSeekStallPolicy } from './deepseek-stall-watchdog.js';

/** 一个用户请求的有限续跑；已尝试模型集合跨所有续轮保留。 */
export interface RunContext {
  args: Args;
  /** 用户取消或切换模型会中止本次请求；退避等待期间也必须尽快停止自动续跑。 */
  signal?: AbortSignal;
  emitMarker: (kind: string, payload: unknown) => void;
  runSingleTurn: (content: string, autoContinue: boolean, attempted: Set<string>, forcedModel?: string) => Promise<TurnOutcome>;
  recoverAuthClient: () => Promise<void>;
  recoverUpdatedClient: () => Promise<boolean>;
}

/** 等待退避时间；收到取消或模型切换信号时立即返回 false，不再发起续轮。 */
function waitOrAbort(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(true); }, delayMs);
    const abort = () => { clearTimeout(timer); resolve(false); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function runTurn(content: string, context: RunContext): Promise<void> {
  const { args, emitMarker, runSingleTurn } = context;
  beginSessionModelReplyEpoch(config.session.dataDir, args.sessionId);
  let nextContent = content;
  let autoContinueCount = 0;
  let authRecoveryCount = 0;
  let checkedClientVersion = false;
  let silentRetry = false;
  let stallRecoveryCount = 0;
  let outputLimitCount = 0;
  const stallPolicy = readDeepSeekStallPolicy();
  const attempted = new Set<string>();
  let forcedModel: string | undefined;

  while (true) {
    const outcome = await runSingleTurn(nextContent,
      autoContinueCount > 0 || stallRecoveryCount > 0 || outputLimitCount > 0 || !!forcedModel || silentRetry, attempted, forcedModel);
    silentRetry = false;
    if (outcome.unavailableModelReply) {
      if (!checkedClientVersion && await context.recoverUpdatedClient()) {
        checkedClientVersion = true;
        silentRetry = true;
        continue;
      }
      const completedAtMs = Date.now();
      emitMarker('final', { turnId: outcome.turnId ?? `codex-app-${completedAtMs}`, content: outcome.unavailableModelReply,
        startedAtMs: outcome.startedAtMs, completedAtMs });
      return;
    }
    if (outcome.authRotationError) {
      if (authRecoveryCount >= 1) {
        const message = codexAuthRecoveryFailed(args.locale, outcome.authRotationError);
        writeLine(`[codex-app] ${message}`);
        const completedAtMs = Date.now();
        emitMarker('final', {
          turnId: outcome.turnId ?? `codex-app-auth-${completedAtMs}`,
          content: message,
          startedAtMs: outcome.startedAtMs,
          completedAtMs,
        });
        return;
      }
      authRecoveryCount += 1;
      const notice = codexAuthRecoveryNotice(args.locale);
      writeLine(`[codex-app] ${notice}`);
      emitMarker('progress', {
        content: notice,
        turnId: outcome.turnId,
        startedAtMs: outcome.startedAtMs,
        updatedAtMs: Date.now(),
      });
      try {
        await context.recoverAuthClient();
      } catch (error) {
        const message = codexAuthRecoveryFailed(args.locale, error instanceof Error ? error.message : String(error));
        writeLine(`[codex-app] ${message}`);
        const completedAtMs = Date.now();
        emitMarker('final', {
          turnId: outcome.turnId ?? `codex-app-auth-${completedAtMs}`,
          content: message,
          startedAtMs: outcome.startedAtMs,
          completedAtMs,
        });
        return;
      }
      silentRetry = true;
      continue;
    }
    if (outcome.adaptiveNextModel) {
      forcedModel = outcome.adaptiveNextModel;
      nextContent = '上一轮因服务端排队或额度准入限制已中断，模型已自动重选。请沿当前线程继续完成用户最新请求；保留所有追问、已完成操作和工具结果，不要重放已完成的操作。';
      continue;
    }
    if (outcome.stallRecovery) {
      if (context.signal?.aborted) return;
      if (stallRecoveryCount >= stallPolicy.maxRecoveries) {
        const message = args.locale === 'zh'
          ? `DeepSeek 模型长时间无新进展，自动恢复已达上限（${stallPolicy.maxRecoveries} 次），已停止自动继续。`
          : `DeepSeek model made no progress for too long; auto-recovery reached its limit (${stallPolicy.maxRecoveries} attempts) and stopped.`;
        writeLine(`[deepseek-stall] ${message}`);
        const completedAtMs = Date.now();
        emitMarker('final', {
          turnId: outcome.turnId ?? `deepseek-stall-${completedAtMs}`,
          content: message,
          startedAtMs: outcome.startedAtMs,
          completedAtMs,
        });
        return;
      }
      stallRecoveryCount += 1;
      const notice = outcome.emptyRecovery
        ? args.locale === 'zh' ? `上一轮未返回答复，正在原线程续接（${stallRecoveryCount}/${stallPolicy.maxRecoveries}）。`
          : `No reply arrived. Resuming the same thread (${stallRecoveryCount}/${stallPolicy.maxRecoveries}).`
        : args.locale === 'zh'
        ? `检测到 DeepSeek 模型长时间无新进展，已中断当前轮并自动继续（${stallRecoveryCount}/${stallPolicy.maxRecoveries}）。`
        : `DeepSeek model made no progress for too long; interrupted the stalled turn and auto-continuing (${stallRecoveryCount}/${stallPolicy.maxRecoveries}).`;
      writeLine(`[deepseek-stall] ${notice}`);
      emitMarker('progress', {
        content: notice,
        turnId: outcome.turnId,
        startedAtMs: outcome.startedAtMs,
        updatedAtMs: Date.now(),
      });
      // 允许自适应模式重新尝试同一 DeepSeek 模型，避免因已尝试集合直接判定候选耗尽。
      attempted.clear();
      nextContent = deepseekStallRecoveryPrompt(args.locale, outcome.emptyRecovery);
      continue;
    }
    if (outcome.outputLimitError) {
      if (outputLimitCount >= CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES) {
        const message = args.locale === 'zh'
          ? `单轮输出达到上限，自动继续已达上限（${CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES} 次），已停止自动续跑并保留当前进度。`
          : `Single-turn output limit auto-continue reached its limit (${CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES} attempts); stopped and kept current progress.`;
        writeLine(`[codex-app] ${message}`);
        const completedAtMs = Date.now();
        emitMarker('final', {
          turnId: outcome.turnId ?? `codex-app-output-limit-${completedAtMs}`,
          content: message,
          startedAtMs: outcome.startedAtMs,
          completedAtMs,
        });
        return;
      }
      outputLimitCount += 1;
      const delayMs = codexAppOutputLimitDelayMs(outputLimitCount);
      const delaySeconds = Math.ceil(delayMs / 1_000);
      const notice = args.locale === 'zh'
        ? `单轮输出达到上限，${delaySeconds} 秒后自动继续（${outputLimitCount}/${CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES}）。`
        : `Single-turn output limit reached; auto-continuing in ${delaySeconds}s (${outputLimitCount}/${CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES}).`;
      writeLine(`[codex-app] ${notice}`);
      emitMarker('progress', {
        content: notice,
        turnId: outcome.turnId,
        startedAtMs: outcome.startedAtMs,
        updatedAtMs: Date.now(),
      });
      if (!await waitOrAbort(delayMs, context.signal)) return;
      nextContent = codexAppOutputLimitPrompt(args.locale);
      continue;
    }
    if (!outcome.rateLimitError) return;

    if (autoContinueCount >= CODEX_APP_RATE_LIMIT_MAX_CONTINUES) {
      const message = args.locale === 'zh'
        ? `Codex App 429 自动继续已达上限（${CODEX_APP_RATE_LIMIT_MAX_CONTINUES} 次）：${outcome.rateLimitError}`
        : `Codex App 429 auto-continue reached its limit (${CODEX_APP_RATE_LIMIT_MAX_CONTINUES} attempts): ${outcome.rateLimitError}`;
      writeLine(`[codex-app] ${message}`);
      const completedAtMs = Date.now();
      emitMarker('final', {
        turnId: outcome.turnId ?? `codex-app-rate-limit-${completedAtMs}`,
        content: message,
        startedAtMs: outcome.startedAtMs,
        completedAtMs,
      });
      return;
    }

    autoContinueCount += 1;
    const delayMs = codexAppAutoContinueDelayMs(autoContinueCount);
    const delaySeconds = Math.ceil(delayMs / 1_000);
    const notice = args.locale === 'zh'
      ? `上游返回 429，${delaySeconds} 秒后自动继续（${autoContinueCount}/${CODEX_APP_RATE_LIMIT_MAX_CONTINUES}）。`
      : `Upstream returned 429; auto-continuing in ${delaySeconds}s (${autoContinueCount}/${CODEX_APP_RATE_LIMIT_MAX_CONTINUES}).`;
    writeLine(`[codex-app] ${notice}`);
    emitMarker('progress', {
      content: notice,
      turnId: outcome.turnId,
      startedAtMs: outcome.startedAtMs,
      updatedAtMs: Date.now(),
    });
    if (!await waitOrAbort(delayMs, context.signal)) return;
    nextContent = codexAppAutoContinuePrompt(args.locale);
  }
}
