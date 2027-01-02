/** 对 DeepSeek 的 TraeX 和方舟轮次做有限恢复，工具仍在运行时保护方舟原任务。 */
import type { AppServerClient } from './app-runner-client.js';
import { userTextInput, writeLine as defaultWriteLine } from './app-runner-protocol.js';
import type { ActiveTurn } from './app-runner-types.js';

export const DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS = 180_000;
export const DEEPSEEK_STALL_DEFAULT_VISIBLE_THRESHOLD_MS = 300_000;
export const DEEPSEEK_STALL_DEFAULT_MAX_STEERS = 2;
export const DEEPSEEK_STALL_DEFAULT_MAX_RECOVERIES = 2;

export interface DeepSeekStallPolicy {
  enabled: boolean;
  thresholdMs: number;
  /** 持续有工具/流式事件但长时间没有助手可见回复时的提醒阈值。 */
  visibleThresholdMs?: number;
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
export function readDeepSeekStallPolicy(env: NodeJS.ProcessEnv = process.env, ark = false): DeepSeekStallPolicy {
  const flag = String(env.BOTMUX_DEEPSEEK_STALL_ENABLED ?? '').trim().toLowerCase();
  const thresholdMs = positiveNumber(env.BOTMUX_DEEPSEEK_STALL_THRESHOLD_MS, ark ? 60_000 : DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS);
  return {
    enabled: !['0', 'false', 'off'].includes(flag),
    thresholdMs,
    visibleThresholdMs: positiveNumber(env.BOTMUX_DEEPSEEK_STALL_VISIBLE_THRESHOLD_MS,
      ark ? thresholdMs : Math.max(DEEPSEEK_STALL_DEFAULT_VISIBLE_THRESHOLD_MS, thresholdMs)),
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

/** 工具仍在持续执行但助手长时间没有可见回复时，先要求模型汇报进展并继续。 */
export function deepseekStallVisibleSteerPrompt(locale?: string, thresholdMs = DEEPSEEK_STALL_DEFAULT_THRESHOLD_MS): string {
  const minutes = Math.max(1, Math.round(thresholdMs / 60_000));
  if (locale === 'zh') {
    return `【DeepSeek 可见进展检查】原任务与授权范围保持不变。工具或流式事件仍在持续，但当前轮已连续约 ${minutes} 分钟没有新的助手可见回复或进展汇报，任务尚未完成。请立即先用 commentary 输出一句简短进展（已确认结果、当前具体阻塞或下一步），然后继续执行未完成任务：先检查仍在运行的工具或命令状态，不要重复已完成或可能产生副作用的操作；如确实被阻塞，请说明具体阻塞和下一步。不要调用 botmux send，不要把本提示当成新任务或最终完成。`;
  }
  return `[DeepSeek visible progress check] The original task and authorization remain unchanged. Tools or streaming events are still active, but this turn has had no new assistant-visible reply or progress update for about ${minutes} minute(s) while the task is still unfinished. Emit one short commentary progress message now (confirmed result, exact blocker, or next step), then continue the unfinished task: first check the status of any running tool or command, and do not repeat completed or potentially side-effecting actions. If you are truly blocked, state the exact blocker and next step. Do not call botmux send and do not treat this reminder as a new task or final completion.`;
}

export function deepseekStallRecoveryPrompt(locale?: string, empty = false): string {
  if (empty) return locale === 'zh'
    ? '上一轮未返回答复。沿本线程核对用户最后的追加和已有结果，继续尚未完成的部分，已完成则直接回答。禁止重放已执行或可能有副作用的操作。'
    : 'No answer arrived. Check the latest follow-up and existing results in this thread. Finish only remaining work. Never replay completed or potentially side-effecting actions.';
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
  const ark = turn.modelRuntime?.selection?.executor === 'agent-plan-codex';
  const policy = options.policy ?? readDeepSeekStallPolicy(process.env, ark);
  const log = options.log ?? defaultWriteLine;
  if (!policy.enabled || !isDeepSeekModel(model) || turn.structuredOutput) return;
  const visibleThresholdMs = policy.visibleThresholdMs ?? Math.max(DEEPSEEK_STALL_DEFAULT_VISIBLE_THRESHOLD_MS, policy.thresholdMs);
  let epoch = turn.guidanceEpoch;
  let lastProgressAt = Math.max(turn.startedAtMs, turn.adaptiveActivityAt ?? 0);
  let lastVisibleAt = Math.max(turn.startedAtMs, turn.visibleActivityAt ?? 0);
  let lastInterventionAt = 0;
  let steers = 0;
  let steerUnavailable = false;
  let busy = false;
  let recoveryRequested = false;
  let closed = false;
  const emit = (content: string) => options.emitMarker?.('progress', {
    content, turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now(), routingNotice: true, complete: true,
  });
  const active = () => !closed && !!turn.turnId && !turn.finished && !turn.userInterrupted
    && !turn.criticalHookFailure && !turn.modelSwitchPending && !turn.adaptiveNextModel
    && !turn.structuredOutput && !turn.finalText.trim();
  const syncActivity = (now: number) => {
    if (turn.guidanceEpoch !== epoch) {
      epoch = turn.guidanceEpoch;
      lastProgressAt = now;
      lastVisibleAt = now;
      lastInterventionAt = 0;
      steers = 0;
      steerUnavailable = false;
    }
    const activity = turn.adaptiveActivityAt ?? 0;
    if (activity > lastProgressAt) lastProgressAt = activity;
    const visible = turn.visibleActivityAt ?? 0;
    if (visible > lastVisibleAt) {
      lastVisibleAt = visible;
      if (ark) steers = 0;
    }
  };
  const scheduleSteer = (kind: 'silent' | 'visible' | 'batch') => {
    const scheduledEpoch = epoch;
    const priorVisible = turn.visibleActivityAt;
    busy = true;
    turn.steerChain = turn.steerChain.then(async () => {
      if (!active() || turn.guidanceEpoch !== scheduledEpoch || steers >= policy.maxSteers
        || steerUnavailable || turn.pendingSteers.length) return;
      const now = Date.now();
      syncActivity(now);
      if (kind === 'silent') {
        if (now - Math.max(lastProgressAt, lastInterventionAt) < policy.thresholdMs) return;
      } else if (kind === 'batch') {
        if (priorVisible !== turn.visibleActivityAt || (lastInterventionAt && now - lastInterventionAt < policy.intervalMs)) return;
      } else if (now - Math.max(lastVisibleAt, lastInterventionAt) < visibleThresholdMs) return;
      steers += 1;
      lastInterventionAt = now;
      try {
        await requestWithTimeout(client, 'turn/steer', {
          threadId, expectedTurnId: turn.turnId,
          input: userTextInput(kind === 'batch'
            ? '用户追加已接收。保持最新任务和授权，遵守用户的静默和格式要求。如有新证据，下一次工具前先用普通 commentary 简短报告结果或阻塞，然后继续。不要重做已执行操作。'
            : kind === 'visible'
            ? deepseekStallVisibleSteerPrompt(options.locale, visibleThresholdMs)
            : deepseekStallSteerPrompt(options.locale, policy.thresholdMs)),
        }, policy.requestTimeoutMs);
        log(`[deepseek-stall] ${kind} steer ${steers}/${policy.maxSteers} accepted for turn ${turn.turnId}`);
        if (!active() || scheduledEpoch !== turn.guidanceEpoch || priorVisible !== turn.visibleActivityAt) return;
        if (ark) {
          if (steers === 1) emit(kind === 'silent'
            ? options.locale === 'zh' ? '原线程暂时没有新事件，已提醒模型接着执行。' : 'No new activity. Asked the model to continue on this thread.'
            : options.locale === 'zh' ? '原线程仍有执行记录，已提醒模型汇报阶段结果。' : 'The thread is active. Asked the model for a progress update.');
          return;
        }
        emit(kind === 'visible'
          ? `检测到 DeepSeek 模型持续执行但长时间无可见进展，已自动发送进展提醒（${steers}/${policy.maxSteers}）。`
          : `检测到 DeepSeek 模型长时间无新进展，已自动发送继续指令（${steers}/${policy.maxSteers}）。`);
      } catch (error) {
        steerUnavailable = true;
        log(`[deepseek-stall] steer unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).catch(error => {
      steerUnavailable = true;
      log(`[deepseek-stall] steer chain failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { busy = false; });
  };
  const scheduleRecovery = (kind: 'silent' | 'visible') => {
    const scheduledEpoch = epoch;
    busy = true;
    turn.steerChain = turn.steerChain.then(async () => {
      if (!active() || turn.guidanceEpoch !== scheduledEpoch || turn.pendingSteers.length
        || (ark && (turn.toolItems?.size || kind === 'visible'))) return;
      const now = Date.now();
      syncActivity(now);
      const recoveryAfter = turn.toolItems?.size ? policy.toolRecoveryMs : policy.recoveryMs;
      if (now - (kind === 'visible' ? lastVisibleAt : lastProgressAt) < recoveryAfter) return;
      recoveryRequested = true;
      turn.stallRecovery = true;
      try {
        await requestWithTimeout(client, 'turn/interrupt', { threadId, turnId: turn.turnId }, policy.requestTimeoutMs);
        log(`[deepseek-stall] interrupted stalled turn ${turn.turnId} (${kind})`);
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
    const visibleSilentFor = now - lastVisibleAt;
    const sinceIntervention = now - Math.max(lastProgressAt, lastInterventionAt);
    const sinceVisibleIntervention = now - Math.max(lastVisibleAt, lastInterventionAt);
    const recoveryAfter = turn.toolItems?.size ? policy.toolRecoveryMs : policy.recoveryMs;
    const eventsActive = silentFor < policy.thresholdMs;
    if ((!ark || !turn.toolItems?.size) && silentFor >= recoveryAfter && sinceIntervention >= policy.thresholdMs
      && (steers >= policy.maxSteers || steerUnavailable)) {
      scheduleRecovery('silent');
      return;
    }
    if (!ark && eventsActive && visibleSilentFor >= recoveryAfter && sinceVisibleIntervention >= policy.thresholdMs
      && (steers >= policy.maxSteers || steerUnavailable)) {
      scheduleRecovery('visible');
      return;
    }
    if (silentFor >= policy.thresholdMs && sinceIntervention >= policy.thresholdMs
      && !steerUnavailable && steers < policy.maxSteers) {
      scheduleSteer('silent');
      return;
    }
    if (eventsActive && visibleSilentFor >= visibleThresholdMs && sinceVisibleIntervention >= visibleThresholdMs
      && !steerUnavailable && steers < policy.maxSteers) {
      scheduleSteer('visible');
    }
  };
  if (ark) turn.onSilentToolBatch = () => {
    if (!active() || busy || recoveryRequested) return;
    syncActivity(Date.now());
    scheduleSteer('batch');
  };
  const timer = setInterval(tick, policy.intervalMs);
  (timer as any).unref?.();
  return {
    close() {
      closed = true;
      if (ark) turn.onSilentToolBatch = undefined;
      clearInterval(timer);
    },
  };
}
