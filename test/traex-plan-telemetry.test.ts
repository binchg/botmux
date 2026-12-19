/** 原生探测只访问目录与周额度，复用准确环境，额度接口失败不丢目录。 */
import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ initialize: vi.fn(), request: vi.fn(), close: vi.fn(), construct: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ resolveCommand: (bin: string) => ({ bin }) }));
vi.mock('../src/services/app-runner-client.js', () => ({ AppServerClient: class {
  constructor(...args: any[]) { f.construct(...args); }
  initialize = f.initialize; request = f.request; close = f.close;
} }));
import { readTraexPlanTelemetry } from '../src/services/traex-plan-telemetry.js';

const model = { id: 'seed', model: 'Seed', configName: 'Doubao-Seed', displayName: 'Seed', modelProviderId: 'trae',
  hidden: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: [], businessMetadata: {
    is_internal_usage_limit: false, load: { load_percent: 77, queue_size: null } } };
beforeEach(() => {
  f.initialize.mockReset().mockResolvedValue(undefined); f.request.mockReset(); f.close.mockReset(); f.construct.mockReset();
  f.request.mockImplementation(async method => method === 'model/list' ? { data: [model] }
    : { usage: { usage_percent: 0, quota_remaining: 300, quota_limit: 300, is_depleted: false } });
});
it('同一环境读取真实余额和模型扣额度标记，不发送模型对话', async () => {
  const env = { TRAE_CLI_HOME: '/isolated/trae', HTTPS_PROXY: 'http://proxy', NODE_CHANNEL_FD: '3',
    NODE_CHANNEL_SERIALIZATION_MODE: 'json', NO_PROXY: 'existing.internal', no_proxy: 'another.internal' };
  const result = await readTraexPlanTelemetry('/selected/traex', '/repo', env);
  expect(result.weekly).toMatchObject({ remaining: 300, limit: 300, remainingPercent: 100 });
  expect(result.models[0]).toMatchObject({ configName: 'Doubao-Seed', internalQuotaApplies: false, loadPercent: 77 });
  expect(f.construct).toHaveBeenCalledWith({ bin: '/selected/traex' }, '/repo', expect.objectContaining({
    TRAE_CLI_HOME: '/isolated/trae', HTTPS_PROXY: 'http://proxy', NO_PROXY: expect.stringContaining('.byted.org'),
  }));
  const childEnv = f.construct.mock.calls[0][2];
  expect(childEnv.NO_PROXY).toContain('existing.internal');
  expect(childEnv.no_proxy).toContain('another.internal');
  expect(childEnv.no_proxy).toBe(childEnv.NO_PROXY);
  expect(childEnv).not.toHaveProperty('NODE_CHANNEL_FD');
  expect(childEnv).not.toHaveProperty('NODE_CHANNEL_SERIALIZATION_MODE');
  expect(env.NODE_CHANNEL_FD).toBe('3');
  expect(env.NO_PROXY).toBe('existing.internal');
  expect(f.request.mock.calls.map(call => call[0]).sort()).toEqual(['model/internalUsage/read', 'model/list']);
  expect(f.close).toHaveBeenCalledOnce();
});
it('额度接口失败保留目录，分页不完整不冒充全部模型', async () => {
  f.request.mockImplementation(async method => { if (method === 'model/list') return { data: [model] }; throw new Error('unavailable'); });
  expect((await readTraexPlanTelemetry('traex', '/repo', {})).weekly).toBeUndefined();
  f.request.mockResolvedValue({ data: [model], nextCursor: 'next' });
  await expect(readTraexPlanTelemetry('traex', '/repo', {})).rejects.toThrow('catalog_incomplete');
  expect(f.close).toHaveBeenCalledTimes(2);
});
it('总超时关闭临时进程，不遗留后台请求', async () => {
  f.initialize.mockImplementation(() => new Promise(() => {}));
  await expect(readTraexPlanTelemetry('traex', '/repo', {}, 10)).rejects.toThrow('traex_plan_timeout');
  expect(f.close).toHaveBeenCalledOnce();
});

it('周额度耗尽只限制明确扣周额度的模型，其它模型保持独立', async () => {
  f.request.mockImplementation(async method => method === 'model/list' ? { data: [model,
    { ...model, id: 'limited', configName: 'limited', businessMetadata: { is_internal_usage_limit: true } }] }
    : { usage: { usage_percent: 100, quota_remaining: 0, quota_limit: 300, is_depleted: true } });
  const result = await readTraexPlanTelemetry('traex', '/repo', {});
  expect(result.models[0].quota.state).toBe('unknown');
  expect(result.models[1].quota).toMatchObject({ state: 'exhausted', remainingPercent: 0 });
});
