import type { ModelExecutor } from './model-executor.js';
import { config } from '../config.js';
import type { AppServerClient } from './app-runner-client.js';
import { watchLiveCodexModel } from './app-runner-live-model.js';
import type { ActiveTurn, Args, TurnOutcome } from './app-runner-types.js';
import { coordinatePlan, type PlanPass } from './plan-exec-run.js';
import { planExecCommand } from './plan-exec-mode.js';
import { releasePlan } from './plan-exec-pair.js';
import { asError, displayUserContent, makeTurn, userTextInput, writeLine } from './app-runner-protocol.js';
import { readSessionModel, readSessionModelRuntime, writeSessionModelRuntime, type ModelSelection, type SessionModelRequest, type SessionModelRuntime } from './session-model-store.js';
import { readSessionModelDisplay } from './session-model-display.js';
import { dualAccount, turnRouteHint } from './company-traex.js';
import { TraexAdaptiveRouter, TraexQueueReader } from './traex-adaptive-model.js';
import type { TraexAdmission } from './traex-admission.js';
import { TraexQueueWait } from './traex-queue-wait.js';
import { agentTeamOutputSchema } from './agent-team-result-schema.js';
import { MixedProviderUnavailable } from './mixed-model-router.js';
import { waitForMixedTurn } from './mixed-model-admission.js';
import { preparePlanTurnContext } from './agent-plan-context.js';
import { isAgentPlanExecutor, isAgentPlanRouteExecutor, stableAgentPlanRoot } from './agent-plan-provider.js';
import { startAppRunnerPlanGuard } from './app-runner-plan-guard.js';
import { pendingPlanGuard } from './agent-plan-guard-state.js';
import { isDeepSeekModel, readDeepSeekStallPolicy, startDeepSeekStallWatchdog, type DeepSeekStallWatchdog } from './deepseek-stall-watchdog.js';

function isModelNotFound(message?: string): boolean {
  if (!message) return false;
  try { return JSON.parse(message)?.error?.code === 'model_not_found'; }
  catch { return false; }
}

/** 单轮执行所需状态；可变字段通过入口的访问器读取，避免切换后使用旧进程。 */
export interface SingleTurnContext {
  args: Args;
  client: AppServerClient;
  activeExecutor: ModelExecutor;
  activeHookTrust: 'always' | 'review';
  threadId?: string;
  defaultThreadModel?: string;
  defaultThreadEffort?: string;
  defaultServiceTier?: string;
  activeTurn: ActiveTurn | null;
  requestAbort?: AbortController;
  admissionAbort?: AbortController;
  pendingHandoff: string;
  adaptiveRouter?: TraexAdaptiveRouter;
  admission?: TraexAdmission;
  mixedEnabled?: boolean;
  safeToDegrade?: () => boolean;
  mixedModelName?: (executor: string, model?: string) => string | undefined;
  ensureExecutor: (requested?: SessionModelRequest) => Promise<void>;
  currentHookTrustIssue: () => Promise<string | undefined>;
  ensureThread: (model?: string) => Promise<string>;
  persistExecutor: () => void;
  emitMarker: (kind: string, payload: unknown) => void;
  sharedContextPrefix: () => string;
  flushSteers: (turn: ActiveTurn) => void;
  queuePendingSteersAsNextTurns: (turn: ActiveTurn) => void;
}

/** 执行一次请求并返回排队或限流结果；工具和取消的边界保持在本轮内部。 */
export async function runSingleTurn(context: SingleTurnContext, content: string, autoContinue: boolean, attempted = new Set<string>(),
  forcedModel?: string, pass?: PlanPass): Promise<TurnOutcome> {
  const { args, adaptiveRouter, admission, ensureExecutor, currentHookTrustIssue, ensureThread, persistExecutor,
    emitMarker, sharedContextPrefix, flushSteers, queuePendingSteersAsNextTurns } = context;
  // 冻结启动参数。原生 Codex 在 turn/start 确认后另行监听本会话的热切换。
  const requested = pass?.request ?? readSessionModel(config.session.dataDir, args.sessionId);
  if (!pass && !autoContinue) {
    const command = dualAccount() ? planExecCommand(content) : undefined;
    if (requested?.planExec || command !== undefined) {
      if (!dualAccount() || context.mixedEnabled || agentTeamOutputSchema(content)) throw new Error('当前会话不支持 Cx Ark 协同');
      return coordinatePlan(context, command ?? content, requested,
        (input, phase) => runSingleTurn(context, input, true, attempted, undefined, phase));
    }
    releasePlan(context);
  }
  try { await ensureExecutor(requested); } catch (error) {
    writeSessionModelRuntime(config.session.dataDir, { sessionId: args.sessionId, pid: process.pid,
      threadId: context.threadId, phase: 'failed', revision: requested?.revision,
      selection: readSessionModelRuntime(config.session.dataDir, args.sessionId)?.selection });
    throw error;
  }
  context.requestAbort?.signal.throwIfAborted();
  const hookTrustIssue = await currentHookTrustIssue();
  if (hookTrustIssue) throw new Error(hookTrustIssue);
  const { client, activeExecutor, activeHookTrust, defaultThreadModel, defaultThreadEffort, defaultServiceTier } = context;
  if (pass && activeExecutor !== 'agent-plan-codex') throw new Error('协同执行器不匹配');
  const planRoot = isAgentPlanRouteExecutor(activeExecutor) ? stableAgentPlanRoot() : undefined;
  const stablePlan = !!planRoot;
  const traex = activeExecutor === 'traex' ? adaptiveRouter : undefined;
  const mixed = context.mixedEnabled && requested?.routingMode !== 'fixed';
  const adaptive = requested?.routingMode === 'fixed' || mixed ? undefined : traex;
  let selectedModel = requested?.model ?? defaultThreadModel;
  if (adaptive && admission) {
    const pendingReceipt = (state: 'selecting' | 'waiting') => writeSessionModelRuntime(config.session.dataDir, {
      sessionId: args.sessionId, pid: process.pid, threadId: context.threadId, phase: 'ready', revision: requested?.revision,
      routing: { executor: 'traex', state, effort: requested?.effort ?? 'xhigh' },
    });
    pendingReceipt('selecting');
    context.admissionAbort = new AbortController();
    try {
      selectedModel = await admission.select(attempted, context.admissionAbort.signal, message => {
        pendingReceipt('waiting');
        writeLine(`[traex-adaptive] ${message}`);
        emitMarker('progress', { content: message, startedAtMs: Date.now(), updatedAtMs: Date.now() });
      }, requested?.effort ?? 'xhigh');
    } finally { context.admissionAbort = undefined; }
  }
  const tid = await ensureThread(selectedModel);
  pass?.onThread?.(tid);
  context.requestAbort?.signal.throwIfAborted();
  persistExecutor();
  const selection = { model: selectedModel, effort: requested?.effort ?? (adaptive ? 'xhigh' : defaultThreadEffort),
    serviceTier: requested?.serviceTier ?? defaultServiceTier };
  const handoff = context.pendingHandoff;
  const loadPercent = adaptive ? admission?.catalog.find(model => model.model === selectedModel)?.loadPercent : undefined;
  const selectedRuntime: SessionModelRuntime = {
    sessionId: args.sessionId, pid: process.pid, threadId: tid, phase: 'running', revision: requested?.revision,
    protocol: 4, updatedAt: new Date().toISOString(),
    ...(context.mixedEnabled ? { mixed: { displayName: context.mixedModelName?.(activeExecutor, selectedModel) } } : {}),
    selection: selection.model && selection.effort ? { ...selection, executor: activeExecutor, hookTrust: activeHookTrust,
      ...(pass ? { planExec: true } : {}),
      ...(requested?.routingMode ? { routingMode: requested.routingMode } : {}) } as ModelSelection : undefined,
    ...(activeExecutor === 'traex' ? { routing: { executor: 'traex' as const, state: 'requested' as const,
      effort: selection.effort ?? 'xhigh', loadPercent } } : {}),
  };
  const modelReceipt = (phase: 'running' | 'completed' | 'failed', turnId?: string,
    state?: 'requested' | 'queued', position?: number) => {
    const metrics = phase === 'completed' && turn.firstTokenAtMs ? { elapsedMs: Date.now() - turn.startedAtMs,
      firstSegmentMs: turn.firstTokenAtMs - turn.startedAtMs, outputTokens: turn.outputTokens } : undefined;
    turn.modelRuntime = { ...(turn.modelRuntime ?? selectedRuntime), phase, turnId, ...(metrics ? { metrics } : {}),
      ...(selectedRuntime.routing ? { routing: { ...selectedRuntime.routing, state, position } } : {}) };
    writeSessionModelRuntime(config.session.dataDir, turn.modelRuntime);
  };
  const outputSchema = agentTeamOutputSchema(content);
  const turn = makeTurn(!!outputSchema);
  if (pass) { turn.planCwd = args.cwd; turn.planPaths = pass.paths; turn.planProgress = pass.progress; }
  const budgetGuard = planRoot && selectedModel && !outputSchema ? startAppRunnerPlanGuard({ root: planRoot,
    sessionId: args.sessionId, threadId: tid, model: selectedModel, executor: activeExecutor, turn, client, emit: emitMarker }) : undefined;
  turn.modelRuntime = selectedRuntime;
  context.activeTurn = turn;
  let queueReader: TraexQueueReader | undefined;
  let queueTimer: ReturnType<typeof setInterval> | undefined;
  let stallWatchdog: DeepSeekStallWatchdog | undefined;
  let stopLiveModel: (() => void) | undefined;
  let mixedRejection: MixedProviderUnavailable | undefined;
  if (traex && selection.model && client.pid) {
    let fixedQueueNotified = false;
    let waitingNotified = false;
    const queueWait = new TraexQueueWait();
    attempted.add(selection.model);
    try { queueReader = new TraexQueueReader(tid, client.pid); }
    catch (error) { writeLine(`[traex-adaptive] queue observation unavailable: ${asError(error).message}`); }
    const check = async () => {
      if (!queueReader || context.activeTurn !== turn || !turn.turnId || turn.finished || turn.userInterrupted || turn.criticalHookFailure || turn.modelSwitchPending || turn.adaptiveChecking || turn.adaptiveNextModel || turn.toolItems?.size) return;
      const activityAt = turn.adaptiveActivityAt ?? turn.startedAtMs;
      let evidence;
      try { queueReader.poll(activityAt); evidence = queueReader.activeEvidence; } catch { return; }
      const degrade = queueWait.shouldDegrade(evidence);
      if (!evidence) return;
      turn.adaptiveChecking = true;
      modelReceipt('running', turn.turnId, 'queued', evidence.position);
      if (mixed && context.safeToDegrade?.()) {
        if (degrade) {
          mixedRejection = new MixedProviderUnavailable('TraeX 服务端排队超过准入边界', 'provider_queue', evidence.position);
          try { await client.request('turn/interrupt', { threadId: tid, turnId: turn.turnId }); }
          catch { mixedRejection = undefined; }
        } else if (!waitingNotified) {
          emitMarker('progress', { content: `TraeX 实际排队第 ${evidence.position} 位，最多等待 10 秒后按混合策略降级。` });
          waitingNotified = true;
        }
        turn.adaptiveChecking = false;
        return;
      }
      if (!adaptive) {
        if (!fixedQueueNotified) emitMarker('progress', { content: `指定的 ${selection.model} 已应用，但服务端仍在排队。发送“恢复自动选模”可允许自动降级。`,
          turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now() });
        fixedQueueNotified = true;
        turn.adaptiveChecking = false;
        return;
      }
      if (!degrade) {
        if (!waitingNotified) emitMarker('progress', { content: `TraeX ${selection.model} 当前排队第 ${evidence.position} 位，最多等待 10 秒；仍未准入则自动降级。`,
          turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now() });
        waitingNotified = true;
        turn.adaptiveChecking = false;
        return;
      }
      try {
        await adaptive.queued(selection.model!);
        try { await admission!.refresh(); } catch { admission!.catalog = []; }
        const next = admission!.choose(attempted, selection.effort);
        if (context.activeTurn !== turn || turn.finished || turn.userInterrupted || (turn.adaptiveActivityAt ?? turn.startedAtMs) > activityAt) return;
        const queueNotice = next
          ? `TraeX ${selection.model} 正在排队${evidence.position === undefined ? '' : `（第 ${evidence.position} 位）`}，切换到 ${next} 并沿原线程继续。`
          : `TraeX ${selection.model} 正在排队，暂时没有空闲候选，退出排队后自动刷新重选。`;
        const notice = queueNotice + (evidence.quotaLowPriority ? ' 上游将本请求标为额度低优先级；目录负载低不代表本账号能立即执行。' : '');
        writeLine(`[traex-adaptive] ${notice}`);
        emitMarker('progress', { content: notice, turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now() });
        turn.adaptiveNextModel = next ?? 'reselect';
        try { await client.request('turn/interrupt', { threadId: tid, turnId: turn.turnId }); }
        catch (error) { turn.adaptiveNextModel = undefined; throw error; }
      } catch (error) { writeLine(`[traex-adaptive] ${asError(error).message}`); }
      finally { turn.adaptiveChecking = false; }
    };
    turn.adaptiveCheck = () => { void check(); };
    queueTimer = setInterval(turn.adaptiveCheck, 1000); queueTimer.unref();
  }
  try {
    writeLine();
    writeLine(autoContinue ? '[auto continue]' : '[user]');
    if (!pass) writeLine(content);
    if (!autoContinue) {
      emitMarker('user', {
        kind: 'user',
        content: displayUserContent(content),
        at: turn.startedAtMs,
        turnId: turn.turnId,
      });
    }
    writeLine();

    const packet = preparePlanTurnContext(activeExecutor, args.sessionId, tid, sharedContextPrefix(), handoff);
    const budgetHint = !autoContinue && !outputSchema ? pendingPlanGuard(planRoot, args.sessionId, tid) : undefined;
    const route = outputSchema ? '' : turnRouteHint(activeExecutor, selection.model, selection.effort);
    // 部分方舟 DS 回包只有一个最终通道，避免模型将首句进展当成整轮答复。
    const delivery = !pass && !outputSchema && activeExecutor === 'agent-plan-codex' && isDeepSeekModel(selection.model)
      ? '\n<botmux_reminder>此通道的最后一条消息会直接结束任务。若用户同时要求 commentary 和最终答案，请在同一条消息中给出进展与答案。若最终答案有严格格式，只返回符合该格式的答案。</botmux_reminder>' : '';
    const result = await client.request('turn/start', {
      threadId: tid,
      input: userTextInput((budgetHint?.text ?? '') + packet.text + route + content + delivery),
      cwd: args.cwd,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
      ...selection,
      ...(outputSchema ? { outputSchema } : {}),
    });
    turn.turnId = result.turn?.id ?? turn.turnId;
    // 暂停恰好落在 turn/start 往返期间时，拿到真实轮次后补发一次中断，禁止继续终审或修补。
    if (pass && context.requestAbort?.signal.aborted && turn.turnId && !turn.finished && !turn.userInterrupted) {
      turn.userInterrupted = true;
      await client.request('turn/interrupt', { threadId: tid, turnId: turn.turnId });
    }
    if ((activeExecutor === 'traex' || (activeExecutor === 'agent-plan-codex' && !mixed)) && isDeepSeekModel(selection.model)) {
      stallWatchdog = startDeepSeekStallWatchdog({
        turn,
        threadId: tid,
        client,
        model: selection.model,
        locale: args.locale,
        policy: readDeepSeekStallPolicy(process.env, activeExecutor === 'agent-plan-codex'),
        emitMarker,
      });
    }
    budgetHint?.confirm();
    turn.modelSwitchCheck?.();
    context.pendingHandoff = ''; persistExecutor();
    modelReceipt('running', turn.turnId, turn.adaptiveActivityAt ? undefined : 'requested');
    if (activeExecutor === 'codex-app' && !context.mixedEnabled && !turn.structuredOutput) {
      stopLiveModel = watchLiveCodexModel(config.session.dataDir, args.sessionId, turn, client);
    }
    if (activeExecutor === 'traex' && !mixed && !turn.structuredOutput) {
      const notice = readSessionModelDisplay(config.session.dataDir, args.sessionId)?.label;
      if (notice) {
        writeLine(`[模型] ${notice}`);
        // 双入口固定选模已由即时卡展示。真实排队、超时和重新选择仍分别通知。
        if (adaptive || !dualAccount()) emitMarker('progress', { content: adaptive ? '已选定模型并发送请求，等待上游准入；如实际入队会自动重选。'
          : '已按指定模型发送请求，等待上游准入；本会话保持指定模型。',
          turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now(), complete: true });
      }
    }
    flushSteers(turn);
    let detachClose: (() => void) | undefined;
    const closed = new Promise<never>((_, reject) => {
      detachClose = client.onClose(() => {
        reject(new Error('执行器连接已断开，已保留线程。下一次追问会尝试恢复原线程。'));
        turn.resolveDone();
      });
    });
    try {
      await Promise.race([mixed ? waitForMixedTurn(turn, client, tid, context.safeToDegrade ?? (() => false)) : turn.done, closed]);
    } finally { detachClose?.(); }
    await turn.steerChain;
    queuePendingSteersAsNextTurns(turn);
    if (mixedRejection && !turn.userInterrupted && !turn.modelSwitchPending && context.safeToDegrade?.()) throw mixedRejection;
    if ((mixed || stablePlan) && turn.providerError && !turn.userInterrupted && !turn.criticalHookFailure
      && !turn.modelSwitchPending && context.safeToDegrade?.()
      && /\b(?:401|403|404|429|502|503|504)\b|quota.{0,30}(?:exhaust|exceed)|overload|rate.limit|too many requests/i.test(turn.providerError)) {
      throw new MixedProviderUnavailable('上游明确拒绝准入或临时不可用');
    }
    if ((mixed || stablePlan) && turn.providerError) {
      turn.rateLimitError = undefined;
      turn.finalText ||= `上游执行失败：${turn.providerError}`;
    }

    if (turn.quotaExhaustedError && adaptive && selection.model && !turn.userInterrupted && !turn.criticalHookFailure && !turn.modelSwitchPending) {
      await adaptive.quotaExhausted(selection.model);
      try { await admission!.refresh(); } catch { admission!.catalog = []; }
      const next = admission!.choose(attempted, selection.effort);
      const notice = next
        ? `TraeX ${selection.model} 的当日额度已耗尽，切换到 ${next} 并沿原线程继续。`
        : `TraeX ${selection.model} 的当日额度已耗尽，暂时没有可准入候选，自动刷新后重选。`;
      writeLine(`[traex-adaptive] ${notice}`);
      emitMarker('progress', { content: notice, turnId: turn.turnId, startedAtMs: turn.startedAtMs, updatedAtMs: Date.now() });
      turn.adaptiveNextModel = next ?? 'reselect';
    }

    const failed = !!(turn.turnFailed || turn.rateLimitError || turn.outputLimitError || turn.quotaExhaustedError || turn.authRotationError
      || turn.criticalHookFailure || (stablePlan && turn.providerError));
    modelReceipt(failed ? 'failed' : pass ? 'running' : 'completed', turn.turnId);
    if (!failed && !turn.userInterrupted && !turn.modelSwitchPending) packet.confirm();

    const finalText = (turn.finalText || turn.allAgentText).trim();
    // 原生服务已确认追加却空白结束时只续接上下文。排队未送达、主动停止和失败均不重放。
    const emptyRecovery = !!stallWatchdog && activeExecutor === 'agent-plan-codex' && !failed
      && !!turn.finished && !finalText && !turn.providerError && !turn.toolItems?.size
      && (!turn.guidanceEpoch || turn.acceptedGuidanceEpoch === turn.guidanceEpoch);
    const stallRecovery = (!!turn.stallRecovery || emptyRecovery) && !turn.recoverySuperseded && !turn.userInterrupted && !turn.modelSwitchPending
      && !context.requestAbort?.signal.aborted && !turn.criticalHookFailure && !turn.adaptiveNextModel && !turn.finalText.trim();
    if (pass) {
      pass.usedTools = !!turn.usedTools;
      // 成功的只读搜索未必有点名文件。是否写入和能否转交文件名分别核验。
      pass.onlyReads = !!turn.confirmedReads && !turn.mayWrite && !turn.toolItems?.size;
      pass.confirmedReads = turn.confirmedReads;
      pass.stopped = failed || !!turn.userInterrupted || !!turn.modelSwitchPending || !!turn.providerError;
      if (!pass.stopped) pass.report = turn.finalText.trim();
      return { turnId: turn.turnId, startedAtMs: turn.startedAtMs, stallRecovery, emptyRecovery };
    }
    // 已执行的工具、助手输出或追问都不能随原请求重放。
    const unavailableModelReply = activeExecutor === 'codex-app' && !mixed && !handoff && !turn.adaptiveActivityAt
      && !turn.guidanceEpoch && !turn.userInterrupted && !turn.modelSwitchPending && !turn.criticalHookFailure
      && isModelNotFound(turn.providerError) ? finalText : undefined;
    const completedAtMs = Date.now();
    if (!turn.rateLimitError && !turn.outputLimitError && !turn.authRotationError && !turn.adaptiveNextModel && !turn.modelSwitchPending
      && !unavailableModelReply && !stallRecovery && finalText) {
      emitMarker('final', {
        turnId: turn.turnId ?? `codex-app-${completedAtMs}`,
        content: finalText,
        startedAtMs: turn.startedAtMs,
        completedAtMs,
      });
    }
    writeLine();
    return {
      turnId: turn.turnId,
      startedAtMs: turn.startedAtMs,
      rateLimitError: turn.modelSwitchPending ? undefined : turn.rateLimitError,
      outputLimitError: turn.userInterrupted || turn.modelSwitchPending ? undefined : turn.outputLimitError,
      authRotationError: turn.modelSwitchPending ? undefined : turn.authRotationError,
      unavailableModelReply,
      adaptiveNextModel: turn.userInterrupted || turn.modelSwitchPending ? undefined : turn.adaptiveNextModel,
      emptyRecovery,
      stallRecovery: turn.userInterrupted || turn.modelSwitchPending ? false : stallRecovery,
    };
  } catch (error) {
    modelReceipt('failed', turn.turnId);
    throw error;
  } finally {
    stopLiveModel?.();
    budgetGuard?.close();
    stallWatchdog?.close();
    turn.adaptiveCheck = undefined;
    if (queueTimer) clearInterval(queueTimer);
    queueReader?.close();
    queuePendingSteersAsNextTurns(turn);
    if (context.activeTurn === turn) context.activeTurn = null;
  }
}
