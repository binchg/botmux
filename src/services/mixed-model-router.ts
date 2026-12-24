/** 每个请求有界地跨通道降级；保留固定选模、取消、并发设置与已执行工具的边界。 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { readSessionModel, writeSessionModel, readSuccessfulRoute, rememberSuccessfulRoute, readSessionModelRuntime } from './session-model-store.js';
import { isAgentPlanExecutor } from './agent-plan-provider.js';
import { TraexAdmissionStopped } from './traex-admission.js';
import { mixedRouteEfforts, mixedRouteId, mixedRouteWithEffort, rankMixedRoutes, reserveMixedFallbacks, retainedPlanRoute, type MixedPolicy, type MixedRoute } from './mixed-model-policy.js';
import type { TraexCatalogModel } from './traex-model-catalog.js';

export interface MixedHealth {
  blockedUntil?: number;
  firstTokenMs?: number;
  elapsedMs?: number;
  reason?: string;
  checkedAt?: string;
  position?: number;
}
/** 只代表明确的准入失败；慢响应、模型答错和普通工具错误不能自动归入排队。 */
export class MixedProviderUnavailable extends Error {
  /** 保留明确队列、准入拒绝与未知超时的区别，避免把等待耗时当作队列耗时。 */
  constructor(message: string, readonly reason = 'admission_rejected', readonly position?: number) { super(message); }
}

/** 状态文件按机器人隔离，写入带锁；测速仅保存数字与结果分类，不保存提示词或凭据。 */
export class MixedModelRouter {
  constructor(readonly policy: MixedPolicy, private readonly path: string) {}
  /** 读取机器人自己的健康摘要；损坏状态不能当作从未失败。 */
  read(): Record<string, MixedHealth> {
    try { return JSON.parse(readFileSync(this.path, 'utf8')); }
    catch (error: any) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  /** 合并单条观测，保留其他会话已经写入的候选状态。 */
  async record(route: MixedRoute, value: MixedHealth): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    await withFileLock(this.path, async () => {
      const current = this.read(), key = mixedRouteId(route);
      current[key] = { ...current[key], ...value, checkedAt: new Date().toISOString() };
      atomicWriteFileSync(this.path, JSON.stringify(current), { mode: 0o600 });
    });
  }
  /** 一次请求最多尝试配置上限个通道模型；失败后不回到已经尝试的候选。 */
  async run(options: {
    dataDir: string; sessionId: string; signal: AbortSignal;
    catalog: () => Promise<TraexCatalogModel[]>;
    run: () => Promise<void>; safe: () => boolean; notice: (message: string) => void;
    metrics?: () => { firstTokenMs?: number };
    completed?: () => boolean;
  }): Promise<void> {
    const { dataDir, sessionId, signal } = options;
    let initial = readSessionModel(dataDir, sessionId);
    const planPolicy = !!this.policy.plan || !!this.policy.explicitFallbackOnly || this.policy.strictModelOrder !== undefined
      || this.policy.routes.some(route => isAgentPlanExecutor(route.executor));
    // 套餐驱动从隔离执行器切到 TraeX 后，旧会话选择按型号映射到新路线并落盘。
    if (planPolicy && initial && !this.policy.routes.some(route => route.executor === initial!.executor && route.model === initial!.model)) {
      const matched = this.policy.routes.find(route => route.model === initial!.model || route.policyModel === initial!.model);
      const migrated = matched && mixedRouteWithEffort(matched, initial.effort);
      if (migrated && (migrated.executor !== initial.executor || migrated.model !== initial.model || migrated.effort !== initial.effort)) {
        initial = writeSessionModel(dataDir, sessionId, { ...initial, executor: migrated.executor, model: migrated.model,
          effort: migrated.effort, serviceTier: 'default' });
      }
    }
    if (this.policy.explicitFallbackOnly && initial?.routingMode !== 'fixed' && !initial?.explicitAutoFallback) {
      signal.throwIfAborted();
      const previous = initial ?? readSuccessfulRoute(dataDir, sessionId) ?? readSessionModelRuntime(dataDir, sessionId)?.selection;
      const route = retainedPlanRoute(this.policy, previous);
      if (!route) throw new Error('没有已配置的公司套餐模型。');
      initial = writeSessionModel(dataDir, sessionId, { executor: route.executor, model: route.model,
        effort: route.effort, serviceTier: 'default', routingMode: 'fixed', hookTrust: initial?.hookTrust });
    }
    if (initial?.routingMode === 'fixed') {
      if (planPolicy) {
        const route = this.policy.routes.find(row => row.executor === initial?.executor && row.model === initial?.model);
        // 旧版 Harness 没有传推理档位，none 代表未设置。保持原模型并补齐新默认档。
        if (route?.executor === 'deepseek-harness' && initial.effort === 'none' && !mixedRouteEfforts(route).includes('none')) {
          initial = writeSessionModel(dataDir, sessionId, { ...initial, effort: route.effort });
        }
        if (!route) throw new Error('原模型不在 Agent Plan 套餐中。请在面板选择套餐模型。');
        if (!mixedRouteEfforts(route).includes(initial.effort)) throw new Error('原推理档位已不可用，请在面板重新选择。');
      }
      if (initial.executor !== 'gateway' && this.policy.gatewayOnlyModels?.includes(initial.model)) {
        const { model, effort } = initial;
        const gateway = this.policy.routes.find(route => route.executor === 'gateway'
          && route.policyModel === model && route.effort === effort);
        if (!gateway) throw new Error(`${initial.model} 仅通过受管网关提供，当前该档位暂不可用。请改选可用模型或恢复自动选模。`);
        signal.throwIfAborted();
        writeSessionModel(dataDir, sessionId, { ...initial, executor: 'gateway', model: gateway.model, serviceTier: 'default' });
      }
      const observedRoute = this.policy.explicitFallbackOnly ? retainedPlanRoute(this.policy, initial) : undefined;
      const started = Date.now();
      try { await options.run(); }
      catch (error) {
        if (this.policy.explicitFallbackOnly && error instanceof MixedProviderUnavailable) {
          if (observedRoute) await this.record(observedRoute, { blockedUntil: Date.now() + this.policy.cooldownMs,
            elapsedMs: Date.now() - started, reason: error.reason, position: error.position });
          throw new Error(`${error.message}。本会话保留 ${initial.model}，可稍后重试，或发送“开启自动降级”。`, { cause: error });
        }
        throw error;
      }
      if (this.policy.keepSessionRoute) rememberSuccessfulRoute(dataDir, sessionId);
      if (observedRoute) {
        const completed = options.completed?.() ?? true;
        await this.record(observedRoute, { ...(completed ? { blockedUntil: 0, position: undefined } : {}), elapsedMs: Date.now() - started,
          reason: completed ? 'completed' : 'turn_failed_without_replay', ...options.metrics?.() });
      }
      return;
    }
    signal.throwIfAborted();
    let expectedRevision = initial?.revision;
    const attempted = new Set<string>();
    let lastError: unknown = new MixedProviderUnavailable('混合模型均处于冷却，已停止本轮请求。');
    const recent = this.policy.keepSessionRoute ? readSuccessfulRoute(dataDir, sessionId) : undefined;
    const candidates = async function* (router: MixedModelRouter) {
      const same = recent && router.policy.routes.find(route => route.executor === recent.executor
        && route.model === recent.model && mixedRouteEfforts(route).includes(recent.effort));
      // 同一线程已成功时直接追问，避免每一轮重新请求目录或因他人冷却切走。
      if (same) yield mixedRouteWithEffort(same, recent?.effort);
      let catalog: TraexCatalogModel[] = [];
      try { if (router.policy.routes.some(route => route.executor === 'traex')) catalog = await options.catalog(); } catch { /* 目录不可用不能阻断其他已配置通道。 */ }
      const ranked = rankMixedRoutes(router.policy, catalog, router.read()).filter(route => !attempted.has(mixedRouteId(route)));
      const available = router.policy.executorOrder && !router.policy.strictModelOrder ? reserveMixedFallbacks(ranked, router.policy.maxAttempts - attempted.size) : ranked;
      yield* available;
    };
    for await (const candidate of candidates(this)) {
      const route = this.policy.explicitFallbackOnly && candidate.executor === initial?.executor && candidate.model === initial?.model
        ? mixedRouteWithEffort(candidate, initial.effort) : candidate;
      if (attempted.size >= this.policy.maxAttempts) break;
      signal.throwIfAborted();
      if (attempted.size && !options.safe()) throw new Error('本轮已经出现工具或正文输出，不再切换通道。');
      if (readSessionModel(dataDir, sessionId)?.revision !== expectedRevision) throw new Error('mixed_selection_changed');
      const request = writeSessionModel(dataDir, sessionId, { executor: route.executor, model: route.model,
        effort: route.effort, serviceTier: 'default', routingMode: 'adaptive', hookTrust: initial?.hookTrust,
        ...(initial?.explicitAutoFallback ? { explicitAutoFallback: true } : {}) });
      expectedRevision = request.revision;
      attempted.add(mixedRouteId(route));
      if (initial?.revision !== request.revision || attempted.size > 1) {
        options.notice(`本轮选择 ${route.executor} · ${route.displayName ?? route.model} · ${route.effort}。`);
      }
      const started = Date.now();
      try {
        await options.run();
        const completed = options.completed?.() ?? true;
        if (completed && this.policy.keepSessionRoute) rememberSuccessfulRoute(dataDir, sessionId);
        await this.record(route, { ...(completed ? { blockedUntil: 0 } : {}), elapsedMs: Date.now() - started,
          reason: completed ? 'completed' : 'turn_failed_without_replay', ...options.metrics?.() });
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof TraexAdmissionStopped) && !(error instanceof MixedProviderUnavailable)) throw error;
        if (!options.safe() || readSessionModel(dataDir, sessionId)?.revision !== expectedRevision) throw error;
        lastError = error;
        await this.record(route, { blockedUntil: Date.now() + this.policy.cooldownMs,
          elapsedMs: Date.now() - started, reason: error instanceof TraexAdmissionStopped ? 'provider_queue_or_quota' : error.reason,
          ...(error instanceof MixedProviderUnavailable ? { position: error.position } : {}) });
        options.notice(`${route.executor} · ${route.displayName ?? route.model} 未获准入，按原能力顺序降级；本轮不重复尝试该候选。`);
      }
    }
    throw lastError;
  }
}
