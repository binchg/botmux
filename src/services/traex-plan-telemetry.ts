/** 读取 TraeX 原生模型及内部周额度；只探测账号元数据，不创建对话或模型请求。 */
import { resolveCommand } from '../adapters/cli/registry.js';
import { AppServerClient } from './app-runner-client.js';
import { agentPlanProbeEnv } from './agent-plan-env.js';
import { parseTraexCatalog, type TraexCatalogModel } from './traex-model-catalog.js';

export interface TraexWeeklyQuota {
  remainingPercent: number;
  remaining?: number;
  limit?: number;
  depleted: boolean;
  resetAt?: number;
}
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** 官方字段是共享内部周额度，不是美元，也不是每个模型独立额度。 */
export function parseTraexWeeklyQuota(value: any): TraexWeeklyQuota | undefined {
  if (!value || !finite(value.usage_percent) || value.usage_percent > 100) return;
  return { remainingPercent: value.is_depleted === true ? 0 : 100 - value.usage_percent, depleted: value.is_depleted === true,
    ...(finite(value.quota_remaining) ? { remaining: value.is_depleted === true ? 0 : value.quota_remaining } : {}),
    ...(finite(value.quota_limit) ? { limit: value.quota_limit } : {}),
    ...(finite(value.reset_time) && value.reset_time > 0 ? { resetAt: value.reset_time * 1000 } : {}) };
}

/** 同一环境内并行读取两个官方端点，失败时单独保留目录或额度的可用结果。 */
export async function readTraexPlanTelemetry(bin: string, cwd: string, env: NodeJS.ProcessEnv,
  timeoutMs = 10000): Promise<{ models: TraexCatalogModel[]; weekly?: TraexWeeklyQuota }> {
  const client = new AppServerClient(resolveCommand(bin), cwd, agentPlanProbeEnv(env));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('traex_plan_timeout')), timeoutMs);
    }), (async () => {
      await client.initialize();
      const [list, usage] = await Promise.all([client.request('model/list', { limit: 100 }),
        client.request('model/internalUsage/read', {}).catch(() => undefined)]);
      if (!Array.isArray(list?.data)) throw new Error('traex_plan_invalid_catalog');
      const models = parseTraexCatalog({ models: list.data.map((row: any) => ({
        visibility: row.hidden ? 'hidden' : 'list', model_provider_id: row.modelProviderId,
        config_name: row.configName ?? row.id, slug: row.displayName ?? row.model,
        default_reasoning_level: row.defaultReasoningEffort,
        supported_reasoning_levels: row.supportedReasoningEfforts?.map((e: any) => ({ effort: e.reasoningEffort })),
        business_metadata: row.businessMetadata,
      })) });
      if (list.nextCursor) throw new Error('traex_plan_catalog_incomplete');
      const weekly = parseTraexWeeklyQuota(usage?.usage);
      // 只有服务端明确声明扣此周额度的模型才能共享状态，不能限制不扣周额度的模型。
      if (weekly && (!weekly.resetAt || weekly.resetAt > Date.now())) for (const model of models) {
        if (model.internalQuotaApplies === true && model.quota.state === 'unknown') {
          model.quota = { state: weekly.depleted || weekly.remainingPercent === 0 ? 'exhausted' : 'available',
            scope: 'shared_weekly', remainingPercent: weekly.remainingPercent,
            ...(weekly.resetAt ? { resetAt: new Date(weekly.resetAt).toISOString() } : {}) };
        }
      }
      return { models, weekly };
    })()]);
  } finally { clearTimeout(timer); client.close(); }
}
