import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentPlanLaunch } from '../src/services/agent-plan-provider.js';
import { arkPlanQuotaLines, arkPlanTopicUsage } from '../src/services/ark-plan-usage.js';
import { readMixedPolicy, type MixedRoute } from '../src/services/mixed-model-policy.js';
import { MixedModelRouter, MixedProviderUnavailable } from '../src/services/mixed-model-router.js';
import { readSessionExecutor, readSessionModel, writeSessionExecutor, writeSessionModel } from '../src/services/session-model-store.js';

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
    expect(usage.summary).toBe('话题 2.2K Token · 估 $0.01（部分） · 命中 4.0% · 工具 2次');
    expect(usage.context).toBe('上下文 1.1K/11%');
    expect(usage.breakdown).toBe('入 2K · 出 200');
    expect(usage.cacheDetails).toBe('缓存 80 Token');
    expect(usage.runtimeSeconds).toBe(48);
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
