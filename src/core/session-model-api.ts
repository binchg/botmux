import { invalidateGlobalConfigCache, readGlobalConfig } from '../global-config.js';
import { getAllBots } from '../bot-registry.js';
import { ipcRoute, readJsonBody, jsonRes } from './dashboard-ipc-server.js';
import { findActiveBySessionId, listActiveSessions } from './worker-pool.js';
import * as sessions from '../services/session-store.js';
import { config } from '../config.js';
import { listCodexAppModels } from '../services/codex-app-threads.js';
import { executorModels } from '../services/model-executor.js';
import { dualAccount } from '../services/company-traex.js';
import { arkMenuIssue } from '../services/ark-menu-health.js';
import { mixedModels, readMixedPolicy, rankMixedRoutes, mixedRouteId, retainedPlanRoute } from '../services/mixed-model-policy.js';
import { MixedModelRouter } from '../services/mixed-model-router.js';
import { fetchTraexCatalog } from '../services/traex-model-catalog.js';
import { normalizeSessionExecutor, validateModelSelection } from '../services/session-model-selection.js';
import { readSessionModel, readSessionModelRuntime, readSuccessfulRoute, sessionModelStatus, writeSessionModel } from '../services/session-model-store.js';
import type { Session } from '../types.js';
import { deferLegacyRunnerReload, requestLiveModelSwitch } from '../services/session-live-model-switch.js';
import { requestSessionModelCardRefresh } from '../services/session-model-card-refresh.js';

export function assertSessionModelScope(session: Session | undefined, appId: string, adopted = false): asserts session is Session {
  if (!session || session.larkAppId !== appId) throw new Error('session_not_found');
  if (session.status !== 'active') throw new Error('session_not_active');
  if (session.cliId !== 'codex-app') throw new Error('session_model_requires_codex_app');
  if (adopted) throw new Error('adopt_model_switch_unsupported');
}

/** 专属套餐和个人额度禁用策略在会话休眠、没有 worker 配置时仍然生效。 */
function sessionRoutingEnv(appId: string, liveEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...liveEnv };
  // 继承自启动进程的双账户菜单不能改变其他机器人的模型目录。
  if (env.TRAEX_COMPANY_MENU_APP_ID !== appId) delete env.TRAEX_COMPANY_MENU_APP_ID;
  const configured = getAllBots().find(bot => bot.config.larkAppId === appId)?.config.env;
  if (!configured?.ARK_AGENT_PLAN_ROOT && configured?.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX !== '1'
    && configured?.TRAEX_COMPANY_MENU_APP_ID !== appId) return env;
  return { ...env, ...configured, BOTMUX_LARK_APP_ID: appId };
}

let registered = false;
let modelApiAppId = '';
function modelBin(env: NodeJS.ProcessEnv, liveBin?: string): string | undefined {
  return liveBin ?? (dualAccount(env) ? getAllBots().find(bot => bot.config.larkAppId === modelApiAppId)?.config.cliPathOverride : undefined);
}
export function registerSessionModelApi(appId: string): void {
  modelApiAppId = appId;
  if (registered) return;
  registered = true;
  ipcRoute('POST', '/api/hooks/reload', (req, res) => {
    // 修复单个会话时只排队该运行器，保留同机器人其他会话的执行进程。
    const sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId');
    if (sessionId) {
      try { scope(sessionId); }
      catch (e) { jsonRes(res, 409, { ok: false, error: (e as Error).message }); return; }
    }
    invalidateGlobalConfigCache();
    const hookTrust = readGlobalConfig().hookTrust;
    const queued: string[] = [], failed: string[] = [];
    if (!hookTrust) { jsonRes(res, 409, { ok: false, error: 'global_hook_policy_not_set' }); return; }
    for (const live of listActiveSessions()) {
      const s = live.session;
      if (sessionId && s.sessionId !== sessionId) continue;
      if (s.larkAppId !== modelApiAppId || s.status !== 'active' || !['codex-app','codex','traex'].includes(s.cliId ?? '') || live.adoptedFrom || live.initConfig?.adoptMode) continue;
      try {
        if (!live.worker || live.worker.killed) throw new Error('worker_unavailable');
        // 指定旧会话且 Hook 策略未变时，等原进程完全消费追问队列再升级。
        if (!sessionId || !deferLegacyRunnerReload(config.session.dataDir, live, hookTrust)) {
          live.worker.send({ type: 'reload_app_runner_when_idle' });
        }
        queued.push(s.sessionId);
        // 定向重载后给运行器留出恢复时间，再走原卡串行队列。全局重载仍按批次刷新。
        if (sessionId && s.cliId === 'codex-app') {
          const app = modelApiAppId, worker = live.worker;
          setTimeout(() => {
            if (worker.killed || live.worker !== worker || !listActiveSessions().includes(live)) return;
            requestSessionModelCardRefresh(app, sessionId);
          }, 3000).unref();
        }
      } catch { failed.push(s.sessionId); }
    }
    jsonRes(res, 200, { ok: true, hookTrust, queued, failed });
  });
  const scope = (id: string) => {
    const live = findActiveBySessionId(id), session = live?.session ?? sessions.getSession(id);
    assertSessionModelScope(session, modelApiAppId, !!(live?.adoptedFrom || live?.initConfig?.adoptMode));
    return { live, session };
  };
  ipcRoute('GET', '/api/sessions/:sessionId/model', (_req, res, params) => {
    try { scope(params.sessionId); jsonRes(res, 200, { ok: true, ...sessionModelStatus(config.session.dataDir, params.sessionId), globalHookTrust: readGlobalConfig().hookTrust ?? null }); }
    catch (e) { jsonRes(res, 409, { ok: false, error: (e as Error).message }); }
  });
  ipcRoute('GET', '/api/sessions/:sessionId/model/routes', async (_req, res, params) => {
    try {
      const { live } = scope(params.sessionId);
      const env = sessionRoutingEnv(modelApiAppId, live?.initConfig?.env);
      const policy = readMixedPolicy(env), path = env.MIXED_MODEL_HEALTH_FILE;
      if (!policy || !path) throw new Error('mixed_routing_not_enabled');
      let catalog: Awaited<ReturnType<typeof fetchTraexCatalog>> = [];
      let catalogAvailable = true;
      try { if (policy.routes.some(route => route.executor === 'traex')) catalog = await fetchTraexCatalog(); } catch { catalogAvailable = false; }
      const health = new MixedModelRouter(policy, path).read();
      const ranked = rankMixedRoutes(policy, catalog, health);
      const recent = policy.keepSessionRoute ? readSuccessfulRoute(config.session.dataDir, params.sessionId) : undefined;
      const desired = readSessionModel(config.session.dataDir, params.sessionId);
      const automaticFallback = desired?.routingMode !== 'fixed' && (!policy.explicitFallbackOnly || desired?.explicitAutoFallback === true);
      const selected = policy.explicitFallbackOnly && !automaticFallback
        ? retainedPlanRoute(policy, desired ?? recent ?? readSessionModelRuntime(config.session.dataDir, params.sessionId)?.selection)
        : ranked[0];
      jsonRes(res, 200, { ok: true, strategy: policy.explicitFallbackOnly ? 'session_model_explicit_fallback' : 'original_capability_order_actual_admission_bounded_fallback',
        ...(policy.explicitFallbackOnly ? { automaticFallback } : {}),
        maxAttempts: policy.explicitFallbackOnly && !automaticFallback ? 1 : policy.maxAttempts,
        cooldownMs: policy.cooldownMs, queueAdmissionVerified: false, catalogAvailable,
        executorOrder: policy.executorOrder ?? null,
        continuation: recent && policy.routes.some(route => mixedRouteId(route) === mixedRouteId(recent))
          ? { route: mixedRouteId(recent), threadId: recent.threadId } : null,
        selected: selected ? mixedRouteId(selected) : null,
        routes: policy.routes.map(route => ({ ...route, id: mixedRouteId(route),
          rank: ranked.indexOf(route) < 0 ? null : ranked.indexOf(route) + 1, health: health[mixedRouteId(route)] ?? null })) });
    } catch (error) { jsonRes(res, 409, { ok: false, error: (error as Error).message }); }
  });
  ipcRoute('GET', '/api/sessions/:sessionId/model/list', async (req, res, params) => {
    try {
      const { live, session } = scope(params.sessionId);
      const selected = new URL(req.url!, 'http://localhost').searchParams.get('executor')
        ?? readSessionModel(config.session.dataDir, params.sessionId)?.executor ?? 'codex-app';
      const executor = normalizeSessionExecutor(selected);
      const env = sessionRoutingEnv(modelApiAppId, live?.initConfig?.env);
      const mixed = readMixedPolicy(env);
      const models = mixed ? mixedModels(mixed) : await executorModels(executor, session.workingDir, modelBin(env, live?.initConfig?.cliPathOverride), env);
      const arkIssue = dualAccount(env) ? arkMenuIssue(modelApiAppId) : undefined;
      jsonRes(res, 200, { ok: true, executor, mixed: !!mixed, ...(arkIssue ? { arkIssue } : {}),
        models: models.map(m => ({ model: mixed ? m.id : (m.companyRoute ? m.id : undefined) ?? m.configName ?? m.model,
        executor: m.executor ?? executor, displayName: m.displayName, ...(m.companyRoute && m.planFactor ? { planFactor: m.planFactor } : {}),
        efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort,
        serviceTiers: ['default', ...(m.serviceTiers?.map(t => t.id).filter(t => t !== 'default') ?? [])] })) });
    } catch (e) { jsonRes(res, 409, { ok: false, error: (e as Error).message }); }
  });
  ipcRoute('POST', '/api/sessions/:sessionId/model', async (req, res, params) => {
    try {
      const { live, session } = scope(params.sessionId), body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('model_selection_required');
      const env = sessionRoutingEnv(modelApiAppId, live?.initConfig?.env);
      const mixed = readMixedPolicy(env);
      const previous = readSessionModel(config.session.dataDir, params.sessionId)
        ?? readSessionModelRuntime(config.session.dataDir, params.sessionId)?.selection
        ?? (mixed?.explicitFallbackOnly ? retainedPlanRoute(mixed) : undefined);
      const executor = normalizeSessionExecutor((body as Record<string, unknown>).executor ?? previous?.executor ?? 'codex-app');
      const models = mixed ? mixedModels(mixed) : await executorModels(executor, session.workingDir, modelBin(env, live?.initConfig?.cliPathOverride), env);
      // 探测期间可能关闭了会话；落盘前再次核对，不能复活已停用会话。
      scope(params.sessionId);
      const selection = validateModelSelection(body, models, previous);
      const saved = writeSessionModel(config.session.dataDir, params.sessionId, selection);
      const switching = requestLiveModelSwitch(config.session.dataDir, live, saved);
      const status = sessionModelStatus(config.session.dataDir, params.sessionId);
      let reloadQueued = false;
      if (status.status === 'pending_runner_reload' && live?.worker && !live.worker.killed) {
        try { live.worker.send({ type: 'reload_app_runner_when_idle' }); reloadQueued = true; }
        catch { /* 期望配置已持久保存；状态明确保持 pending，可安全重试。 */ }
      }
      jsonRes(res, 200, { ok: true, ...status, reloadQueued, appliesTo: switching ? 'active_turn_requested' : 'next_turn',
        historyTransfer: dualAccount(env) ? 'separate_account_threads' : 'recent_visible_messages_on_executor_change', globalConfigChanged: false });
    } catch (e) { jsonRes(res, 409, { ok: false, error: (e as Error).message }); }
  });
}
