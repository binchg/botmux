import { execFile } from 'node:child_process';

export interface TraexCatalogModel {
  model: string;
  displayName: string;
  /** 路由比较沿用小写键，实际手动调用保留服务端原始配置名与默认推理档位。 */
  configName?: string;
  defaultEffort?: string;
  /** 服务端明确标记此模型是否消耗共享内部周额度，false 不代表其它计费无限。 */
  internalQuotaApplies?: boolean;
  loadPercent?: number;
  queueSize?: number;
  efforts: string[];
  /** Server-advertised account quota. Omitted/unknown is deliberately not
   * treated as either available or exhausted. */
  quota: TraexQuotaSnapshot;
  /** Provider catalog priority is retained for diagnostics; Botmux's explicit
   * policy order remains the user-selected capability order. */
  providerPriority?: number;
}

export type TraexQuotaState = 'available' | 'exhausted' | 'unknown';
export interface TraexQuotaSnapshot {
  state: TraexQuotaState;
  scope?: 'shared_weekly';
  remainingPercent?: number;
  resetAt?: string;
}

export interface TraexRouteCandidate {
  model: TraexCatalogModel;
  score: number;
  probe: boolean;
}

const finite = (n: unknown): number | undefined => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
const record = (value: unknown): Record<string, any> | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, any> : undefined;

/**
 * The Trae catalog has shipped quota fields under more than one metadata
 * envelope. Parse only explicit values; a missing field must remain unknown.
 */
export function parseTraexQuota(model: any): TraexQuotaSnapshot {
  const metadata = record(model?.business_metadata);
  const quota = record(metadata?.daily_quota) ?? record(metadata?.quota)
    ?? record(model?.daily_quota) ?? record(model?.quota) ?? record(metadata?.internal_usage);
  if (!quota) return { state: 'unknown' };
  const status = String(quota.status ?? quota.state ?? '').toLowerCase();
  const percent = (value: unknown) => { const n = finite(value); return n !== undefined && n <= 100 ? n : undefined; };
  const used = percent(quota.used_percent ?? quota.usedPercent ?? quota.usage_percent);
  const remaining = percent(quota.remaining_percent ?? quota.remainingPercent ?? quota.left_percent ?? quota.leftPercent)
    ?? (used === undefined ? undefined : 100 - used);
  const exhausted = quota.exhausted === true || quota.is_exhausted === true || quota.is_depleted === true
    || /^(exhausted|depleted|used_up)$/u.test(status) || remaining === 0 || used === 100;
  const state: TraexQuotaState = exhausted ? 'exhausted'
    : remaining !== undefined || used !== undefined || /^(available|active|ok)$/u.test(status) ? 'available' : 'unknown';
  const resetAt = typeof (quota.reset_at ?? quota.resetAt) === 'string' ? String(quota.reset_at ?? quota.resetAt) : undefined;
  return { state, ...(remaining === undefined ? {} : { remainingPercent: remaining }), ...(resetAt ? { resetAt } : {}) };
}

/** 仅保留路由元数据，不保存目录中的提示词、凭据或会话内容。 */
export function parseTraexCatalog(value: any): TraexCatalogModel[] {
  if (!Array.isArray(value?.models)) throw new Error('traex_invalid_model_catalog');
  return value.models.filter((m: any) => m.visibility === 'list' && m.model_provider_id === 'trae')
    .map((m: any) => {
      const load = m.business_metadata?.load;
      return { model: String(m.config_name ?? m.slug).toLowerCase(), displayName: String(m.slug),
        ...(typeof m.config_name === 'string' ? { configName: m.config_name } : {}),
        ...(typeof m.default_reasoning_level === 'string' ? { defaultEffort: m.default_reasoning_level } : {}),
        ...(typeof m.business_metadata?.is_internal_usage_limit === 'boolean'
          ? { internalQuotaApplies: m.business_metadata.is_internal_usage_limit } : {}),
        loadPercent: finite(load?.load_percent), queueSize: finite(load?.queue_size),
        efforts: (m.supported_reasoning_levels ?? []).map((r: any) => r.effort), quota: parseTraexQuota(m),
        providerPriority: finite(m.priority) };
    });
}

/** --remote 强制刷新；超时或缺失数据不冒充零负载。 */
export function fetchTraexCatalog(bin = process.env.TRAEX_APP_SERVER_BIN || 'traex', cwd = process.cwd(), env = process.env): Promise<TraexCatalogModel[]> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['debug', 'models', '--remote'], { cwd, env, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(new Error('traex_catalog_unavailable')); return; }
      try { resolve(parseTraexCatalog(JSON.parse(stdout))); }
      catch { reject(new Error('traex_invalid_model_catalog')); }
    });
  });
}

/** 优先避免排队：仅请求负载已知且低于 100%、无已知排队且额度未耗尽的候选。 */
export function isTraexCatalogCandidate(model: TraexCatalogModel, effort = 'xhigh'): boolean {
  if (!model.efforts.includes(effort)) return false;
  if (model.loadPercent === undefined || model.loadPercent >= 100) return false;
  if (model.queueSize !== undefined && model.queueSize > 0) return false;
  return model.quota.state !== 'exhausted';
}

/** 在通过准入筛选的模型之间比较能力、负载与已知额度，不拿能力分抵消繁忙状态。 */
function loadPressure(loadPercent: number | undefined): number {
  if (loadPercent === undefined) return 135;
  if (loadPercent <= 80) return 0;
  if (loadPercent <= 100) return (loadPercent - 80) * 2;
  if (loadPercent <= 150) return 40 + (loadPercent - 100) * 5;
  return 290 + (loadPercent - 150) * 8;
}

/** 目录负载只用于排序；允许探测时，真实排队与账户额度才决定是否退出。 */
export function rankTraexCandidates(models: TraexCatalogModel[], policyOrder: string[], effort = 'xhigh', allowProbe = false): TraexRouteCandidate[] {
  const byModel = new Map(models.map(model => [model.model, model]));
  return policyOrder.map((name, preference) => {
    const model = byModel.get(name);
    if (!model || !isTraexCatalogSupported(model, effort)) return undefined;
    const probe = !isTraexCatalogCandidate(model, effort);
    if (probe && !allowProbe) return undefined;
    const quotaBias = model.quota.state === 'available' ? -20 : model.quota.state === 'exhausted' ? 600 : 0;
    // 空闲候选始终优先；全部繁忙或负载未知时，有限探测成本最低的候选。
    return { model, probe, score: (probe ? 100000 : 0) + preference * 35
      + loadPressure(model.loadPercent) + Math.min(model.queueSize ?? 0, 1000) * 5 + quotaBias };
  }).filter((candidate): candidate is TraexRouteCandidate => !!candidate)
    .sort((a, b) => a.score - b.score || policyOrder.indexOf(a.model.model) - policyOrder.indexOf(b.model.model));
}

/** 缺失负载不等于空闲，也不能证明不可用；显式不支持与额度耗尽仍禁止探测。 */
export function isTraexCatalogSupported(model: TraexCatalogModel, effort = 'xhigh'): boolean {
  return model.efforts.includes(effort) && model.quota.state !== 'exhausted';
}

/** Compatibility helper for diagnostics and callers that only need IDs. */
export function eligibleTraexModels(models: TraexCatalogModel[], effort = 'xhigh'): string[] {
  return models.filter(model => isTraexCatalogCandidate(model, effort)).map(model => model.model);
}
