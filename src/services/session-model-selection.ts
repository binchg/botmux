import type { ModelExecutor } from './model-executor.js';
import type { ModelSelection } from './session-model-store.js';
import { isAgentPlanExecutor } from './agent-plan-provider.js';

export interface AvailableSessionModel {
  planExec?: true;
  model: string;
  executor?: ModelExecutor;
  displayName?: string;
  id?: string;
  configName?: string;
  /** 来自套餐混合策略的模型，切换时使用执行器声明的合法推理档。 */
  planRoute?: boolean;
  /** 仅在个人与公司分开选模的机器人上标识企业入口。 */
  companyRoute?: boolean;
  /** 仅用于界面展示，不随模型选择写入运行配置或参与金额计算。 */
  planFactor?: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
  defaultReasoningEffort: string;
  serviceTiers?: Array<{ id: string }>;
}
export function normalizeSessionExecutor(value: unknown): ModelExecutor {
  if (value === 'codex' || value === 'codex-app') return 'codex-app';
  if (value === 'traex' || value === 'ark' || value === 'gateway' || value === 'agent-plan-codex' || value === 'deepseek-harness') return value;
  throw new Error('unsupported_executor');
}
export function validateModelSelection(input: unknown, models: AvailableSessionModel[], previous?: ModelSelection, explicitRouting = true): ModelSelection {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('model_selection_required');
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some(k => !['model', 'effort', 'serviceTier', 'executor', 'hookTrust', 'routingMode'].includes(k))) throw new Error('unknown_model_option');
  const routingMode = body.routingMode ?? (body.model !== undefined ? 'fixed' : previous?.routingMode);
  if (routingMode !== undefined && !['fixed', 'adaptive'].includes(String(routingMode))) throw new Error('unsupported_routing_mode');
  const hookTrust = body.hookTrust ?? previous?.hookTrust;
  if (hookTrust !== undefined && hookTrust !== 'always' && hookTrust !== 'review') throw new Error('unsupported_hook_trust');
  let executor = body.executor === undefined ? previous?.executor : normalizeSessionExecutor(body.executor);
  const model = typeof body.model === 'string' ? body.model.trim() : previous?.model;
  const matches = (m: AvailableSessionModel) => (m.model === model || m.configName === model || m.id === model)
    && (body.model === undefined ? !!m.planExec === !!previous?.planExec : !m.planExec || m.id === model)
    && (!body.executor || !m.executor || m.executor === executor)
    // 只允许显式的 Ark 键或执行器命中套餐，不能因菜单置顶改变旧卡、同名型号或单独调档的账户。
    && (!m.companyRoute || m.executor !== 'agent-plan-codex' || m.id === model
      || (body.executor !== undefined || body.model === undefined) && executor === m.executor)
    && (body.model !== undefined || !executor || !m.executor || m.executor === executor);
  const available = models.find(m => matches(m) && m.id === model && (body.model !== undefined || !executor || m.executor === executor))
    ?? models.find(m => matches(m) && m.executor === executor) ?? models.find(matches);
  if (!available) throw new Error('unsupported_model');
  if (available.executor) executor = available.executor;
  const changedExecutor = (executor ?? 'codex-app') !== (previous?.executor ?? 'codex-app');
  const selectedModel = available.configName ?? available.model;
  const planRoute = !!available.planRoute || models.some(model => model.planRoute);
  const planExecutor = isAgentPlanExecutor(executor) || (executor === 'traex' && planRoute);
  if (available.companyRoute && routingMode === 'adaptive') throw new Error('company_explicit_only');
  const changedPlanModel = (planExecutor || available.companyRoute || (changedExecutor && models.some(m => m.companyRoute)))
    && (changedExecutor || selectedModel !== previous?.model);
  const effort = body.effort ?? (changedPlanModel || !!available.planExec !== !!previous?.planExec
    ? available.defaultReasoningEffort : previous?.effort ?? available.defaultReasoningEffort);
  if (typeof effort !== 'string' || !available.supportedReasoningEfforts.some(e => e.reasoningEffort === effort)) throw new Error('unsupported_reasoning_effort');
  const serviceTier = body.serviceTier ?? (changedExecutor || available.planExec ? 'default' : previous?.serviceTier);
  if (serviceTier !== undefined && serviceTier !== 'default' && (typeof serviceTier !== 'string' || !available.serviceTiers?.some(t => t.id === serviceTier))) throw new Error('unsupported_service_tier');
  // 老版本自动写入的 adaptive 没有开关回执，不能当成用户主动授权。
  const explicitAutoFallback = planExecutor && routingMode === 'adaptive'
    && (explicitRouting && body.routingMode === 'adaptive' || previous?.explicitAutoFallback === true);
  return { model: selectedModel, effort, ...(available.planExec ? { planExec: true as const } : {}),
    ...(executor ? { executor } : {}), ...(serviceTier !== undefined ? { serviceTier } : {}), ...(hookTrust ? { hookTrust } : {}),
    ...(routingMode ? { routingMode: routingMode as 'fixed' | 'adaptive' } : {}), ...(explicitAutoFallback ? { explicitAutoFallback: true } : {}) };
}
