import { describe, expect, it } from 'vitest';
import { byteCloudPlanLines, byteCloudPriorityLines, parseSeatModels, parseSeatWindows } from '../src/services/bytecloud-agent-plan.js';
import { observeOutputTokens, sessionPlanSpeed } from '../src/services/session-plan-speed.js';
import { rankMixedRoutes, type MixedPolicy } from '../src/services/mixed-model-policy.js';

const now = Date.parse('2026-12-22T12:00:00+08:00');
const start = Date.parse('2026-12-01T00:00:00+08:00');
const end = Date.parse('2027-01-01T00:00:00+08:00');

describe('员工 Agent Plan', () => {
  it('按官方 USD 显示当前窗口，用实际支出单列外推，过期窗口不计入', () => {
    const windows = parseSeatWindows([
      { Level: 'monthly', UsedAmount: 205, QuotaAmount: 1500, SubscribeTime: start, ResetTime: end },
      { Level: 'monthly', UsedAmount: 550, QuotaAmount: 1500, SubscribeTime: start - 604800000, ResetTime: now - 1 },
      { Level: 'daily', UsedAmount: null, QuotaAmount: 15, SubscribeTime: now - 3600000, ResetTime: now + 3600000 },
    ], now);
    expect(windows).toHaveLength(1);
    const plan = { observedAt: now, windows, models: {}, limits: { tpm: 1000000, tokenWindows: [] }, groupLimits: { tokenWindows: [] } };
    expect(byteCloudPlanLines(plan, now).headline).toContain('已用 $205.00 · 剩余 $1,295.00 / $1,500.00');
    expect(byteCloudPlanLines(plan, now).details).toEqual(expect.arrayContaining([expect.stringMatching(/^线性估算/)]));
    expect(byteCloudPlanLines(plan, now + 300000).details).not.toEqual(expect.arrayContaining([expect.stringMatching(/^线性估算/)]));
    expect(byteCloudPlanLines(undefined, now).headline).toContain('等待');
  });

  it('精简模式同账期只展示一次，保留独立周期余额和预测', () => {
    const monthly = { label: 'monthly', spent: 2.15, limit: 483.87, start, reset: end };
    const plan = { observedAt: now, windows: [monthly, { ...monthly, label: 'subscribe_window' },
      { ...monthly, label: 'daily', limit: 10, reset: now + 3600000 }],
      models: {}, limits: { tpm: 1000000, tokenWindows: [] }, groupLimits: { rpm: 2000, tokenWindows: [] } };
    const compact = byteCloudPlanLines(plan, now, true);
    const tx = { ...plan, windows: [{ ...monthly, limit: 483.874, spent: 400.706, reset: now + 290 * 60_000 }] };
    expect(byteCloudPlanLines(tx, now, 'tx').headline).toBe('Tx用$400.71剩$83.17总$483.87 · 4时50分刷新');
    expect(byteCloudPlanLines(tx, now + 130_000, 'tx').headline).toContain('旧值');
    expect(byteCloudPlanLines(tx, now + 291 * 60_000, 'tx').headline).toBe('Tx额度待同步');
    const ark = { ...plan, windows: [{ ...monthly, limit: 1500, spent: 3.87,
      reset: now + (29 * 86400 + 4 * 3600 + 36 * 60) * 1000 }] };
    expect(byteCloudPlanLines(ark, now, 'ark').headline).toBe('Ark用$3.8剩$1,496.1总$1,500.0 · 29天4时刷新');
    expect(compact.headline).toContain('月已用 $2.15 · 剩余 $481.72 · 总额 $483.87');
    expect(compact.details).toEqual([expect.stringMatching(/^日均 .*月末估/), expect.stringContaining('日余 $7.85/$10.00')]);
  });

  it('优先级与官方倍率按真实 ID 对应，备选单列且没有凭空补倍率', () => {
    const models = parseSeatModels([{ VirtualModelID: 'gpt-6.2-sol', DisplayFactor: '7.5x' },
      { VirtualModelID: 'deepseek-v4.1-flash-1214', DisplayFactor: '0.6x' },
      { VirtualModelID: 'gpt-6.2-astra', DisplayFactor: '28.6x' }]);
    const lines = byteCloudPriorityLines({ ARK_AGENT_PLAN_QUEUE_PRIORITY: 'deepseek-v4.1-flash-1214,gpt-6.2-sol,gpt-6.2-astra',
      ARK_AGENT_PLAN_QUEUE_BACKUPS: 'doubao-seed-2.2-turbo,gpt-6.1-sol' }, models);
    expect(lines[0]).toMatch(/1\. deepseek-v4.1-flash-1214 · 0\.6×\n2\. gpt-6.2-sol · 7\.5×\n3\. gpt-6.2-astra · 28\.6×/);
    expect(lines[1]).toMatch(/^备选\ndoubao-seed-2.2-turbo · 待准入/);
  });

  it('严格模型顺序优先于驱动顺序，同时跳过手动备选', () => {
    const policy: MixedPolicy = { strictModelOrder: true, modelOrder: ['flash', 'sol', 'astra'],
      executorOrder: ['agent-plan-codex', 'deepseek-harness'], maxAttempts: 3, cooldownMs: 1000,
      routes: [{ executor: 'agent-plan-codex', model: 'sol', policyModel: 'sol', effort: 'high' },
        { executor: 'deepseek-harness', model: 'flash', policyModel: 'flash', effort: 'none' },
        { executor: 'deepseek-harness', model: 'astra', policyModel: 'astra', effort: 'none' },
        { executor: 'deepseek-harness', model: 'backup', policyModel: 'backup', effort: 'none', automatic: false }] };
    expect(rankMixedRoutes(policy, [], {}).map(route => route.model)).toEqual(['flash', 'sol', 'astra']);
  });

  it('只用同线程逐回合的输出增量计算速度', () => {
    expect(observeOutputTokens('stats', '1', { total: { outputTokens: 80 }, last: { outputTokens: 10 } })).toBeUndefined();
    expect(observeOutputTokens('stats', '2', { total: { outputTokens: 100 } })).toBe(20);
    expect(observeOutputTokens('stats', '2', { total: { outputTokens: 121 } })).toBe(41);
    expect(sessionPlanSpeed({ elapsedMs: 2000, firstSegmentMs: 400, outputTokens: 41 }, 'agent-plan-codex')).toContain('20.5 Token/s');
    expect(sessionPlanSpeed({ elapsedMs: 2000, firstSegmentMs: 400 }, 'deepseek-harness')).not.toContain('Token/s');
  });
});
