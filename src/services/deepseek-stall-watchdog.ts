/** 仅 DeepSeek 的 TraeX 轮次在长时间无新进展时软提示并有限恢复，避免卡死与无限续跑。 */
import type { AppServerClient } from './app-runner-client.js';
import { userTextInput, writeLine as defaultWriteLine } from './app-runner-protocol.js';
import type { ActiveTurn } from './app-runner-types.js';

export const DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS = 180_000;
export const DEEPSEEK_STALL_DEFAULT_MAX_STEERS = 2;
export const DEEPSEEK_STALL_DEFAULT_MAX_RECOVERIES = 2;

export interface DeepSeekStallPolicy {
  enabled: boolean;
  thresholdMs: number;
  maxSteers: number;
  maxRecoveries: number;
  recoveryMs: number;
  toolRecoveryMs: number;
  intervalMs: number;
  requestTimeoutMs: number;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 环境变量只做阈值调优；默认开启，关闭时完全不启动看门狗。 */
export function readDeepSeekStallPolicy(env: NodeJS.ProcessEnv = process.env): DeepSeekStallPolicy {
  const flag = String(env.BOTMUX_DEEPSEEK_STALL_ENABLED ?? '').trim().toLowerCase();
  const thresholdMs = positiveNumber(env.BOTMUX_DEEPSEEK_STALL_THRESHOLD_MS, DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS);
  return {
    enabled: !['0', 'false', 'off'].includes(flag),
    thresholdMs,
    maxSteers: nonNegativeInteger(env.BOTMUX_DEEPSEEK_STALL_MAX_STEERS, DEEPSEEK_STALL_DEFAULT_MAX_STEERS),
    maxRecoveries: nonNegativeInteger(env.BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES, DEEPSEEK_STALL_DEFAULT_MAX_RECOVERIES),
    recoveryMs: positiveNumber(env.BOTMUX_DEEPSEEK_STALL_RECOVERY_MS, thresholdMs * 3),
    toolRecoveryMs: positiveNumber(env.BOTMUX_DEEPSEEK_STALL_TOOL_RECOVERY_MS, thresholdMs * 5),
    intervalMs: positiveNumber(env.BOTMUX_DEEPSEEK_STALL_INTERVAL_MS, 15_000),
    requestTimeoutMs: positiveNumber(env.BOTMUX_DEEPSEEK_STALL_REQUEST_TIMEOUT_MS, 15_000),
  };
}

/** 仅按实际模型名判断，GPT 等其它模型不参与监控。 */
export function isDeepSeekModel(model?: string): boolean {
  return /deepseek/i.test(model ?? '');
}

export function deepseekStallSteerPrompt(locale?: string, thresholdMs = DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS): string {
  const minutes = Math.max(1, Math.round(thresholdMs / 60_000));
  if (locale === 'zh') {
    return `【DeepSeek 无进展续跑检查】原任务与授权范围保持不变。当前轮已连续约 ${minutes} 分钟没有新的模型回复、工具事件或输出进展，但任务尚未完成。请立即基于当前上下文继续执行未完成任务：先检查仍在运行的工具或命令状态，不要重复已完成或可能产生副作用的操作；如确实被阻塞，请说明具体阻塞和下一步。请先用 commentary 输出一句简短进展，然后继续执行；不要调用 botmux send，不要把本提示当成新任务或最终完成。`;
  }
  return `[DeepSeek no-progress check] The original task and authorization remain unchanged. This turn has had no new model output, tool events, or command progress for about ${minutes} minute(s) while the task is still unfinished. Continue the unfinished task from the current context now: first check the status of any running tool or command, and do not repeat completed or potentially side-effecting actions. If you are truly blocked, state the exact blocker and next step. Emit one short commentary progress message first, then continue; do not call botmux send and do not treat this reminder as a new task or final completion.`;
}

export function deepseekStallRecoveryPrompt(locale?: string): string {
  if (locale === 'zh') {
    return '上一轮因 DeepSeek 模型长时间无新进展已被中断并自动恢复。请沿当前线程继续完成用户未完成的任务与必要验证：复用已有上下文、已完成操作和工具结果，先检查工作区及仍在运行的工具状态，不要重复已完成或可能产生副作用的操作；如确实无法继续，请说明具体阻塞和下一步。请先用 commentary 输出一句简短进展，然后继续执行。';
  }
  return 'The previous turn was interrupted and auto-recovered because the DeepSeek model made no progress for too long. Continue the unfinished user task and required verification on the same thread: reuse existing context, completed actions, and tool results; first check the workspace and any running tools, and do not repeat completed or potentially side-effecting actions. If you cannot continue, state the exact blocker and next step. Emit one short commentary progress message first, then continue.';
}

function requestWithTimeout(client: AppServerClient, method: string, params: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
    (timer as any).unref?.();
    client.request(method, params).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

export interface DeepSeekStallWatchdogOptions {
  turn: ActiveTurn;
  threadId: string;
  client: AppServerClient;
  model?: string;
  locale?: string;
  policy?: DeepSeekStallPolicy;
  emitMarker?: (kind: string, payload: unknown) => void;
  log?: (text: string) => void;
}

export interface DeepSeekStallWatchdog {
  close(): void;
}

/** 活动来自真实模型/工具事件；软 steer 最多两次，仍无进展才中断并交给续跑循环有限恢复。 */
export function startDeepSeekStallWatchdog(options: DeepSeekStallWatchdogOptions): DeepSeekStallWatchdog | undefined {
  const { turn, threadId, client, model } = options;
  const policy = options.policy ?? readDeepSeekStallPolicy();
  const log = options.log ?? defaultWriteLine;
  if (!policy.enabled || !isDeepSeekModel(model) || turn.structuredOutput) return;
  let epoch = turn.guidanceEpoch;
  let lastProgressAt = Math.max(turn.startedAtMs, turn.adaptiveActivityAt ?? 0);
  let lastInterventionAt = 0;
  let steers = 0;
  let steerUnavailable = false;
  let busy = false;
  let recoveryRequested = false;
  let closed = false;
  const emit = (content: string) => options.emitMarker?.('progress', {
    content, turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now(), routingNotice: true,
  });
  const active = () => !closed && !!turn.turnId && !turn.finished && !turn.userInterrupted
    && !turn.criticalHookFailure && !turn.modelSwitchPending && !turn.adaptiveNextModel
    && !turn.structuredOutput && !turn.finalText.trim();
  const syncActivity = (now: number) => {
    if (turn.guidanceEpoch !== epoch) {
      epoch = turn.guidanceEpoch;
      lastProgressAt = now;
      lastInterventionAt = 0;
      steers = 0;
      steerUnavailable = false;
    }
    const activity = turn.adaptiveActivityAt ?? 0;
    if (activity > lastProgressAt) lastProgressAt = activity;
  };
  const scheduleSteer = () => {
    const scheduledEpoch = epoch;
    busy = true;
    turn.steerChain = turn.steerChain.then(async () => {
      if (!active() || turn.guidanceEpoch !== scheduledEpoch || steers >= policy.maxSteers
        || steerUnavailable || turn.pendingSteers.length) return;
      const now = Date.now();
      syncActivity(now);
      if (now - Math.max(lastProgressAt, lastInterventionAt) < policy.thresholdMs) return;
      steers += 1;
      lastInterventionAt = now;
      try {
        await requestWithTimeout(client, 'turn/steer', {
          threadId, expectedTurnId: turn.turnId,
          input: userTextInput(deepseekStallSteerPrompt(options.locale, policy.thresholdMs)),
        }, policy.requestTimeoutMs);
        log(`[deepseek-stall] steer ${steers}/${policy.maxSteers} accepted for turn ${turn.turnId}`);
        emit(`检测到 DeepSeek 模型长时间无新进展，已自动发送继续指令（${steers}/${policy.maxSteers}）。`);
      } catch (error) {
        steerUnavailable = true;
        log(`[deepseek-stall] steer unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).catch(error => {
      steerUnavailable = true;
      log(`[deepseek-stall] steer chain failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { busy = false; });
  };
  const scheduleRecovery = () => {
    const scheduledEpoch = epoch;
    busy = true;
    turn.steerChain = turn.steerChain.then(async () => {
      if (!active() || turn.guidanceEpoch !== scheduledEpoch) return;
      const now = Date.now();
      syncActivity(now);
      if (now - lastProgressAt < (turn.toolItems?.size ? policy.toolRecoveryMs : policy.recoveryMs)) return;
      recoveryRequested = true;
      turn.stallRecovery = true;
      try {
        await requestWithTimeout(client, 'turn/interrupt', { threadId, turnId: turn.turnId }, policy.requestTimeoutMs);
        log(`[deepseek-stall] interrupted stalled turn ${turn.turnId}`);
      } catch (error) {
        turn.stallRecovery = false;
        log(`[deepseek-stall] interrupt unavailable: ${error instanceof Error ? error.message : String(error)}`);
        emit('DeepSeek 模型长时间无新进展，但自动中断恢复暂不可用，请稍后手动继续。');
      }
    }).catch(error => {
      turn.stallRecovery = false;
      log(`[deepseek-stall] recovery chain failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { busy = false; });
  };
  const tick = () => {
    if (closed || !active()) return;
    const now = Date.now();
    syncActivity(now);
    if (busy || recoveryRequested) return;
    const silentFor = now - lastProgressAt;
    const sinceIntervention = now - Math.max(lastProgressAt, lastInterventionAt);
    const recoveryAfter = turn.toolItems?.size ? policy.toolRecoveryMs : policy.recoveryMs;
    if (silentFor >= recoveryAfter && sinceIntervention >= policy.thresholdMs
      && (steers >= policy.maxSteers || steerUnavailable)) {
      scheduleRecovery();
      return;
    }
    if (silentFor >= policy.thresholdMs && sinceIntervention >= policy.thresholdMs
      && !steerUnavailable && steers < policy.maxSteers) {
      scheduleSteer();
    }
  };
  const timer = setInterval(tick, policy.intervalMs);
  (timer as any).unref?.();
  return {
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}
