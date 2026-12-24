/** 快照后台刷新、失败旧值和机器人隔离，避免卡片阻塞与错误的实时状态。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const f = vi.hoisted(() => ({ sessions: {} as Record<string, any>, fetch: vi.fn(), stats: vi.fn(), prices: vi.fn() }));
vi.mock('../src/services/session-store.js', () => ({ getSession: (id: string) => f.sessions[id], listSessions: () => Object.values(f.sessions) }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => ({ config: { cliId: 'codex-app', workingDir: '/tmp',
  env: { TRAEX_ADAPTIVE_MODELS: 'gpt-a,gpt-b' } } }) }));
vi.mock('../src/services/traex-plan-telemetry.js', () => ({ readTraexPlanTelemetry: f.fetch }));
vi.mock('../src/services/agent-plan-prices.js', async original => ({ ...await original<object>(), fetchReferencePrices: f.prices }));
vi.mock('../src/services/transcript-resolver.js', () => ({ resolveSessionTranscriptPath: () => ({ path: '/usage' }) }));
vi.mock('../src/services/codex-session-statistics.js', () => ({ readCodexSessionStatistics: f.stats }));
import { config } from '../src/config.js';
import { rememberAgentPlanCard, sessionAgentPlanNeedsRefresh, sessionAgentPlanView } from '../src/services/session-agent-plan.js';
import { writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';

const originalDir = config.session.dataDir;
let dir: string;
const catalog = ['gpt-a', 'gpt-b'].map(model => ({ model, displayName: model, efforts: ['xhigh'], loadPercent: 25, quota: { state: 'unknown' } }));
const selection = { model: 'gpt-a', effort: 'xhigh', executor: 'traex' as const, routingMode: 'adaptive' as const };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
  for (const key of ['MIXED_MODEL_ROUTES_FILE', 'MIXED_MODEL_HEALTH_FILE', 'TRAEX_ADAPTIVE_ENABLED']) vi.stubEnv(key, undefined);
  dir = mkdtempSync(join(tmpdir(), 'agent-plan-')); config.session.dataDir = dir;
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { target: { agentPlan: { monthlyUsd: 1500 } } } }));
  f.sessions = { one: { sessionId: 'one', larkAppId: 'target', status: 'active', cliId: 'codex-app', rootMessageId: 'root' },
    two: { sessionId: 'two', larkAppId: 'other', status: 'active', cliId: 'codex-app' } };
  f.fetch.mockReset().mockResolvedValue({ models: catalog, weekly: { remainingPercent: 100, remaining: 300, limit: 300, depleted: false } });
  f.prices.mockReset().mockResolvedValue({ source: 'openrouter', prices: [] });
  f.stats.mockReset().mockReturnValue({ inputTokens: 100, outputTokens: 30, cachedTokens: 60 });
  writeSessionModel(dir, 'one', selection);
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running', selection, threadId: 'native-one' });
});
afterEach(() => { config.session.dataDir = originalDir; rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); vi.unstubAllEnvs(); });

/** 等待单次目录 Promise 完成，不用真实超时或重复请求。 */
async function settled() { await Promise.resolve(); await Promise.resolve(); }

it('只给显式启用的机器人展示，目录请求不阻塞首张卡', async () => {
  expect(sessionAgentPlanView(dir, 'two')).toBeUndefined();
  expect(f.fetch).not.toHaveBeenCalled();
  const cold = sessionAgentPlanView(dir, 'one')!;
  expect(cold.fresh).toBe(false);
  expect(cold.billing.join(' ')).toContain('参考计价');
  expect(cold.catalogLabel).toBe('目录读取中');
  await settled();
  const ready = sessionAgentPlanView(dir, 'one')!;
  expect(ready.fresh).toBe(true);
  expect(ready.tokens).toContain('输入 100 · 输出 30 · 缓存 60（含于输入） · 命中率 60.0%');
  expect(ready.next?.id).toBe('traex:gpt-b');
  expect(ready.quotaLine).toContain('100%（300/300）');
  expect(ready.traexRows).toHaveLength(2);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('专属套餐保留额度和当前模型，常规用量补刷限频，设置变化立即补刷', () => {
  f.sessions.one.larkAppId = 'cli_target';
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { cli_target: { agentPlan: { monthlyUsd: 1500 } } } }));
  const routes = join(dir, 'routes.json');
  writeFileSync(routes, JSON.stringify({ version: 1, routes: [{ executor: 'deepseek-harness', model: 'flash', policyModel: 'flash', effort: 'max' }] }));
  vi.stubEnv('ARK_AGENT_PLAN_ROOT', dir);
  vi.stubEnv('ARK_AGENT_PLAN_APP_ID', 'cli_target');
  vi.stubEnv('ARK_AGENT_PLAN_STICK_TO_MODEL', '1');
  vi.stubEnv('MIXED_MODEL_ROUTES_FILE', routes);
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running',
    selection: { executor: 'deepseek-harness', model: 'flash', effort: 'max', routingMode: 'fixed' }, threadId: 'plan-thread' });
  const view = sessionAgentPlanView(dir, 'one')!;
  expect(view).toMatchObject({ billing: [], quotaLine: '方舟套餐 AFP · 暂无有效授权快照',
    current: { id: 'deepseek-harness:flash' }, queue: '上游排队人数未提供' });
  const now = Date.now();
  rememberAgentPlanCard(dir, 'one', 'compact', { ...view, tokens: '更早用量' }, now);
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'compact', now + 59_999)).toBe(false);
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'compact', now + 60_000)).toBe(true);
  writeSessionModel(dir, 'one', { executor: 'deepseek-harness', model: 'flash', effort: 'max', routingMode: 'fixed' });
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'compact', now + 1)).toBe(true);
});

it('套餐路线改用 TraeX 后仍只列出原三个模型并按目录刷新状态', async () => {
  f.sessions.one.larkAppId = 'cli_target';
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { cli_target: { agentPlan: { monthlyUsd: 1500 } } } }));
  const routes = join(dir, 'traex-routes.json');
  writeFileSync(routes, JSON.stringify({ version: 1, strictModelOrder: true,
    modelOrder: ['deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'gpt-6.2-astra'],
    executorOrder: ['traex'], maxAttempts: 3, cooldownMs: 120000, routes: [
      { executor: 'traex', model: 'deepseek-v4.1-flash-1214', policyModel: 'deepseek-v4.1-flash-1214', effort: 'max', efforts: ['low', 'high', 'max'] },
      { executor: 'traex', model: 'gpt-6.2-sol', policyModel: 'gpt-6.2-sol', effort: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { executor: 'traex', model: 'gpt-6.2-astra-ap', policyModel: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra',
        effort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
    ] }));
  vi.stubEnv('ARK_AGENT_PLAN_ROOT', dir);
  vi.stubEnv('ARK_AGENT_PLAN_APP_ID', 'cli_target');
  vi.stubEnv('ARK_AGENT_PLAN_STICK_TO_MODEL', '1');
  vi.stubEnv('MIXED_MODEL_ROUTES_FILE', routes);
  f.fetch.mockResolvedValue({ models: [
    { model: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek-V4.1-Flash-1214', efforts: ['low', 'high', 'max'], loadPercent: 7, quota: { state: 'unknown' } },
    { model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh'], loadPercent: 22, quota: { state: 'unknown' } },
    { model: 'gpt-6.2-astra-ap', displayName: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh'], loadPercent: 31, quota: { state: 'unknown' } },
  ], weekly: { remainingPercent: 80, depleted: false } });
  const selection = { executor: 'traex' as const, model: 'gpt-6.2-astra-ap', effort: 'high', routingMode: 'fixed' as const };
  writeSessionModel(dir, 'one', selection);
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running', selection, threadId: 'traex-thread' });
  const cold = sessionAgentPlanView(dir, 'one')!;
  expect(cold.fresh).toBe(false);
  expect(cold.rows).toHaveLength(3);
  await settled();
  const ready = sessionAgentPlanView(dir, 'one')!;
  expect(ready.fresh).toBe(true);
  expect(ready.rows.map(row => row.model.model)).toEqual(['gpt-6.2-astra-ap', 'deepseek-v4.1-flash-1214', 'gpt-6.2-sol']);
  expect(ready.modelOrder).toEqual(['deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'gpt-6.2-astra-ap']);
  expect(ready.current?.id).toBe('traex:gpt-6.2-astra-ap');
  expect(ready.rows.find(row => row.model.model === 'deepseek-v4.1-flash-1214')?.catalog?.loadPercent).toBe(7);
  expect(ready.traexRows).toEqual([]);
});

it('只有真实可见内容变化才刷新，失败保留旧数据且禁止切换', async () => {
  rememberAgentPlanCard(dir, 'one', 'card', sessionAgentPlanView(dir, 'one'));
  await settled();
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'card')).toBe(true);
  rememberAgentPlanCard(dir, 'one', 'card', sessionAgentPlanView(dir, 'one'));
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'card')).toBe(false);
  f.fetch.mockRejectedValue(new Error('offline'));
  vi.setSystemTime(Date.now() + 60_001);
  sessionAgentPlanView(dir, 'one'); await settled();
  const old = sessionAgentPlanView(dir, 'one')!;
  expect(old.fresh).toBe(false);
  expect(old.current?.catalog?.loadPercent).toBe(25);
  expect(old.catalogLabel).toContain('旧快照');
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it('当前请求的队列位置单独展示，重新选模时不能沿用旧模型和队列', async () => {
  sessionAgentPlanView(dir, 'one'); await settled();
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running', selection,
    routing: { executor: 'traex', state: 'queued', effort: 'xhigh', position: 27 } });
  expect(sessionAgentPlanView(dir, 'one')?.queue).toBe('本轮排队第 27 位');
  expect(sessionAgentPlanView(dir, 'one')?.current?.botQueued).toBe(1);
  f.sessions.two.status = 'active';
  writeSessionModelRuntime(dir, { sessionId: 'two', pid: process.pid, phase: 'running', selection,
    routing: { executor: 'traex', state: 'queued', effort: 'xhigh', position: 1 } });
  expect(sessionAgentPlanView(dir, 'one')?.current?.botQueued).toBe(1);
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running', selection,
    routing: { executor: 'traex', state: 'selecting', effort: 'xhigh', position: 27 } });
  const waiting = sessionAgentPlanView(dir, 'one')!;
  expect(waiting.current).toBeUndefined();
  expect(waiting.queue).toBe('本轮无排队回执');
});

it('关闭或接管的会话不显示额度，禁用后允许清理原卡面板', async () => {
  sessionAgentPlanView(dir, 'one'); await settled();
  rememberAgentPlanCard(dir, 'one', 'card', sessionAgentPlanView(dir, 'one'));
  f.sessions.one.status = 'closed';
  expect(sessionAgentPlanView(dir, 'one')).toBeUndefined();
  expect(sessionAgentPlanNeedsRefresh(dir, 'one', 'card')).toBe(true);
  f.sessions.one.status = 'active'; f.sessions.one.adoptedFrom = 'external';
  expect(sessionAgentPlanView(dir, 'one')).toBeUndefined();
});
