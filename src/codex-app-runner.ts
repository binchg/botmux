#!/usr/bin/env node
import type { Args, ActiveTurn, JsonObject } from './services/app-runner-types.js';
import { AppServerClient } from './services/app-runner-client.js';
import { isMissingThreadRolloutError } from './services/app-runner-thread-resume.js';
import { checkAccountChoice, dualAccount, restoreCompanyMenu } from './services/company-traex.js';
import { codexStartupBinding, openRunnerThread, type StartupBinding } from './services/app-runner-thread-setup.js';
import { asError, parseArgs, b64Json, writeLine, prompt, appDeveloperInstructions, connectionNotice } from './services/app-runner-protocol.js';
import { handleAppServerRequest, handleAppNotification } from './services/app-runner-events.js';
import { runSingleTurn, type SingleTurnContext } from './services/app-runner-turn.js';
import { runTurn as continueTurn } from './services/app-runner-continuation.js';
import { AppRunnerInput } from './services/app-runner-input.js';
import { SessionModelInput } from './services/session-model-input.js';
import { planExecCommand, workerLabel } from './services/plan-exec-mode.js';
import { planProgressLine } from './services/plan-exec-progress.js';
import { SessionModelTurnSwitch } from './services/session-model-turn-switch.js';
import { listCodexAppModels } from './services/codex-app-threads.js';
import { SharedBotContext } from './services/shared-bot-context.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readTraexAdaptivePolicy, TraexAdaptiveRouter } from './services/traex-adaptive-model.js';
import { TraexAdmission } from './services/traex-admission.js';
import { runWithTraexFallback } from './services/traex-executor-fallback.js';
import { createModelAppClient, executorModels, modelExecutorEnv, type ModelExecutor } from './services/model-executor.js';
import { agentPlanRoot, isAgentPlanExecutor, isAgentPlanRouteExecutor } from './services/agent-plan-provider.js';
import { readMixedPolicy, mixedModels, retainedPlanRoute } from './services/mixed-model-policy.js';
import { MixedModelRouter } from './services/mixed-model-router.js';
import { fetchTraexCatalog } from './services/traex-model-catalog.js';
import { localExecutorHandoff } from './services/executor-handoff-tail.js';
import { readSessionModelDisplay, sessionModelDisplay, withSessionModelDisplay } from './services/session-model-display.js';
import { createAppRunnerSteering } from './services/app-runner-steering.js';
import { Buffer } from 'node:buffer';
import { config } from './config.js';
import { invalidateGlobalConfigCache, readGlobalConfig } from './global-config.js';
import { readSessionModel, readSessionModelRuntime, readSessionExecutor, writeSessionExecutor, writeSessionModelRuntime, rememberSuccessfulRoute, type SessionModelRequest } from './services/session-model-store.js';
import { switchAppExecutor } from './services/app-runner-executor-switch.js';
import { codexAppHookTrustIssue } from './services/codex-app-hook-health.js';
import { isAgentTeamMachineOutput } from './services/agent-team-output-filter.js';
import { readCodexAuthFileStamp, sameCodexAuthFileStamp } from './services/codex-auth-file.js';


const OSC_PREFIX = '\x1b]777;botmux:';
const OSC_END = '\x07';

function emitMarker(kind: string, payload: unknown): void {
  const message = payload as JsonObject;
  if (!message?.routingNotice && (activeExecutor === 'traex' || activeTurn?.modelRuntime?.mixed)
    && ['progress', 'final'].includes(kind) && !activeTurn?.structuredOutput) {
    if (typeof message.content === 'string') payload = { ...message,
      content: withSessionModelDisplay(message.content, activeTurn?.modelRuntime
        ? sessionModelDisplay(activeTurn.modelRuntime) : readSessionModelDisplay(config.session.dataDir, args.sessionId)) };
  }
  process.stdout.write(`${OSC_PREFIX}${kind}:${b64Json(payload)}${OSC_END}`);
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err: any) {
  console.error(err?.message ?? err);
  process.exit(2);
}

const sharedContext = process.env.BOT_SHARED_CONTEXT_GROUP ? new SharedBotContext(config.session.dataDir, args.sessionId,
  process.env.BOT_SHARED_CONTEXT_GROUP, process.env.BOT_SHARED_MEMORY_DIR) : undefined;
function sharedContextPrefix(): string {
  try { return sharedContext?.snapshot() ?? ''; }
  catch (error) { writeLine(`[shared-context] unavailable: ${asError(error).message}`); return ''; }
}
restoreCompanyMenu();
const planRoot = agentPlanRoot();
const mixedPolicy = readMixedPolicy();
const planHasTraex = !!planRoot && !!mixedPolicy?.routes.some(route => route.executor === 'traex');
const adaptivePolicy = dualAccount() || (planRoot && !planHasTraex) ? undefined : readTraexAdaptivePolicy(process.env, true);
const adaptiveRouter = adaptivePolicy ? new TraexAdaptiveRouter(adaptivePolicy, join(config.session.dataDir, 'traex-adaptive',
  createHash('sha256').update(args.botOpenId || args.botName || args.sessionId).digest('hex') + '.json')) : undefined;
const admission = adaptiveRouter ? new TraexAdmission(adaptiveRouter, () => fetchTraexCatalog(args.traexBin, args.cwd)) : undefined;
const mixedRouter = mixedPolicy ? new MixedModelRouter(mixedPolicy, process.env.MIXED_MODEL_HEALTH_FILE ?? join(config.session.dataDir, 'mixed-models',
  createHash('sha256').update(args.botOpenId || args.botName || args.sessionId).digest('hex') + '.json')) : undefined;
let mixedEffects = false;
let mixedAttemptStarted = 0;
let mixedFirstTokenMs: number | undefined;
let admissionAbort: AbortController | undefined;
let requestAbort: AbortController | undefined;
const priorExecutor = readSessionExecutor(config.session.dataDir, args.sessionId);
const blockPersonal = process.env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1';
const policyHasExecutor = (executor?: ModelExecutor) => !mixedPolicy || mixedPolicy.routes.some(route => route.executor === executor);
const priorPlanRoute = !!planRoot && policyHasExecutor(priorExecutor?.executor);
const acceptedExecutor = (!planRoot && !(blockPersonal && priorExecutor?.executor === 'codex-app') || isAgentPlanExecutor(priorExecutor?.executor) || priorPlanRoute)
  && (!planRoot || policyHasExecutor(priorExecutor?.executor));
const savedExecutor = acceptedExecutor ? priorExecutor : undefined;
/** 旧套餐执行器不在新路线时，保留原绑定，直到新会话或下一次追问再切换 TraeX。 */
const deferredPlanMigration = !!planRoot && !!priorExecutor?.threadId && !savedExecutor;
const stalePlanHandoff = () => {
  if (!planRoot || savedExecutor || !priorExecutor?.threadId) return priorExecutor?.handoff ?? '';
  try {
    return localExecutorHandoff(priorExecutor.executor, priorExecutor.threadId, config.session.dataDir, args.sessionId)
      ?? priorExecutor.handoff ?? '';
  } catch { return priorExecutor.handoff ?? ''; }
};
const planSelection = mixedPolicy?.explicitFallbackOnly
  ? retainedPlanRoute(mixedPolicy, readSessionModel(config.session.dataDir, args.sessionId)) : undefined;
const planDefault = planSelection ?? (planRoot ? mixedPolicy!.routes.find(route => route.automatic !== false)! : undefined);
const pinned = dualAccount() ? readSessionModel(config.session.dataDir, args.sessionId) : undefined;
checkAccountChoice(pinned);
let activeExecutor: ModelExecutor = savedExecutor?.executor ?? planDefault?.executor ?? (!args.threadId ? pinned?.executor : undefined)
  ?? (blockPersonal || process.env.TRAEX_APP_SERVER_DEFAULT === '1' || !mixedPolicy && process.env.TRAEX_ADAPTIVE_MODELS ? 'traex' : 'codex-app');
let activeHookTrust = readGlobalConfig().hookTrust ?? savedExecutor?.hookTrust
  ?? (deferredPlanMigration ? priorExecutor?.hookTrust : undefined)
  ?? readSessionModel(config.session.dataDir, args.sessionId)?.hookTrust ?? 'review';
let client = createModelAppClient(activeExecutor, args.cwd, args.codexBin, args.traexBin);
let clientAuthStamp = activeExecutor === 'codex-app' ? readCodexAuthFileStamp() : undefined;
let authReloadInFlight: Promise<void> | undefined;
let threadId = savedExecutor?.threadId ?? (planRoot || blockPersonal && !acceptedExecutor ? undefined : args.threadId);
let pendingHandoff = dualAccount() ? '' : savedExecutor?.handoff ?? stalePlanHandoff();
let threadReady = false;
let defaultThreadModel: string | undefined;
let defaultThreadModelProvider: string | undefined;
let defaultThreadEffort: string | undefined;
let defaultServiceTier: string | undefined;
let activeTurn: ActiveTurn | null = null;
const queue: string[] = [];
let processing = false;
let currentRequestContent = '';
let requestReconfigured = false;

/** 每条完整 assistant 消息只投递一次，避免流式分句刷屏和最终答案提前泄露。 */
function emitCompletedAssistantMessage(turn: ActiveTurn, itemId: string, content: string): void {
  const text = content.trim();
  if (!text || turn.emittedProgressItemIds.has(itemId) || isAgentTeamMachineOutput(text)) return;
  const planExec = !!turn.modelRuntime?.selection?.planExec;
  const publicText = planExec ? planProgressLine(workerLabel, text) : text;
  if (!publicText) return;
  turn.emittedProgressItemIds.add(itemId);
  if (planExec) turn.planProgressNotify?.();
  emitMarker('progress', {
    content: publicText,
    turnId: turn.turnId,
    startedAtMs: turn.startedAtMs,
    updatedAtMs: Date.now(),
    complete: true,
  });
}

function enqueueNextTurn(content: string): void {
  queue.push(content);
  void drainQueue();
}

const { queuePendingSteersAsNextTurns, flushSteers, handleUserMessage } = createAppRunnerSteering({
  dataDir: config.session.dataDir, sessionId: args.sessionId, enqueueNextTurn, sharedContextPrefix, emitMarker,
  get activeTurn() { return activeTurn; },
  get threadId() { return threadId; }, get client() { return client; },
});

/** 通过 app-server 真正中断当前 turn；线程本身保留，可继续发新指令。 */
async function interruptActiveTurn(): Promise<void> {
  modelInput.cancel();
  modelSwitch.cancel();
  requestAbort?.abort();
  if (requestAbort && !activeTurn) {
    admissionAbort?.abort();
    emitMarker('interrupt_ack', { acknowledged: true, at: Date.now() });
    return;
  }
  const turn = activeTurn;
  if (!threadId || !turn?.turnId) {
    writeLine('[codex-app] no active turn to interrupt');
    emitMarker('interrupt_ack', { acknowledged: false, error: 'no_active_turn', at: Date.now() });
    return;
  }
  turn.userInterrupted = true;
  turn.adaptiveNextModel = undefined;
  try {
    await client.request('turn/interrupt', { threadId, turnId: turn.turnId });
    writeLine(`[codex-app] interrupted turn ${turn.turnId}`);
    emitMarker('interrupt_ack', { acknowledged: true, turnId: turn.turnId, at: Date.now() });
  } catch (err: any) {
    writeLine(`[codex-app] interrupt failed: ${err?.message ?? err}`);
    emitMarker('interrupt_ack', {
      acknowledged: false,
      turnId: turn.turnId,
      error: String(err?.message ?? err),
      at: Date.now(),
    });
  }
}

function handleServerRequest(msg: JsonObject): boolean { return handleAppServerRequest(msg, client); }
function handleNotification(msg: JsonObject): void {
  if (msg.params?.threadId === threadId && msg.method === 'item/started'
    && /commandExecution|fileChange|ToolCall/.test(msg.params?.item?.type ?? '')) mixedEffects = true;
  if (msg.params?.threadId === threadId && msg.method === 'item/completed'
    && msg.params?.item?.type === 'agentMessage' && msg.params?.item?.text) mixedEffects = true;
  if (msg.params?.threadId === threadId && /agentMessage\/delta/.test(msg.method)) {
    mixedEffects = true;
    mixedFirstTokenMs ??= Date.now() - mixedAttemptStarted;
  }
  handleAppNotification(msg, { activeTurn, threadId, activeExecutor, client, flushSteers, emitMarker, emitCompletedAssistantMessage });
}

async function currentHookTrustIssue(): Promise<string | undefined> {
  // 仅用户显式授权的会话启用 always；Hooks 保持启用，底层线程接收同一信任策略。
  if (activeHookTrust === 'always') return undefined;
  try {
    const response = await client.request('hooks/list', { cwds: [args.cwd] });
    return codexAppHookTrustIssue(response, args.cwd);
  } catch (err: any) {
    if (process.env.BOTMUX_CODEX_APP_DEBUG === '1') {
      writeLine(`[codex-app] hook health check unavailable: ${err?.message ?? err}`);
    }
    return undefined;
  }
}

/** 读取当前 Codex 有效配置，确保恢复旧线程时同步迁移到现行模型提供方。 */
async function loadDefaultThreadModel(): Promise<void> {
  try {
    const response = await client.request('config/read', { cwd: args.cwd });
    const config = response?.config ?? {};
    if (activeExecutor === 'agent-plan-codex' && config.model_provider !== 'ark-agent-plan') throw new Error('agent_plan_provider_mismatch');
    defaultThreadModel = typeof config.model === 'string' && config.model.trim()
      ? config.model.trim()
      : activeExecutor === 'traex' ? adaptivePolicy?.models[0] : undefined;
    defaultThreadModelProvider = typeof config.model_provider === 'string' && config.model_provider.trim()
      ? config.model_provider.trim()
      : undefined;
    defaultThreadEffort = activeExecutor === 'traex' && adaptivePolicy ? 'xhigh' : config.model_reasoning_effort;
    defaultServiceTier = config.service_tier ?? (activeExecutor === 'traex' ? 'default' : undefined);
  } catch (err: any) {
    if (planRoot || activeExecutor === 'agent-plan-codex') throw err;
    if (process.env.BOTMUX_CODEX_APP_DEBUG === '1') {
      writeLine(`[codex-app] default model config unavailable: ${err?.message ?? err}`);
    }
  }
}

/** 空闲恢复与新线程共用选模参数，只有原生回执一致才确认启动时的配置版本。 */
async function ensureThread(model = defaultThreadModel, allowEmptyThreadRecovery = true, binding?: StartupBinding): Promise<string> {
  if (threadReady && threadId) return threadId;
  const opened = await openRunnerThread({
    args, threadId, model, binding, allowEmptyThreadRecovery, executor: activeExecutor,
    modelProvider: defaultThreadModelProvider, hookTrust: activeHookTrust, plan: !!mixedPolicy?.plan,
    instructions: appDeveloperInstructions(args, sharedContext?.instructions()),
    request: (method, params) => client.request(method, params),
  });
  threadId = opened;
  threadReady = true;
  emitMarker('thread', { threadId });
  return opened;
}

function persistExecutor(): void {
  if (threadId) writeSessionExecutor(config.session.dataDir, { sessionId: args.sessionId,
    executor: activeExecutor, threadId, hookTrust: activeHookTrust, ...(pendingHandoff ? { handoff: pendingHandoff } : {}) });
}

/** 入口只提交已冻结的当前状态，切换事务由独立模块完成。 */
async function ensureExecutor(requested?: SessionModelRequest): Promise<void> {
  if (planRoot && (!isAgentPlanRouteExecutor(requested?.executor)
    || !mixedPolicy?.routes.some(route => route.executor === requested?.executor))) throw new Error('agent_plan_executor_required');
  if (blockPersonal && requested?.executor === 'codex-app') throw new Error('本机器人禁用个人 Codex，请恢复自动选模。');
  await switchAppExecutor({ args, dataDir: config.session.dataDir, requested,
    current: { client, executor: activeExecutor, hookTrust: activeHookTrust, threadId, handoff: pendingHandoff },
    instructions: () => appDeveloperInstructions(args, sharedContext?.instructions()),
    activate: state => {
      client = state.client; activeExecutor = state.executor; activeHookTrust = state.hookTrust;
      clientAuthStamp = activeExecutor === 'codex-app' ? readCodexAuthFileStamp() : undefined;
      threadId = state.threadId; threadReady = true; pendingHandoff = state.handoff;
      defaultThreadModel = state.defaults?.model; defaultThreadModelProvider = state.defaults?.model_provider;
      defaultThreadEffort = state.defaults?.model_reasoning_effort; defaultServiceTier = state.defaults?.service_tier;
      client.onRequest(handleServerRequest); client.onNotification(handleNotification);
      emitMarker('thread', { threadId });
      writeLine(dualAccount() ? `[botmux] executor=${activeExecutor}，个人与公司线程独立。` : `[botmux] executor=${activeExecutor}; 最近可见对话与 Hook 策略已保留。`);
    } });
}

const turnContext: SingleTurnContext = {
  args, adaptiveRouter, admission, ensureExecutor, currentHookTrustIssue, ensureThread, persistExecutor,
  mixedEnabled: !!mixedRouter, safeToDegrade: () => !mixedEffects,
  mixedModelName: (executor, model) => mixedPolicy?.routes.find(row => row.executor === executor && row.model === model)?.displayName,
  emitMarker, sharedContextPrefix, flushSteers, queuePendingSteersAsNextTurns,
  get client() { return client; }, get activeExecutor() { return activeExecutor; },
  get activeHookTrust() { return activeHookTrust; }, get threadId() { return threadId; },
  get defaultThreadModel() { return defaultThreadModel; }, get defaultThreadEffort() { return defaultThreadEffort; },
  get defaultServiceTier() { return defaultServiceTier; }, get requestAbort() { return requestAbort; },
  get activeTurn() { return activeTurn; }, set activeTurn(value) { activeTurn = value; },
  get admissionAbort() { return admissionAbort; }, set admissionAbort(value) { admissionAbort = value; },
  get pendingHandoff() { return pendingHandoff; }, set pendingHandoff(value) { pendingHandoff = value; },
};
async function runTurn(content: string): Promise<void> {
  await reloadCodexAuthIfChanged(true);
  return continueTurn(content, { args, emitMarker, get signal() { return requestAbort?.signal; },
    recoverAuthClient,
    recoverUpdatedClient: async () => {
      if (isAgentPlanExecutor(activeExecutor)) return false;
      const next = await client.openUpdated(modelExecutorEnv(activeExecutor));
      if (!next) return false;
      if (!await client.closeAndWait()) { next.close(); return false; }
      await replaceCodexAuthClient(next);
      return true;
    },
    runSingleTurn: (text, autoContinue, attempted, forced) => runSingleTurn(turnContext, text, autoContinue, attempted, forced) });
}

/**
 * refresh token 被其它长期进程轮换后，旧 app-server 只会继续使用内存中的
 * 失效凭据。关闭并恢复同一 thread，让新进程重新读取磁盘认证；不创建新线程。
 */
async function recoverAuthClient(): Promise<void> {
  if (authReloadInFlight) return authReloadInFlight;
  return replaceCodexAuthClient();
}

async function replaceCodexAuthClient(initialized?: AppServerClient): Promise<void> {
  if (activeExecutor !== 'codex-app') throw new Error('当前执行器不是 Codex');
  const stale = client;
  if (!initialized && !await stale.closeAndWait()) throw new Error('Previous Codex auth process did not exit');
  client = initialized ?? createModelAppClient(activeExecutor, args.cwd, args.codexBin, args.traexBin);
  client.onRequest(handleServerRequest);
  client.onNotification(handleNotification);
  threadReady = false;
  if (!initialized) await client.initialize();
  await loadDefaultThreadModel();
  clientAuthStamp = readCodexAuthFileStamp();
}

/**
 * Load shared auth at the next turn boundary. Rotating one token must not
 * restart every idle session's app-server at once. Resume the existing thread.
 */
async function reloadCodexAuthIfChanged(turnBoundary = false): Promise<void> {
  if (activeExecutor !== 'codex-app' || activeTurn || !turnBoundary && processing) return;
  if (authReloadInFlight) return authReloadInFlight;
  const latest = readCodexAuthFileStamp();
  if (sameCodexAuthFileStamp(clientAuthStamp, latest)) return;
  authReloadInFlight = (async () => {
    await replaceCodexAuthClient();
    await ensureThread(defaultThreadModel);
    persistExecutor();
  })();
  try {
    await authReloadInFlight;
  } finally {
    authReloadInFlight = undefined;
  }
}

async function drainQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    while (queue.length > 0) {
      const next = queue.shift()!;
      modelSwitch.started(next);
      currentRequestContent = next;
      requestReconfigured = false;
      requestAbort = new AbortController();
      mixedEffects = false;
      try {
        if (mixedRouter) await mixedRouter.run({ dataDir: config.session.dataDir, sessionId: args.sessionId,
          signal: requestAbort.signal, catalog: () => fetchTraexCatalog(args.traexBin, args.cwd),
          safe: () => !mixedEffects, metrics: () => ({ firstTokenMs: mixedFirstTokenMs }),
          completed: () => readSessionModelRuntime(config.session.dataDir, args.sessionId)?.phase === 'completed',
          run: async () => {
            mixedAttemptStarted = Date.now(); mixedFirstTokenMs = undefined;
            await runTurn(next);
          },
          notice: content => emitMarker('progress', { content, routingNotice: true, startedAtMs: Date.now(), updatedAtMs: Date.now() }) });
        else await runWithTraexFallback({ dataDir: config.session.dataDir, sessionId: args.sessionId,
          cwd: args.cwd, codexBin: args.codexBin, executor: () => activeExecutor, run: () => runTurn(next),
          signal: requestAbort.signal,
          notice: content => emitMarker('progress', { content, startedAtMs: Date.now(), updatedAtMs: Date.now() }) });
      } catch (err: any) {
        if (requestReconfigured) continue;
        const requested = readSessionModel(config.session.dataDir, args.sessionId);
        const runtime = readSessionModelRuntime(config.session.dataDir, args.sessionId);
        if (runtime?.phase !== 'failed' || runtime.revision !== requested?.revision) {
          writeSessionModelRuntime(config.session.dataDir, { sessionId: args.sessionId, pid: process.pid,
            threadId, phase: 'failed', revision: requested?.revision,
            selection: runtime?.selection ? { ...runtime.selection, executor: activeExecutor } : undefined });
        }
        const message = err?.name === 'AbortError' ? 'TraeX 选模等待已取消。' : `Codex App runner error: ${err?.message ?? err}`;
        writeLine(message);
        emitMarker('final', {
          turnId: `codex-app-error-${Date.now()}`,
          content: message,
          startedAtMs: Date.now(),
          completedAtMs: Date.now(),
        });
      } finally { requestAbort = undefined; requestReconfigured = false; }
      prompt();
    }
  } finally {
    processing = false;
  }
}

const modelNotice = (content: string, failed = false) => emitMarker(failed ? 'final' : 'progress', {
  content, startedAtMs: Date.now(), updatedAtMs: Date.now(), completedAtMs: failed ? Date.now() : undefined });
const modelSwitch = new SessionModelTurnSwitch({ active: () => activeTurn, processing: () => processing,
  currentContent: () => currentRequestContent, reconfiguring: value => { requestReconfigured = value; },
  abortAdmission: () => { requestAbort?.abort(); admissionAbort?.abort(); }, enqueue: enqueueNextTurn,
  removeQueued: content => { const index = queue.indexOf(content); if (index >= 0) queue.splice(index, 1); },
  interrupt: turn => client.request('turn/interrupt', { threadId, turnId: turn.turnId }), notice: modelNotice });
const modelInput = new SessionModelInput({ dataDir: config.session.dataDir, sessionId: args.sessionId,
  defaults: () => ({ executor: activeExecutor, model: defaultThreadModel ?? '', effort: defaultThreadEffort ?? 'xhigh', serviceTier: defaultServiceTier }),
  models: executor => mixedPolicy ? Promise.resolve(mixedModels(mixedPolicy)) : executorModels(executor, args.cwd, args.codexBin, process.env, args.traexBin),
  deliver: (content, changed) => {
    if (processing && dualAccount() && (planExecCommand(content) !== undefined || activeTurn?.modelRuntime?.selection?.planExec)) return enqueueNextTurn(content);
    // 跨账户只排入新消息，不打断旧任务，也不把旧请求拼给新账户。
    const target = dualAccount() && readSessionModel(config.session.dataDir, args.sessionId)?.executor;
    if (target && target !== activeExecutor) return enqueueNextTurn(content);
    const runtime = activeTurn?.modelRuntime;
    const desired = changed && runtime?.liveSettings && runtime.liveUpdate?.status !== 'deferred'
      ? readSessionModel(config.session.dataDir, args.sessionId) : undefined;
    if (changed && !(desired?.executor === 'codex-app' && desired.routingMode !== 'adaptive')) modelSwitch.schedule(content);
    else handleUserMessage(content);
  }, notice: modelNotice });

async function main(): Promise<void> {
  if (mixedPolicy?.keepSessionRoute) rememberSuccessfulRoute(config.session.dataDir, args.sessionId);
  client.onRequest(handleServerRequest);
  client.onNotification(handleNotification);
  await client.initialize();
  await loadDefaultThreadModel();
  clientAuthStamp = activeExecutor === 'codex-app' ? readCodexAuthFileStamp() : undefined;
  if (admission && !mixedPolicy && activeExecutor === 'traex') {
    try { await admission.refresh(); defaultThreadModel = admission.choose() ?? defaultThreadModel; }
    catch { writeLine('[traex-adaptive] 模型目录暂不可用，将在收到请求后自动刷新。'); }
  }
  const hookTrustIssue = await currentHookTrustIssue();
  if (hookTrustIssue) writeLine(`[codex-app] ${hookTrustIssue}`);
  let startupError: unknown;
  let deferredThread = false;
  const last = readSessionModelRuntime(config.session.dataDir, args.sessionId);
  const previous = last?.selection;
  const binding = codexStartupBinding(readSessionModel(config.session.dataDir, args.sessionId),
    activeExecutor, !!mixedPolicy || !!planRoot, activeHookTrust);
  if (deferredPlanMigration) {
    // 旧套餐执行器会话保持原绑定，等新会话或下一次追问再切换到 TraeX。
    deferredThread = true;
    writeLine(`[codex-app] 保留旧执行器 ${priorExecutor?.executor ?? ''} 的会话绑定，下一次追问再切换到 ${activeExecutor}。`);
  } else {
    try {
      const model = planSelection?.executor === activeExecutor ? planSelection.model
        : planRoot ? mixedPolicy?.routes.find(route => route.executor === activeExecutor && route.model === previous?.model)?.model
        ?? mixedPolicy?.routes.find(route => route.executor === activeExecutor)?.model
        : pinned?.executor === activeExecutor ? pinned.model : previous?.model;
      try {
        await ensureThread(model ?? defaultThreadModel, false, binding);
        persistExecutor();
      } catch (error) {
        // TraeX 空线程在启动阶段不新建线程，保留到下一次追问再创建。
        if (activeExecutor === 'traex' && isMissingThreadRolloutError(error)) deferredThread = true;
        else throw error;
      }
    } catch (error) {
      // Stay alive: exiting here lets worker crash recovery eventually start a
      // fresh CLI. Subsequent user input reports the failure and retries resume.
      startupError = error;
      writeLine(`[codex-app] ${asError(error).message}`);
    }
  }
  const sameThread = last?.threadId === threadId && previous?.executor === activeExecutor;
  const readySelection = deferredThread || startupError ? previous : binding ? binding.selection ?? (sameThread ? previous : undefined)
    : planSelection?.executor === activeExecutor ? { executor: activeExecutor, model: planSelection.model, effort: planSelection.effort, serviceTier: 'default' } : undefined;
  writeSessionModelRuntime(config.session.dataDir, { sessionId: args.sessionId, pid: process.pid,
    threadId: deferredPlanMigration ? priorExecutor?.threadId : threadId, phase: startupError ? 'failed' : 'ready',
    revision: startupError || deferredThread ? undefined : binding?.revision,
    selection: readySelection ?? (defaultThreadModel && defaultThreadEffort ? { executor: activeExecutor, hookTrust: activeHookTrust, model: defaultThreadModel,
      effort: defaultThreadEffort, serviceTier: defaultServiceTier } : undefined) });
  if (startupError) {
    writeLine(args.locale === 'zh'
      ? '原会话暂时无法恢复，已保留原绑定；修复后可重试，未创建替代会话。'
      : 'Stored conversation unavailable; original binding preserved. Retry after repair.');
  } else if (deferredThread) {
    writeLine(args.locale === 'zh'
      ? '已保留原会话绑定；下一次追问时再切换执行器。'
      : 'Original conversation binding preserved; executor switches on the next user follow-up.');
  } else {
    writeLine(connectionNotice(activeExecutor, !!args.threadId, args.locale));
  }
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  const input = new AppRunnerInput(content => modelInput.receive(content), interruptActiveTurn);
  process.stdin.on('data', data => input.handleInput(data));
  prompt();
}

process.on('SIGTERM', () => {
  client.close();
  process.exit(0);
});

process.on('SIGINT', () => {
  client.close();
  process.exit(130);
});

main().catch(err => {
  console.error(err?.stack ?? err?.message ?? err);
  process.exit(1);
});
