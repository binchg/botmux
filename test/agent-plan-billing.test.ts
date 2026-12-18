/** 验证真实金额的账期、机器人边界及未知值；不把月费或 Token 当实扣。 */
import { describe, expect, it } from 'vitest';
import { agentPlanBillingLines, parseAgentPlanBill } from '../src/services/agent-plan-billing.js';
import { agentPlanModels, agentPlanModelStatus } from '../src/services/agent-plan-models.js';
import { parseTraexCatalog, parseTraexQuota, type TraexCatalogModel } from '../src/services/traex-model-catalog.js';
import type { MixedPolicy } from '../src/services/mixed-model-policy.js';

const now = Date.parse('2026-12-19T02:00:00Z');
const bill = { version: 1, appId: 'target', currency: 'USD', spentUsd: 234.5, remainingUsd: 1265.5,
  limitUsd: 1500, observedAt: '2026-12-19T01:59:00Z', periodStart: '2026-12-01T00:00:00Z', periodEnd: '2027-01-01T00:00:00Z' };

describe('Agent Plan 金额契约', () => {
  it('只展示同一机器人当前账期内的明确金额', () => {
    const parsed = parseAgentPlanBill(bill, 'target', now)!;
    expect(parsed).toMatchObject({ spentUsd: 234.5, remainingUsd: 1265.5, stale: false });
    const lines = agentPlanBillingLines({ monthlyUsd: 1500 }, parsed).join('\n');
    expect(lines).toContain('$1,500/月');
    expect(lines).toContain('$234.50');
    expect(lines).toContain('$1,265.50');
    expect(lines).toContain('计费口径待确认');
  });
  it.each([
    { appId: 'other' }, { currency: 'CNY' }, { spentUsd: -1 }, { spentUsd: '0' }, { remainingUsd: NaN },
    { observedAt: '2026-11-30T23:59:00Z' }, { observedAt: '2026-12-20T00:00:00Z' },
    { periodEnd: '2026-12-19T02:00:00Z' }, { periodStart: 'not-a-date' }, { version: 2 },
  ])('拒绝错误身份、账期、金额或时间 %j', patch => {
    expect(parseAgentPlanBill({ ...bill, ...patch }, 'target', now)).toBeUndefined();
  });
  it('旧快照标过期，未知余额不显示零；订阅费不自动抵扣消费', () => {
    const stale = parseAgentPlanBill({ ...bill, observedAt: '2026-12-18T00:00:00Z', remainingUsd: undefined }, 'target', now)!;
    expect(agentPlanBillingLines({ monthlyUsd: 1500, billingMode: 'subscription' }, stale).join('\n')).toContain('剩余 — · 快照已过期');
    expect(agentPlanBillingLines({ monthlyUsd: 1500, billingMode: 'allowance' }, stale).join('\n')).toContain('剩余 $1,265.50');
    expect(agentPlanBillingLines({ monthlyUsd: 1500 }).join('\n')).toContain('已用 — · 剩余 —');
  });
});

const model = (name: string, extra: Partial<TraexCatalogModel> = {}): TraexCatalogModel => ({ model: name,
  displayName: name, efforts: ['high', 'xhigh'], quota: { state: 'unknown' }, loadPercent: 20, ...extra });
const policy: MixedPolicy = { routes: [
  { executor: 'traex', model: 'gpt-a', policyModel: 'gpt-a', effort: 'xhigh' },
  { executor: 'traex', model: 'gpt-b', policyModel: 'gpt-b', effort: 'xhigh' },
  { executor: 'codex-app', model: 'gpt-a', policyModel: 'gpt-a', effort: 'xhigh' },
  { executor: 'ark', model: 'fallback', policyModel: 'fallback', effort: 'medium' },
], modelOrder: ['gpt-a', 'gpt-b'], executorOrder: ['traex', 'codex-app', 'gateway', 'ark'], gatewayOnlyModels: ['managed'],
maxAttempts: 3, cooldownMs: 120000 };

describe('模型候选和额度来源', () => {
  it('调用保留服务端配置名大小写，无推理选项时使用真实默认档位', () => {
    const catalog = parseTraexCatalog({ models: [{ visibility: 'list', model_provider_id: 'trae', slug: 'Seed',
      config_name: 'Doubao-Seed-Evolving', default_reasoning_level: 'high', supported_reasoning_levels: [] }] });
    const current = { executor: 'traex' as const, model: 'Doubao-Seed-Evolving', effort: 'high' };
    const row = agentPlanModels(catalog, undefined, {}, [], current).rows[0];
    expect(row.id).toBe('traex:doubao-seed-evolving');
    expect(row.model).toMatchObject({ configName: 'Doubao-Seed-Evolving', defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }] });
  });
  it('缺失不等于零，负载不等于排队；仅从明确使用百分比计算剩余', () => {
    expect(parseTraexQuota({})).toEqual({ state: 'unknown' });
    expect(parseTraexQuota({ quota: { used_percent: 35 } })).toEqual({ state: 'available', remainingPercent: 65 });
    expect(parseTraexQuota({ quota: { remaining_percent: 150 } })).toEqual({ state: 'unknown' });
    expect(parseTraexQuota({ quota: { used_percent: 100 } })).toEqual({ state: 'exhausted', remainingPercent: 0 });
    const row = agentPlanModels([model('gpt-a', { loadPercent: 130 })], undefined, {}, ['gpt-a']).rows[0];
    expect(agentPlanModelStatus(row)).toBe('额度 未提供 · 队列 未提供 · 负载 130%');
  });
  it('沿用实际有界降级保留名额，额外模型仅供手动选择，保留网关边界', () => {
    const catalog = ['gpt-a', 'gpt-b', 'deepseek', 'managed'].map(name => model(name));
    const view = agentPlanModels(catalog, policy, {}, [], { executor: 'traex', model: 'gpt-a', effort: 'xhigh' }, now);
    expect(view.rows[0].id).toBe('traex:gpt-a');
    expect(view.next?.id).toBe('traex:gpt-b');
    expect(view.rows.find(row => row.id === 'traex:deepseek')).toMatchObject({ automatic: false });
    expect(view.rows.some(row => row.id === 'traex:managed')).toBe(false);
    expect(policy.routes).toHaveLength(4);
  });
  it('冷却、队列和耗尽决定候选；历史队列位置不会冒充实时位置', () => {
    const view = agentPlanModels([model('gpt-a'), model('gpt-b', { quota: { state: 'exhausted', remainingPercent: 0 } })], policy,
      { 'traex:gpt-a': { blockedUntil: now + 1000, reason: 'provider_queue', position: 800 } }, [], undefined, now);
    expect(view.next?.id).toBe('codex-app:gpt-a');
    const current = view.rows.find(row => row.id === 'traex:gpt-a');
    expect(agentPlanModelStatus(current)).toContain('冷却中');
    expect(agentPlanModelStatus(current)).not.toContain('800');
    expect(view.rows.find(row => row.id === 'traex:gpt-b')?.automatic).toBe(false);
  });
});
