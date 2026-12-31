/** 机器人隔离的 Agent Plan 快照；目录后台读取，卡片同步复用，沿用原补刷队列。 */
import { byteCloudPlanLines, byteCloudPriorityLines, readByteCloudPlan, seatModelFor } from './bytecloud-agent-plan.js';
import { sessionPlanSpeed } from './session-plan-speed.js';
import { agentPlanExecutors, agentPlanRoot, isAgentPlanExecutor } from './agent-plan-provider.js';
import { arkPlanTokenLines, arkPlanTopicUsage, readArkPlanQuota } from './ark-plan-usage.js';
import { planReturnThread } from './agent-plan-context.js';
import type { ModelExecutor } from './model-executor.js';
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { expandHomePath } from '../utils/working-dir.js';
import { getSession, listSessions } from './session-store.js';
import { readSessionExecutor, sessionModelStatus } from './session-model-store.js';
import { readMixedPolicy } from './mixed-model-policy.js';
import { MixedModelRouter } from './mixed-model-router.js';
import { readTraexAdaptivePolicy } from './traex-adaptive-model.js';
import type { TraexCatalogModel } from './traex-model-catalog.js';
import { agentPlanModels, agentPlanRouteKey, agentPlanModelStatus } from './agent-plan-models.js';
import { agentPlanBillingLines, readAgentPlanBill, readAgentPlanSettings } from './agent-plan-billing.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { readCodexSessionStatistics } from './codex-session-statistics.js';
import { readTraexPlanTelemetry, type TraexWeeklyQuota } from './traex-plan-telemetry.js';
import { fetchReferencePrices, referencePriceLabel, rememberPlanPrices, type PriceSnapshot } from './agent-plan-prices.js';
import { readPlanGuardReceipt } from './agent-plan-guard-state.js';
import { readWorkdayBudget, workdayBudgetSummary } from './agent-plan-workday-budget.js';
import { readThreadReferenceCost, threadCostLines } from './agent-plan-cost.js';

interface CatalogSnapshot {
  source: string;
  models: TraexCatalogModel[];
  nextAt: number;
  updatedAt?: number;
  pending?: boolean;
  failed?: boolean;
  weekly?: TraexWeeklyQuota;
}
const catalogs = new Map<string, CatalogSnapshot>();
const cardSignatures = new Map<string, { signature: string; controls?: string; renderedAt: number }>();
const tokens = new Map<string, { nextAt: number; label: string }>();
const prices = new Map<string, { nextAt: number; data?: PriceSnapshot; pending?: boolean; failed?: boolean }>();

/** 价格表每六小时更新一次，与每分钟的模型目录分离；认证失败仅影响参考价。 */
export function pricesFor(appId: string, env: NodeJS.ProcessEnv, now: number, plan?: { root: string; models: string[] }): PriceSnapshot | undefined {
  let snapshot = prices.get(appId);
  if (!snapshot) { snapshot = { nextAt: 0 }; prices.set(appId, snapshot); }
  if (!snapshot.pending && now >= snapshot.nextAt) {
    const target = snapshot; target.pending = true; target.nextAt = now + 6 * 3600000;
    void fetchReferencePrices(env).then(data => {
      target.data = data; target.failed = false;
      if (plan) rememberPlanPrices(plan.root, data, plan.models);
    }, () => {
      target.failed = true; target.nextAt = Date.now() + 5 * 60000;
    }).finally(() => { target.pending = false; });
  }
  return snapshot.data;
}

/** 只统计本机器人的活跃且存活的排队回执，零仅表示本 bot 无观测请求，不表示全局空闲。 */
function botQueueCounts(dir: string, appId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const session of listSessions()) {
    if (session.larkAppId !== appId || session.status !== 'active' || session.adoptedFrom) continue;
    const state = sessionModelStatus(dir, session.sessionId), runtime = state.runtime;
    if (!state.runnerAlive || runtime?.phase !== 'running' || runtime.routing?.state !== 'queued' || !runtime.selection) continue;
    const key = agentPlanRouteKey(runtime.selection);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** 每个账号配置最多每分钟查一次；请求失败保留旧值并明确标旧，不能冒充实时值。 */
function catalogFor(appId: string, dir: string, cwd: string, env: NodeJS.ProcessEnv, now: number): CatalogSnapshot {
  const key = `${dir}:${appId}`, bin = env.TRAEX_APP_SERVER_BIN || 'traex';
  const source = JSON.stringify([bin, cwd, env]);
  let snapshot = catalogs.get(key);
  if (!snapshot || snapshot.source !== source) {
    snapshot = { source, models: [], nextAt: 0 };
    if (catalogs.size >= 32) catalogs.delete(catalogs.keys().next().value!);
    catalogs.set(key, snapshot);
  }
  if (!snapshot.pending && now >= snapshot.nextAt) {
    snapshot.pending = true;
    snapshot.nextAt = now + 60_000;
    const target = snapshot;
    void readTraexPlanTelemetry(bin, cwd, env).then(({ models, weekly }) => {
      target.models = models; target.weekly = weekly; target.updatedAt = Date.now(); target.failed = false;
    }, () => { target.failed = true; }).finally(() => { target.pending = false; });
  }
  return snapshot;
}

/** 当前原生线程的真实累计量；缓存属于输入，不在总量中重复相加。 */
function tokenLine(id: string, now: number): string {
  const session = getSession(id), state = sessionModelStatus(config.session.dataDir, id);
  const thread = state.runtime?.threadId ?? session?.cliSessionId;
  const key = `${config.session.dataDir}:${id}:${state.runtime?.selection?.executor}:${thread}`;
  const cached = tokens.get(key);
  if (cached && now < cached.nextAt) return cached.label;
  const path = resolveSessionTranscriptPath({ cliId: (state.runtime?.selection?.executor ?? session?.cliId) === 'traex' ? 'traex' : 'codex',
    sessionId: id, cliSessionId: thread, cwd: session?.workingDir, fresh: true });
  const stats = path ? readCodexSessionStatistics(path.path, now) : undefined;
  const count = (value?: number) => value === undefined ? '—' : value.toLocaleString('en-US');
  const hit = stats?.inputTokens && stats.cachedTokens !== undefined && stats.cachedTokens <= stats.inputTokens
    ? ` · 命中率 ${(stats.cachedTokens / stats.inputTokens * 100).toFixed(1)}%` : '';
  const label = stats ? `当前线程 Token · 输入 ${count(stats.inputTokens)} · 输出 ${count(stats.outputTokens)} · 缓存 ${count(stats.cachedTokens)}（含于输入）${hit}`
    : '当前线程 Token · 暂未读取到用量';
  if (tokens.size >= 512) tokens.delete(tokens.keys().next().value!);
  tokens.set(key, { nextAt: now + (stats ? 60_000 : 15_000), label });
  return label;
}

/** 会话和机器人都必须匹配；不替代理由不明的第三方接管会话展示账号信息。 */
export function sessionAgentPlanView(dir: string, id: string, now = Date.now()) {
  const session = getSession(id), appId = session?.larkAppId;
  if (!session || !appId || session.status !== 'active' || session.adoptedFrom) return;
  const settings = readAgentPlanSettings(dir, appId);
  if (!settings) return;
  const bot = getBot(appId).config;
  const cli = session.cliId ?? bot.cliId;
  const companyEnabled = bot.env?.ARK_AGENT_PLAN_BYTECLOUD_APP_ID === appId;
  if (session.wrapperCli || bot.wrapperCli || (cli !== 'codex-app' && !(cli === 'traex' && companyEnabled))) return;
  const env = { ...process.env, ...bot.env }, cwd = expandHomePath(bot.workingDir ?? config.daemon.workingDir);
  const scopedEnv = { ...env, BOTMUX_LARK_APP_ID: appId };
  const root = agentPlanRoot(scopedEnv), state = sessionModelStatus(dir, id);
  const policy = readMixedPolicy(scopedEnv);
  const compact = !!policy?.explicitFallbackOnly;
  const company = companyEnabled ? readByteCloudPlan(appId, scopedEnv, now) : undefined;
  const companyLines = companyEnabled ? byteCloudPlanLines(company, now, compact) : undefined;
  const priority = companyEnabled && !compact ? byteCloudPriorityLines(scopedEnv, company?.models) : undefined;
  const speed = sessionPlanSpeed(state.runtime?.metrics, state.runtime?.selection?.executor, compact);
  const health = policy && env.MIXED_MODEL_HEALTH_FILE
    ? new MixedModelRouter(policy, env.MIXED_MODEL_HEALTH_FILE).read() : {};
  if (root && policy) {
    const usesTraex = policy.routes.some(route => route.executor === 'traex');
    const snapshot = usesTraex ? catalogFor(appId, dir, cwd, env, now) : undefined;
    const fresh = snapshot ? (!snapshot.failed && snapshot.updatedAt !== undefined && now - snapshot.updatedAt < 120_000) : true;
    const routeKey = (route: (typeof policy.routes)[number]) =>
      agentPlanRouteKey({ executor: route.executor, model: route.model, effort: route.effort });
    const running = state.runtime?.selection;
    const current = running && policy.routes.some(route => agentPlanRouteKey(running) === routeKey(route)) ? running : undefined;
    const choices = agentPlanModels(snapshot?.models ?? [], policy, health,
      policy.modelOrder ?? policy.routes.map(route => route.policyModel), current, now, { policyOnly: true });
    const thread = state.runtime?.threadId;
    const threads = new Map<string, ModelExecutor>();
    const trackedPlanExecutor = (executor?: ModelExecutor) =>
      isAgentPlanExecutor(executor) || (executor === 'traex' && usesTraex);
    if (compact) {
      const binding = readSessionExecutor(dir, id);
      if (Array.isArray(binding?.planThreads)) {
        for (const ref of binding.planThreads) if (ref && trackedPlanExecutor(ref.executor)) threads.set(ref.threadId, ref.executor);
      }
      if (binding && trackedPlanExecutor(binding.executor)) threads.set(binding.threadId, binding.executor);
      for (const executor of agentPlanExecutors) {
        const prior = planReturnThread(root, id, executor, expandHomePath(session.workingDir ?? cwd));
        if (prior) threads.set(prior, executor);
      }
      if (thread && current?.executor && trackedPlanExecutor(current.executor)) threads.set(thread, current.executor);
    }
    const guard = compact ? readPlanGuardReceipt(root, id) : undefined;
    const workdayBudget = compact ? readWorkdayBudget(root, appId, now) : undefined;
    const priceScope = { root, models: policy.routes.map(row => row.model) };
    const usage = compact ? arkPlanTopicUsage(root, threads, thread, pricesFor(`${dir}:${appId}`, scopedEnv, now, priceScope),
      state.runnerAlive && state.runtime?.phase === 'running', now)
      : arkPlanTokenLines(root, current?.executor, thread);
    const currentId = current ? agentPlanRouteKey(current) : '';
    const quota = readArkPlanQuota(root, scopedEnv, now);
    const queues = botQueueCounts(dir, appId);
    const weekly = snapshot?.weekly && (!snapshot.weekly.resetAt || snapshot.weekly.resetAt > now) ? snapshot.weekly : undefined;
    for (const row of choices.rows) {
      row.botQueued = queues.get(row.id) ?? 0;
      if (weekly) row.sharedQuota = weekly;
    }
    const active = listSessions().filter(row => row.larkAppId === appId && row.status === 'active' && !row.adoptedFrom).length;
    const modelOrder = (policy.modelOrder ?? policy.routes.map(route => route.model)).map(name =>
      policy.routes.find(route => route.model === name || route.policyModel === name)?.model ?? name);
    return { appId, rootId: session.rootMessageId, settings, ...choices, fresh, planSource: '方舟套餐', traexRows: [],
      quotaLine: companyLines?.headline ?? quota[0] ?? '方舟套餐 AFP · 暂无有效授权快照',
      billing: policy.explicitFallbackOnly ? [] : ['方舟 Agent Plan · 两个驱动共用套餐额度'],
      cost: companyLines ? [] : quota.slice(1), companyLines: companyLines?.details, priority, speed,
      factors: company?.models, canSwitch: true, tokens: usage.summary, tokenBreakdown: usage.breakdown,
      cacheDetails: usage.cacheDetails, context: usage.context, createdAt: session.createdAt, runtimeSeconds: usage.runtimeSeconds,
      usageGuard: guard && now - guard.at <= 86_400_000 && guard.threadId === thread
        ? { at: guard.at, result: guard.result } : undefined,
      workdayBudget: workdayBudget && workdayBudgetSummary(workdayBudget, now),
      modelOrder,
      selectionRevision: state.desired?.revision, currentEffort: current?.effort,
      runtimePhase: state.runtime?.phase,
      currentId, current: choices.rows.find(row => row.id === currentId),
      adaptive: policy.explicitFallbackOnly ? state.desired?.explicitAutoFallback === true && state.desired.routingMode === 'adaptive'
        : state.desired?.routingMode !== 'fixed' || !current, canAutomate: true, explicitFallbackOnly: policy.explicitFallbackOnly,
      queue: '上游排队人数未提供', catalogLabel: `套餐候选 · 本机器人活跃会话 ${active} 个`,
    };
  }
  const snapshot = catalogFor(appId, dir, cwd, env, now);
  const adaptive = readTraexAdaptivePolicy(env, true);
  const pending = ['selecting', 'waiting'].includes(state.runtime?.routing?.state ?? '');
  const current = pending ? undefined : state.runtime?.selection;
  const choices = agentPlanModels(snapshot.models, policy, health, adaptive?.models ?? [], current, now);
  const fresh = !snapshot.failed && snapshot.updatedAt !== undefined && now - snapshot.updatedAt < 120_000;
  const weekly = snapshot.weekly && (!snapshot.weekly.resetAt || snapshot.weekly.resetAt > now) ? snapshot.weekly : undefined;
  const queues = botQueueCounts(dir, appId);
  for (const row of choices.rows) { row.sharedQuota = weekly; row.botQueued = queues.get(row.id) ?? 0; }
  const currentId = current ? agentPlanRouteKey(current) : '';
  const routing = state.runtime?.routing;
  const queued = state.runnerAlive && state.runtime?.phase === 'running' && routing?.state === 'queued';
  const priceKey = `${dir}:${appId}`;
  const pricing = pricesFor(priceKey, env, now);
  const priceUnavailable = prices.get(priceKey)?.failed;
  const path = pricing ? resolveSessionTranscriptPath({ cliId: (state.runtime?.selection?.executor ?? session?.cliId) === 'traex' ? 'traex' : 'codex',
    sessionId: id, cliSessionId: state.runtime?.threadId ?? session.cliSessionId, cwd: session.workingDir, fresh: true }) : undefined;
  const cost = pricing && path ? readThreadReferenceCost(path.path, pricing, now) : undefined;
  const bill = readAgentPlanBill(dir, appId, now);
  const money = agentPlanBillingLines(settings, bill);
  const quotaLine = weekly ? `TraeX 内部周额度 · 剩余 ${weekly.remainingPercent}%`
    + (weekly.remaining !== undefined && weekly.limit !== undefined ? `（${weekly.remaining}/${weekly.limit}）` : '')
    + (weekly.resetAt ? ` · ${new Date(weekly.resetAt + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ')} 重置` : '')
    + (fresh ? '' : ' · 旧快照') : 'TraeX 内部周额度暂不可读';
  const traexRows = snapshot.models.map(model => {
    const row = choices.rows.find(row => row.id === `traex:${model.model}`);
    return { id: `traex:${model.model}`, label: `TraeX · ${model.displayName ?? model.model}`, current: `traex:${model.model}` === currentId,
      status: agentPlanModelStatus(row ?? { catalog: model, blocked: false,
        sharedQuota: weekly, botQueued: queues.get(`traex:${model.model}`) ?? 0 }),
      price: pricing ? referencePriceLabel(model.model, pricing.prices) : priceUnavailable ? '参考价格暂不可读' : '参考价格读取中',
      factor: seatModelFor(company?.models, model.model)?.factor,
      restricted: policy?.gatewayOnlyModels?.includes(model.model) === true };
  }).sort((a, b) => Number(b.current) - Number(a.current));
  return { appId, rootId: session.rootMessageId, settings, ...choices, fresh, planSource: undefined, traexRows, quotaLine: companyLines?.headline ?? quotaLine,
    companyLines: companyLines ? [...companyLines.details, quotaLine] : undefined, factors: company?.models, priority, speed, canSwitch: cli === 'codex-app',
    billing: companyEnabled ? [] : bill ? money : [money[0].replace('计费口径待确认', '参考计价')],
    cost: pricing ? threadCostLines(cost, pricing) : [priceUnavailable ? 'Kaboo 参考价格暂不可读' : 'Kaboo 参考价格读取中'],
    tokens: tokenLine(id, now),
    currentId, current: choices.rows.find(row => row.id === currentId),
    adaptive: (state.desired ?? current)?.routingMode === 'adaptive',
    canAutomate: !!policy || !!adaptive,
    queue: queued ? `本轮排队${routing.position === undefined ? '（位置未提供）' : `第 ${routing.position} 位`}` : '本轮无排队回执',
    catalogLabel: snapshot.updatedAt ? `目录 ${new Date(snapshot.updatedAt + 8 * 3600000).toISOString().slice(11, 16)} 北京时间${fresh ? '' : ' · 旧快照，暂不可切换'}`
      : snapshot.pending ? '目录读取中' : '目录暂不可用',
  };
}
export type SessionAgentPlanView = NonNullable<ReturnType<typeof sessionAgentPlanView>>;

function compactCardControls(view: SessionAgentPlanView | undefined): string | undefined {
  if (!view || !('explicitFallbackOnly' in view) || !view.explicitFallbackOnly) return;
  return JSON.stringify([view.currentId, view.currentEffort, view.selectionRevision, view.runtimePhase, view.adaptive,
    view.quotaLine.startsWith('月额度待同步'), view.usageGuard, view.rows.map(row => [row.id, row.blocked, row.catalog?.quota.state,
      row.model.defaultReasoningEffort, row.model.supportedReasoningEfforts])]);
}

/** 记录本次出卡快照，只有可见内容变化才触发后台补刷。 */
export function rememberAgentPlanCard(dir: string, id: string, card: string, view?: SessionAgentPlanView, now = Date.now()): void {
  const key = `${dir}:${id}:${card}`;
  if (cardSignatures.size >= 512) cardSignatures.delete(cardSignatures.keys().next().value!);
  cardSignatures.set(key, { signature: JSON.stringify(view) ?? '', controls: compactCardControls(view), renderedAt: now });
}

/** 与模型、Token、额度补刷共用串行 PATCH，不新建定时器或替换卡片身份。 */
export function sessionAgentPlanNeedsRefresh(dir: string, id: string, card: string, now = Date.now()): boolean {
  try {
    const view = sessionAgentPlanView(dir, id, now);
    const last = cardSignatures.get(`${dir}:${id}:${card}`);
    const controls = compactCardControls(view);
    // 选项、实际模型和待生效设置可即时刷新，动态用量最多每分钟补刷。
    if (controls !== undefined && last?.controls === controls && now - last.renderedAt < 60_000) return false;
    return (JSON.stringify(view) ?? '') !== (last?.signature ?? '');
  } catch { return false; }
}
