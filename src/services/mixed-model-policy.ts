/** 显式启用的混合模型目录，沿用 TraeX 能力顺序，保留逐通道的真实准入证据。 */
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { TRAEX_MODEL_ORDER } from './traex-adaptive-model.js';
import { rankTraexCandidates, type TraexCatalogModel } from './traex-model-catalog.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import { agentPlanRoot, agentPlanRouteExecutors, isAgentPlanRouteExecutor, stableAgentPlanRoot } from './agent-plan-provider.js';
import type { ModelExecutor } from './model-executor.js';
import type { ModelSelection } from './session-model-store.js';

export interface MixedRoute {
  executor: ModelExecutor;
  model: string;
  policyModel: string;
  effort: string;
  efforts?: string[];
  displayName?: string;
  automatic?: boolean;
}
export interface MixedPolicy {
  routes: MixedRoute[]; maxAttempts: number; cooldownMs: number;
  modelOrder?: string[]; gatewayOnlyModels?: string[];
  executorOrder?: ModelExecutor[]; keepSessionRoute?: boolean; strictModelOrder?: boolean; explicitFallbackOnly?: boolean;
  plan?: boolean;
}
const executors = ['traex', 'codex-app', 'ark', 'gateway'];
const sharedEfforts = ['none', 'low', 'medium', 'high', 'xhigh'];
const planEfforts = [...sharedEfforts, 'max', 'ultra'];
export const mixedRouteId = (route: Pick<MixedRoute, 'executor' | 'model'>) => `${route.executor}:${route.model}`;
export const mixedRouteEfforts = (route: MixedRoute) => route.efforts ?? [route.effort];

export function mixedRouteWithEffort(route: MixedRoute, effort?: string): MixedRoute {
  return effort && effort !== route.effort && mixedRouteEfforts(route).includes(effort) ? { ...route, effort } : route;
}

/** 固定会话保留已选模型。新会话按套餐顺序选首项，当前负载只用于显式降级。 */
export function retainedPlanRoute(policy: MixedPolicy, selection?: ModelSelection): MixedRoute | undefined {
  const match = policy.routes.find(route => route.executor === selection?.executor && route.model === selection?.model);
  if (match) return mixedRouteWithEffort(match, selection?.effort);
  // 套餐路线从隔离驱动切到 TraeX 时保留同型号选择；旧型号通过 policyModel 对齐。
  if (policy.explicitFallbackOnly && selection) {
    const migrated = policy.routes.find(route => route.model === selection.model || route.policyModel === selection.model);
    if (migrated) return mixedRouteWithEffort(migrated, selection.effort);
  }
  const ranked = rankMixedRoutes(policy, [], {});
  if (ranked[0]) return ranked[0];
  if (!policy.explicitFallbackOnly) return undefined;
  // 无实时目录时 TraeX 套餐仍按配置顺序提供固定默认模型，后续准入由执行器确认。
  const order = [...new Set([...(policy.modelOrder ?? []), ...policy.routes.map(route => route.policyModel)])];
  const tier = (executor: string) => policy.executorOrder?.indexOf(executor as ModelExecutor) ?? 0;
  return policy.routes.filter(route => route.automatic !== false)
    .map((route, index) => ({ route, index }))
    .sort((a, b) => (policy.strictModelOrder ? order.indexOf(a.route.policyModel) - order.indexOf(b.route.policyModel) : 0)
      || tier(a.route.executor) - tier(b.route.executor) || a.index - b.index)[0]?.route;
}

/** 缺少开关时完全不介入；非法配置拒绝运行，不静默回退到全局配置。 */
export function readMixedPolicy(env = process.env): MixedPolicy | undefined {
  const plan = !!agentPlanRoot(env);
  const allowed: readonly string[] = plan ? agentPlanRouteExecutors : executors;
  const file = env.MIXED_MODEL_ROUTES_FILE;
  if (!file) {
    if (plan) throw new Error('agent_plan_routes_required');
    return undefined;
  }
  if (!isAbsolute(file)) throw new Error('mixed_policy_absolute_path_required');
  const value = JSON.parse(readFileSync(file, 'utf8'));
  const routes = value.routes as MixedRoute[];
  const blockPersonal = env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1';
  if (value.version !== 1 || !Array.isArray(routes) || !routes.length || routes.length > 64
    || routes.some(route => !allowed.includes(route.executor) || blockPersonal && route.executor === 'codex-app'
      || !/^[\w.-]{1,120}$/.test(route.model) || !/^[\w.-]{1,120}$/.test(route.policyModel)
      || (route.automatic !== undefined && typeof route.automatic !== 'boolean')
      || !(plan ? planEfforts : sharedEfforts).includes(route.effort)
      || (route.efforts !== undefined && (!plan || !Array.isArray(route.efforts) || !route.efforts.includes(route.effort)
        || new Set(route.efforts).size !== route.efforts.length || route.efforts.some(effort => !planEfforts.includes(effort)))))
    || new Set(routes.map(mixedRouteId)).size !== routes.length) throw new Error('invalid_mixed_policy');
  if (plan && (!routes.some(route => route.automatic !== false) || routes.some(route => !isAgentPlanRouteExecutor(route.executor)))) {
    throw new Error('agent_plan_approved_routes_required');
  }
  const maxAttempts = value.maxAttempts ?? 3, cooldownMs = value.cooldownMs ?? 120000;
  for (const field of ['modelOrder', 'gatewayOnlyModels']) {
    if (value[field] !== undefined && (!Array.isArray(value[field]) || value[field].length > 64
      || value[field].some((model: unknown) => typeof model !== 'string' || !/^[\w.-]{1,120}$/.test(model)))) throw new Error('invalid_mixed_model_order');
  }
  if (value.executorOrder !== undefined && (!Array.isArray(value.executorOrder)
    || !value.executorOrder.length || (plan ? false : value.executorOrder.length !== allowed.length)
    || new Set(value.executorOrder).size !== value.executorOrder.length
    || value.executorOrder.some((executor: string) => !allowed.includes(executor)))) throw new Error('invalid_mixed_executor_order');
  if (value.strictModelOrder !== undefined && (!plan || typeof value.strictModelOrder !== 'boolean')) {
    throw new Error('invalid_strict_model_order');
  }
  if (value.keepSessionRoute !== undefined && typeof value.keepSessionRoute !== 'boolean') throw new Error('invalid_mixed_session_route');
  if (routes.some(route => route.executor !== 'gateway'
    && (value.gatewayOnlyModels ?? []).some((model: string) => [route.model, route.policyModel].includes(model)))) {
    throw new Error('managed_gateway_required');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 6
    || !Number.isFinite(cooldownMs) || cooldownMs < 1000 || cooldownMs > 3600000) throw new Error('invalid_mixed_limits');
  const stable = !!stableAgentPlanRoot(env);
  return { routes, maxAttempts, cooldownMs, modelOrder: value.modelOrder, gatewayOnlyModels: value.gatewayOnlyModels,
    executorOrder: value.executorOrder, keepSessionRoute: stable || value.keepSessionRoute, strictModelOrder: value.strictModelOrder,
    ...(stable ? { explicitFallbackOnly: true } : {}), ...(plan ? { plan: true } : {}) };
}

/** 不根据测速自评分改变能力顺序；未知负载仅标为待探测，不能称为空闲或排队。 */
export function rankMixedRoutes(policy: MixedPolicy, catalog: TraexCatalogModel[],
  health: Record<string, { blockedUntil?: number; firstTokenMs?: number }>, now = Date.now()): MixedRoute[] {
  const order = [...new Set([...(policy.modelOrder ?? TRAEX_MODEL_ORDER), ...policy.routes.map(route => route.policyModel)])];
  return policy.routes.map((route, index) => {
    const state = health[mixedRouteId(route)];
    if (route.automatic === false || (state?.blockedUntil ?? 0) > now) return undefined;
    const preference = Math.max(0, order.indexOf(route.policyModel));
    let score: number;
    if (route.executor === 'traex') {
      // 套餐路线按各自型号与推理档检查目录，避免以 xhigh 或 policyModel 别名误筛。
      const candidate = rankTraexCandidates(catalog, [route.model], route.effort, true)[0];
      if (!candidate) return undefined;
      score = candidate.score + preference * 35;
    } else {
      score = preference * 35 + 30;
    }
    // 首 token 只作同能力候选的小幅排序，不能覆盖能力、繁忙和冷却边界。
    return { route, tier: policy.executorOrder?.indexOf(route.executor) ?? 0,
      score: score + Math.min((state?.firstTokenMs ?? 0) / 1000, 10), index };
  }).filter((row): row is NonNullable<typeof row> => !!row)
    .sort((a, b) => (policy.strictModelOrder ? order.indexOf(a.route.policyModel) - order.indexOf(b.route.policyModel) : 0)
      || a.tier - b.tier || a.score - b.score || a.index - b.index).map(row => row.route);
}

/** 有显式通道次序时为低档通道保留机会，避免高档多模型耗尽全轮尝试。 */
export function reserveMixedFallbacks(ranked: MixedRoute[], slots: number): MixedRoute[] {
  if (ranked.length <= slots || slots < 1) return ranked.slice(0, slots);
  const tiers = [...new Set(ranked.map(route => route.executor))];
  // 额度太少时保留首档和最后一档，仍按各档最优候选执行。
  const selected = tiers.length > slots && slots > 1 ? [...tiers.slice(0, slots - 1), tiers.at(-1)!] : tiers.slice(0, slots);
  let left = slots;
  return selected.flatMap((executor, index) => {
    const options = ranked.filter(route => route.executor === executor);
    const taken = options.slice(0, Math.max(1, left - (selected.length - index - 1)));
    left -= taken.length;
    return taken;
  });
}

/** 飞书卡片与 CLI 使用带通道的唯一标识，避免同名模型选到错误提供方。 */
export function mixedModels(policy: MixedPolicy): AvailableSessionModel[] {
  return policy.routes.map(route => ({ model: route.model, id: mixedRouteId(route), executor: route.executor,
    displayName: route.displayName, defaultReasoningEffort: route.effort,
    supportedReasoningEfforts: mixedRouteEfforts(route).map(reasoningEffort => ({ reasoningEffort })), serviceTiers: [{ id: 'default' }],
    ...(policy.plan || policy.explicitFallbackOnly ? { planRoute: true } : {}) }));
}
