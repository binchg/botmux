/** 复用真实目录和既有路由顺序生成展示候选；额外模型只供手动选择，不改自动策略。 */
import { executorLabel } from './agent-plan-provider.js';
import { mixedModels, mixedRouteId, rankMixedRoutes, reserveMixedFallbacks, type MixedPolicy } from './mixed-model-policy.js';
import { rankTraexCandidates, type TraexCatalogModel } from './traex-model-catalog.js';
import type { MixedHealth } from './mixed-model-router.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';
import type { TraexWeeklyQuota } from './traex-plan-telemetry.js';

export interface AgentPlanModel {
  id: string;
  label: string;
  model: AvailableSessionModel;
  catalog?: TraexCatalogModel;
  automatic: boolean;
  blocked: boolean;
  sharedQuota?: TraexWeeklyQuota;
  botQueued?: number;
}

/** 路由身份统一比较键；执行参数仍使用目录原始 configName，不能擅自改大小写。 */
export const agentPlanRouteKey = (current: ModelSelection) => `${current.executor ?? 'codex-app'}:${current.executor === 'traex' ? current.model.toLowerCase() : current.model}`;

/** 无推理选项的模型仅采用目录默认值，不能替它发明一个可选档位。 */
function defaultEffort(row: TraexCatalogModel): string {
  if (row.defaultEffort && (!row.efforts.length || row.efforts.includes(row.defaultEffort))) return row.defaultEffort;
  return row.efforts.includes('xhigh') ? 'xhigh' : row.efforts.includes('high') ? 'high' : row.efforts[0] ?? 'none';
}

/** 已知耗尽与过载分别展示；队列人数只来自目录，负载绝不换算成队列位置。 */
export function agentPlanModelStatus(row?: Pick<AgentPlanModel, 'catalog' | 'blocked' | 'sharedQuota' | 'botQueued'>): string {
  const model = row?.catalog;
  const quota = model?.quota;
  const remaining = quota?.remainingPercent;
  const status = quota?.state === 'exhausted' ? '已耗尽' : remaining !== undefined ? `${quota?.scope === 'shared_weekly' ? '共享周额度' : ''}剩余 ${remaining}%`
    : quota?.state === 'available' ? '可用（余额未提供）'
    : model?.internalQuotaApplies === false ? '不扣内部周额度'
    : model?.internalQuotaApplies === true && row?.sharedQuota ? `共享周额度剩余 ${row.sharedQuota.remainingPercent}%` : '未提供';
  return [`额度 ${status}`, `队列 ${model?.queueSize === undefined ? '未提供' : model.queueSize + ' 人'}`,
    ...(row?.botQueued === undefined ? [] : [`本 bot 排队 ${row.botQueued}`]),
    `负载 ${model?.loadPercent === undefined ? '未提供' : model.loadPercent + '%'}`, ...(row?.blocked ? ['冷却中'] : [])].join(' · ');
}

/** 额外 TraeX 型号服从受管网关限制，且不会被加入自动降级队列。 */
export function agentPlanModels(catalog: TraexCatalogModel[], policy: MixedPolicy | undefined,
  health: Record<string, MixedHealth>, order: string[], current?: ModelSelection, now = Date.now(),
  options: { policyOnly?: boolean } = {}) {
  catalog = catalog.map(model => model.quota.resetAt && Date.parse(model.quota.resetAt) <= now
    ? { ...model, quota: { state: 'unknown' as const } } : model);
  const advertised = new Map(catalog.map(row => [row.model, row]));
  const allowed = catalog.filter(row => !policy?.gatewayOnlyModels?.includes(row.model));
  const policyModels = policy ? mixedModels(policy) : [];
  const models: AvailableSessionModel[] = options.policyOnly && policy ? policyModels
    : [...policyModels.filter(row => row.executor !== 'traex'), ...allowed.map(row => ({
      model: row.model, configName: row.configName, id: `traex:${row.model}`, executor: 'traex' as const,
      displayName: row.displayName, defaultReasoningEffort: defaultEffort(row),
      supportedReasoningEfforts: (row.efforts.length ? row.efforts : [defaultEffort(row)]).map(reasoningEffort => ({ reasoningEffort })),
      serviceTiers: [{ id: 'default' }] }))];
  const ranked = policy ? rankMixedRoutes(policy, catalog, health, now).map(mixedRouteId)
    : rankTraexCandidates(catalog, order, current?.effort ?? 'xhigh', true).map(row => `traex:${row.model.model}`);
  const currentId = current ? agentPlanRouteKey(current) : '';
  const rows: AgentPlanModel[] = models.map(model => {
    const id = model.id!, meta = model.executor === 'traex' ? advertised.get(model.model) : undefined;
    return { id, label: `${executorLabel(model.executor)} · ${model.displayName ?? model.model}`,
      model, catalog: meta, automatic: ranked.includes(id), blocked: (health[id]?.blockedUntil ?? 0) > now };
  });
  const rank = (id: string) => id === currentId ? -1 : ranked.includes(id) ? ranked.indexOf(id) : 1000;
  rows.sort((a, b) => rank(a.id) - rank(b.id));
  let fallback = ranked.filter(id => id !== currentId);
  if (policy?.maxAttempts === 1 && currentId) fallback = [];
  if (policy?.executorOrder && !policy.strictModelOrder) {
    const routes = fallback.map(id => policy.routes.find(route => mixedRouteId(route) === id)!).filter(Boolean);
    fallback = reserveMixedFallbacks(routes, policy.maxAttempts - 1).map(mixedRouteId);
  }
  return { rows, next: rows.find(row => row.id === fallback[0]), automaticAvailable: ranked.length > 0 };
}
