import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentPlanLaunch } from '../src/services/agent-plan-provider.js';
import { arkPlanQuotaLines, arkPlanTopicUsage } from '../src/services/ark-plan-usage.js';
import { formatAgentPlanTokens } from '../src/services/agent-plan-token-units.js';
import { mixedModels, readMixedPolicy, retainedPlanRoute, type MixedRoute } from '../src/services/mixed-model-policy.js';
import { agentPlanModels } from '../src/services/agent-plan-models.js';
import { MixedModelRouter, MixedProviderUnavailable } from '../src/services/mixed-model-router.js';
import { readSessionExecutor, readSessionModel, writeSessionExecutor, writeSessionModel } from '../src/services/session-model-store.js';
import { AgentPlanUsageGuard } from '../src/services/agent-plan-usage-guard.js';
import { planGuardUsage, startAppRunnerPlanGuard } from '../src/services/app-runner-plan-guard.js';
import { pendingPlanGuard, readPlanGuardReceipt, writePlanGuardReceipt } from '../src/services/agent-plan-guard-state.js';
import { makeTurn } from '../src/services/app-runner-protocol.js';

const temp: string[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-ark-plan-'));
  temp.push(root);
  const file = join(root, 'routes.json');
  const env = { ARK_AGENT_PLAN_ROOT: root, ARK_AGENT_PLAN_APP_ID: 'cli_target', BOTMUX_LARK_APP_ID: 'cli_target',
    MIXED_MODEL_ROUTES_FILE: file, ARK_AGENT_PLAN_CODEX_BIN: process.execPath };
  const routes: MixedRoute[] = [
    { executor: 'deepseek-harness', model: 'flash', effort: 'none', policyModel: 'flash' },
    { executor: 'agent-plan-codex', model: 'flash', effort: 'medium', policyModel: 'flash' },
  ];
  const writeRoutes = (rows: MixedRoute[]) => writeFileSync(file, JSON.stringify({ version: 1, routes: rows }));
  writeRoutes(routes);
  return { root, env, routes, writeRoutes };
}
afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('方舟 Agent Plan', () => {
  it('按亿单位压缩 Token 展示精度，最多显示到万位', () => {
    expect(formatAgentPlanTokens(18_922_000)).toBe('0.189亿');
    expect(formatAgentPlanTokens(24_000_000)).toBe('0.240亿');
    expect(formatAgentPlanTokens(47_498)).toBe('0.0005亿');
    expect(formatAgentPlanTokens(2_200)).toBe('0.000022亿');
    expect(formatAgentPlanTokens(80)).toBe('0.0000008亿');
    expect(formatAgentPlanTokens(0)).toBe('0亿');
    expect(formatAgentPlanTokens(Number.NaN)).toBe('—');
  });

  it('按话题累计已关联线程，不重复计缓存，并按真实模型标注部分估价', () => {
    const { root } = setup();
    const one = '00000000-0000-0000-0000-000000000001';
    const two = '00000000-0000-0000-0000-000000000002';
    const three = '00000000-0000-0000-0000-000000000003';
    const executor = 'deepseek-harness' as const;
    for (const [id, model] of [[one, 'flash'], [two, 'unpriced'], [three, 'flash']]) {
      const directory = join(root, 'dsh', 'sessions', 'cwd', id);
      mkdirSync(directory, { recursive: true });
      const rows = [
        { type: 'turn/start', time: 1000 },
        { type: 'tool/call', data: { callId: 'call' } },
        { type: 'request/context', data: { contextWindow: 10000 } },
        { type: 'assistant/message', data: { message: { source: { model } },
          usage: { inputTokens: 960, cacheReadTokens: 40, outputTokens: 100 } } },
        { type: 'turn/end', time: 25_000 },
      ];
      writeFileSync(join(directory, 'session.v4.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    }
    for (const threadId of [one, two, one]) writeSessionExecutor(root, { sessionId: 'topic', threadId, executor });
    const refs = readSessionExecutor(root, 'topic')?.planThreads ?? [];
    expect(refs).toHaveLength(2);
    const threads = new Map(refs.map(ref => [ref.threadId, ref.executor]));
    const prices = { source: 'fixture', prices: [{ model: 'flash', source: 'fixture', inputPricePerMTok: 10,
      outputPricePerMTok: 20, cacheReadPricePerMTok: 1, cacheCreationPricePerMTok: 0 }] };
    const usage = arkPlanTopicUsage(root, threads, one, prices);
    expect(usage.summary).toBe('话题 0.000022亿 Token · 估 $0.01（部分） · 命中 4.0% · 工具 2次');
    expect(usage.context).toBe('上下文 0.000011亿/11%');
    expect(usage.breakdown).toBe('入 0.00002亿 · 出 0.000002亿');
    expect(usage.cacheDetails).toBe('缓存 0.0000008亿 Token');
    expect(usage.runtimeSeconds).toBe(48);
  });

  it('单个峰值和间断用量不触发，连续偏高或长轮累计才提醒', () => {
    const guard = new AgentPlanUsageGuard();
    const add = (target: AgentPlanUsageGuard, minute: number, tokens: number) => {
      for (let n = 0; n < 3; n++) target.record(minute * 60_000 + n, { input: tokens / 3, output: 0, cached: 0, created: 0 });
    };
    add(guard, 0, 600_000); add(guard, 1, 2_400_000);
    expect(guard.check(2 * 60_000)).toBeUndefined();
    add(guard, 3, 2_400_000);
    expect(guard.check(4 * 60_000)).toBeUndefined();
    add(guard, 4, 2_400_000);
    expect(guard.check(5 * 60_000)).toMatchObject({ reason: 'surge', tokens: 4_800_000 });
    guard.markHint(5 * 60_000);
    add(guard, 5, 2_400_000);
    expect(guard.check(6 * 60_000)).toBeUndefined();
    const long = new AgentPlanUsageGuard();
    for (let n = 0; n <= 16; n++) add(long, n, 1_210_000);
    expect(long.check(17 * 60_000)?.reason).toBe('cumulative');
  });

  it('按原生费用识别连续异常，并保持缓存和推理口径', () => {
    const meter = new AgentPlanUsageGuard();
    const price = { model: 'sol', source: 'fixture', inputPricePerMTok: 2, outputPricePerMTok: 10,
      cacheReadPricePerMTok: 0.1, cacheCreationPricePerMTok: 2.5 };
    for (let i = 0; i < 2; i++) for (let n = 0; n < 3; n++) {
      meter.record(i * 60_000 + n, { input: 0, output: 11_000, cached: 0, created: 0 }, price);
    }
    expect(meter.check(120_000)).toMatchObject({ reason: 'surge', tokens: 66_000, estimatedUsd: 0.66 });
    expect(planGuardUsage({ type: 'assistant/message', time: 1, data: { usage: {
      inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 40, reasoningTokens: 5,
    } } }, 'deepseek-harness')).toMatchObject({ used: { input: 60, cached: 20, created: 30, output: 40 } });
  });

  it('原生回执只触发公司 Codex 同轮提醒，DeepSeek 的待提醒只随绑定线程下一条消息送达', async () => {
    const { root } = setup();
    const id = '00000000-0000-0000-0000-000000000010', thread = '00000000-0000-0000-0000-000000000011';
    const path = join(root, 'codex', 'sessions', '2026', '12', '22');
    mkdirSync(path, { recursive: true });
    const log = join(path, `rollout-2026-12-22T01-00-00-${thread}.jsonl`);
    const start = Date.parse('2026-12-22T01:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const turn = makeTurn();
    turn.turnId = 'turn';
    const request = vi.fn().mockResolvedValue({});
    const emit = vi.fn();
    const monitor = startAppRunnerPlanGuard({ root, sessionId: id, threadId: thread, model: 'sol',
      executor: 'agent-plan-codex', turn, client: { request } as any, emit });
    try {
      const rows = Array.from({ length: 6 }, (_, i) => ({ type: 'token_usage_record',
        timestamp: new Date(start + Math.floor(i / 3) * 60_000 + i + 1000).toISOString(), payload: {
          response_id: String(i), thread_id: thread, turn_id: 'turn', usage: { input_tokens: 800_000, output_tokens: 0 },
        } }));
      writeFileSync(log, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      vi.setSystemTime(start + 119_999);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith('turn/steer', expect.objectContaining({ threadId: thread, expectedTurnId: 'turn' }));
      expect(readPlanGuardReceipt(root, id)?.result).toBe('steered');
      writePlanGuardReceipt(root, id, { at: Date.now(), threadId: thread, turnId: 'another', reason: 'surge',
        minutes: 2, tokens: 4_800_000, result: 'next-user-turn' });
      expect(pendingPlanGuard(root, id, id)).toBeUndefined();
      const hint = pendingPlanGuard(root, id, thread);
      expect(hint?.text).toContain('停止偏离目标的子任务');
      hint?.confirm();
      expect(pendingPlanGuard(root, id, thread)).toBeUndefined();
    } finally { monitor.close(); vi.useRealTimers(); }
  });

  it('机器人、候选和个人账号配置相互隔离', () => {
    const { env, root, writeRoutes, routes } = setup();
    expect(() => readMixedPolicy({ ...env, BOTMUX_LARK_APP_ID: 'cli_other' })).toThrow('scope_mismatch');
    expect(() => readMixedPolicy({ MIXED_MODEL_ROUTES_FILE: env.MIXED_MODEL_ROUTES_FILE })).toThrow('invalid_mixed_policy');
    writeRoutes([...routes, { ...routes[0], executor: 'codex-app' }]);
    expect(() => readMixedPolicy(env)).toThrow('invalid_mixed_policy');
    mkdirSync(join(root, 'codex'));
    expect(() => agentPlanLaunch('agent-plan-codex', env)).toThrow('key_required');
    writeFileSync(join(root, 'api-key'), 'fixture-plan-value', { mode: 0o600 });
    const result = agentPlanLaunch('agent-plan-codex', { ...env,
      CODEX_HOME: '/personal', OPENAI_API_KEY: 'personal-key', CODEX_HOME_OVERRIDE: '/personal', TRAEX_TOKEN: 'company-token' });
    expect(result.env).toMatchObject({ CODEX_HOME: join(root, 'codex'), HOME: root, BOTMUX_ARK_PLAN_KEY: 'fixture-plan-value' });
    expect(Object.keys(result.env)).not.toEqual(expect.arrayContaining(['OPENAI_API_KEY', 'CODEX_HOME_OVERRIDE', 'TRAEX_TOKEN']));
    expect(result.args).toContain('model_providers.ark-agent-plan.requires_openai_auth=false');
  });

  it('从 Harness 降级到套餐 Codex，拒绝旧个人固定选择', async () => {
    const { env, root } = setup();
    const router = new MixedModelRouter(readMixedPolicy(env)!, join(root, 'health.json'));
    const catalog = vi.fn(), attempted: string[] = [];
    const run = async () => {
      const executor = readSessionModel(root, 'session')!.executor!;
      attempted.push(executor);
      if (executor === 'deepseek-harness') throw new MixedProviderUnavailable('429');
    };
    const options = { dataDir: root, sessionId: 'session', signal: new AbortController().signal,
      catalog, run, safe: () => true, notice: vi.fn() };
    await router.run(options);
    expect(attempted).toEqual(['deepseek-harness', 'agent-plan-codex']);
    expect(catalog).not.toHaveBeenCalled();
    writeSessionModel(root, 'session', { executor: 'codex-app', model: 'personal', effort: 'medium', routingMode: 'fixed' });
    await expect(router.run(options)).rejects.toThrow('原模型不在 Agent Plan 套餐中');
    expect(attempted).toHaveLength(2);
  });

  it('套餐路线可以直接使用 TraeX，保留原三个型号并按型号迁移旧绑定', async () => {
    const { root } = setup();
    const file = join(root, 'traex-routes.json');
    writeFileSync(file, JSON.stringify({ version: 1, strictModelOrder: true,
      modelOrder: ['deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'gpt-6.2-astra'], executorOrder: ['traex'],
      routes: [
        { executor: 'traex', model: 'deepseek-v4.1-flash-1214', policyModel: 'deepseek-v4.1-flash-1214', effort: 'max', efforts: ['low', 'high', 'max'] },
        { executor: 'traex', model: 'gpt-6.2-sol', policyModel: 'gpt-6.2-sol', effort: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { executor: 'traex', model: 'gpt-6.2-astra-ap', policyModel: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', effort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
      ] }));
    const env = { ARK_AGENT_PLAN_ROOT: root, ARK_AGENT_PLAN_APP_ID: 'cli_target', BOTMUX_LARK_APP_ID: 'cli_target',
      ARK_AGENT_PLAN_STICK_TO_MODEL: '1', MIXED_MODEL_ROUTES_FILE: file, MIXED_MODEL_HEALTH_FILE: join(root, 'traex-health.json') };
    const policy = readMixedPolicy(env)!;
    expect(policy.plan).toBe(true);
    expect(policy.explicitFallbackOnly).toBe(true);
    expect(mixedModels(policy).map(model => model.model)).toEqual([
      'deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'gpt-6.2-astra-ap']);
    expect(retainedPlanRoute(policy)).toMatchObject({ executor: 'traex', model: 'deepseek-v4.1-flash-1214', effort: 'max' });
    expect(retainedPlanRoute(policy, { executor: 'agent-plan-codex', model: 'gpt-6.2-astra', effort: 'high' }))
      .toMatchObject({ executor: 'traex', model: 'gpt-6.2-astra-ap', effort: 'high' });
    const catalog = mixedModels(policy).map(model => ({ model: model.model, displayName: model.displayName ?? model.model,
      efforts: model.supportedReasoningEfforts.map(e => e.reasoningEffort), loadPercent: 10, quota: { state: 'unknown' as const } }));
    const choices = agentPlanModels(catalog, policy, {}, [], { executor: 'traex', model: 'deepseek-v4.1-flash-1214', effort: 'max' },
      Date.now(), { policyOnly: true });
    expect(choices.rows.map(row => row.model.model)).toEqual(['deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'gpt-6.2-astra-ap']);
    expect(choices.rows[0].catalog?.loadPercent).toBe(10);
    expect(choices.next?.id).toBe('traex:gpt-6.2-sol');
    const router = new MixedModelRouter(policy, join(root, 'traex-health.json'));
    const attempted: string[] = [];
    writeSessionModel(root, 'legacy-plan', { executor: 'agent-plan-codex', model: 'gpt-6.2-astra', effort: 'high', routingMode: 'fixed' });
    await router.run({ dataDir: root, sessionId: 'legacy-plan', signal: new AbortController().signal,
      catalog: async () => catalog, safe: () => true, notice: vi.fn(), run: async () => {
        const current = readSessionModel(root, 'legacy-plan')!;
        attempted.push(`${current.executor}:${current.model}:${current.effort}`);
      } });
    expect(attempted).toEqual(['traex:gpt-6.2-astra-ap:high']);
  });

  it('只展示指定席位的有效 AFP 账期', () => {
    const identity = { account: '42', profile: 'expected', seat: 'seat-1' };
    const now = Date.parse('2026-12-22T00:00:00Z');
    const data = { viewer: { account_id: '42', profile: 'expected', tenant: 'volc' }, items: [
      { product: 'agent-plan-team', subscribed: true, seat_id: 'seat-1', periods: [
        { label: 'weekly', total: 200, used: 62, reset_at: '2026-12-28T00:00:00+08:00' },
        { label: 'monthly', total: 20, used: 2, reset_at: '2026-12-12T00:00:00+08:00' },
      ] },
    ] };
    expect(arkPlanQuotaLines(data, identity, now)).toEqual([expect.stringContaining('已用 62 · 剩余 138 / 200 AFP')]);
    expect(arkPlanQuotaLines(data, { ...identity, seat: 'seat-2' }, now)).toEqual([]);
    expect(arkPlanQuotaLines(data, { ...identity, account: '43' }, now)).toEqual([]);
  });
});
