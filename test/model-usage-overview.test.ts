// 验证模型汇总的会话去重、北京时间分桶区间倍率与费用/Token 拆分展示顺序。
import { beforeEach, expect, it, vi } from 'vitest';
import type { PriceSnapshot, PricedTokens } from '../src/services/agent-plan-prices.js';

const f = vi.hoisted(() => ({
  sessions: [] as any[],
  runtime: new Map<string, any>(),
  binding: new Map<string, any>(),
  last: new Map<string, any>(),
  cost: new Map<string, any>(),
  stats: new Map<string, any>(),
}));
vi.mock('../src/services/session-store.js', () => ({
  listSessions: () => f.sessions,
  getSession: (id: string) => f.sessions.find(row => row.sessionId === id),
}));
vi.mock('../src/services/session-model-store.js', () => ({
  sessionModelStatus: (_dir: string, id: string) => ({ runtime: f.runtime.get(id), desired: undefined, runnerAlive: true }),
  readSessionExecutor: (_dir: string, id: string) => f.binding.get(id),
  readLastUsedPlanModel: (_dir: string, id: string) => f.last.get(id),
}));
vi.mock('../src/services/transcript-resolver.js', () => ({ resolveSessionTranscriptPath: () => null }));
vi.mock('../src/services/codex-transcript.js', () => ({ findCodexRolloutBySessionId: (id: string) => `/ark/${id}` }));
vi.mock('../src/services/traex-transcript.js', () => ({ findTraexRolloutBySessionId: () => undefined }));
vi.mock('../src/services/agent-plan-cost.js', () => ({ readThreadReferenceCost: (path: string) => f.cost.get(path) }));
vi.mock('../src/services/codex-session-statistics.js', () => ({ readCodexSessionStatistics: (path: string) => f.stats.get(path) }));

import { modelActualMultiplier, modelUsageLines, readModelUsageOverview, type ModelUsageOverview } from '../src/services/model-usage-overview.js';

const HOUR = 3_600_000, BEIJING = 8 * HOUR;
const tokens = (input = 0, output = 0, cached = 0): PricedTokens => ({ input, output, cached, created: 0 });
const price = (model: string, input: number, output: number) => ({
  model, inputPricePerMTok: input, outputPricePerMTok: output, cacheReadPricePerMTok: input, cacheCreationPricePerMTok: input, source: 'test',
});
const snapshot: PriceSnapshot = {
  source: 'test',
  prices: [price('deepseek-v4.1-flash-1214', 1, 1), price('gpt-6.2-sol', 10, 1), price('glm-5.4', 4, 4)],
};
const hour = (at: number) => Math.floor((at + BEIJING) / HOUR);
const now = Date.UTC(2027, 0, 2, 4, 30); // 北京时间 12:30

beforeEach(() => {
  f.sessions = [];
  f.runtime.clear(); f.binding.clear(); f.last.clear(); f.cost.clear(); f.stats.clear();
});

it('卡片先展示费用与 Token 拆分，倍率紧邻模型，其余指标放后', () => {
  const row = {
    model: 'gpt-6.2-sol', label: '6.2 Sol', factor: '7×', ideal: 7 / 0.6, sessions: 2,
    total: tokens(5000, 1000, 3430), current: tokens(800, 200, 100), totalUsd: 0.0021, currentUsd: 0.0004,
    totalPriced: true, currentPriced: true, tools: 4, contextTokens: 2400, contextWindow: 32000,
    actual: { realtime: 1, hour: undefined, day: undefined },
  };
  const overview: ModelUsageOverview = { sessions: 3, models: [row], hourly: new Map(), generatedAt: 0 };
  const lines = modelUsageLines(overview);
  expect(lines).toEqual([
    '6.2 Sol 7× · 理想 11.67× · 实际 实时 1.00× / 时 — / 天 —',
    '估 $0.0004 · Token 0.00001亿 · 上下文 2.4K/8% · 缓存 12.5% · 工具 4次',
  ]);
  expect(lines.join(' ')).not.toContain('累计');
  expect(lines.join(' ')).not.toContain('总 ');
});

it('已确认双模型协同只展示当前 worker 与 planner，不混入历史 Astra', () => {
  f.sessions = [{ sessionId: 's1', larkAppId: 'app', workingDir: '/w' }];
  f.runtime.set('s1', { threadId: 't1', phase: 'running',
    selection: { executor: 'agent-plan-codex', model: 'deepseek-v4.1-flash-1214', effort: 'low', planExec: true } });
  f.cost.set('/ark/t1', { hourly: new Map([
    [`${hour(now)}|deepseek-v4.1-flash-1214`, tokens(100, 100)],
    [`${hour(now)}|gpt-6.2-sol`, tokens(200, 100)],
    [`${hour(now)}|gpt-6.2-astra`, tokens(9000, 9000)],
  ]) });
  const overview = readModelUsageOverview('/data', 's1', 'app', {
    'deepseek-v4.1-flash-1214': { factor: '0.6×' }, 'gpt-6.2-sol': { factor: '7×' },
  }, snapshot, now)!;
  expect(overview.models.map(row => row.label)).toEqual(['4.1 Flash', '6.2 Sol']);
  expect(modelUsageLines(overview).join('\n')).not.toContain('Astra');
});

it('实际倍率按区间分别汇总分子分母后相除，左闭右开，空窗口为 undefined', () => {
  const h = hour(now);
  const hourly = new Map<string, PricedTokens>([
    [`${h}|gpt-6.2-sol`, tokens(3000, 0)],
    [`${h + 1}|gpt-6.2-sol`, tokens(0, 1000)],
    [`${h + 2}|gpt-6.2-sol`, tokens(9000, 0)],
  ]);
  const start = h * HOUR - BEIJING;
  // 两小时窗口内：(3000*10 + 1000*1) / (3000*1 + 1000*1) = 7.75，不是单次倍率的平均值。
  expect(modelActualMultiplier({ hourly }, 'GPT-6.2-Sol', snapshot, { start, end: start + 2 * HOUR })).toBeCloseTo(7.75, 6);
  expect(modelActualMultiplier({ hourly }, 'gpt-6.2-sol', snapshot, { start: start + 2 * HOUR, end: start + 3 * HOUR })).toBeCloseTo(10, 6);
  expect(modelActualMultiplier({ hourly }, 'gpt-6.2-sol', snapshot, { start: start + 3 * HOUR, end: start + 4 * HOUR })).toBeUndefined();
  const noBaseline = { source: 'test', prices: [price('gpt-6.2-sol', 10, 1)] };
  expect(modelActualMultiplier({ hourly }, 'gpt-6.2-sol', noBaseline)).toBeUndefined();
});

it('按稳定会话去重并只展示当前与基准两个模型，模型名归一后计算理想与实际倍率', () => {
  f.sessions = [
    { sessionId: 's1', larkAppId: 'app', workingDir: '/w' },
    { sessionId: 's2', larkAppId: 'app', workingDir: '/w' },
    { sessionId: 's3', larkAppId: 'other', workingDir: '/w' },
  ];
  f.runtime.set('s1', { threadId: 't1', phase: 'running', selection: { executor: 'agent-plan-codex', model: 'GPT-6.2-Sol' } });
  f.binding.set('s1', { executor: 'agent-plan-codex', threadId: 't1', planThreads: [{ executor: 'agent-plan-codex', threadId: 't1' }] });
  f.last.set('s2', { executor: 'agent-plan-codex', threadId: 't2', model: 'deepseek-v4.1-flash-1214' });
  f.cost.set('/ark/t1', { hourly: new Map([
    [`${hour(now)}|gpt-6.2-sol`, tokens(1000, 1000)],
    [`${hour(now)}|deepseek-v4.1-flash-1214`, tokens(2000, 2000)],
  ]) });
  f.cost.set('/ark/t2', { hourly: new Map([
    [`${hour(now)}|deepseek-v4.1-flash-1214`, tokens(2000, 2000)],
    [`${hour(now)}|glm-5.4`, tokens(500, 500)],
  ]) });
  f.stats.set('/ark/t1', { tools: 4, contextTokens: 2400, contextWindowTokens: 32000 });
  f.stats.set('/ark/t2', { tools: 99, contextTokens: 9000, contextWindowTokens: 32000 });
  const overview = readModelUsageOverview('/data', 's1', 'app', {
    'deepseek-v4.1-flash-1214': { factor: '0.6×' }, 'gpt-6.2-sol': { factor: '7×' },
  }, snapshot, now)!;
  expect(overview.sessions).toBe(2);
  expect(overview.models.map(row => row.label)).toEqual(['6.2 Sol', '4.1 Flash']);
  const sol = overview.models[0];
  expect(sol.factor).toBe('7×');
  expect(sol.ideal).toBeCloseTo(7 / 0.6, 6);
  expect(sol.sessions).toBe(1);
  expect(sol.total.input).toBe(1000);
  expect(sol.current.input).toBe(1000);
  expect(sol.actual.realtime).toBeCloseTo((1000 * 10 + 1000 * 1) / (1000 + 1000), 6);
  expect(sol.actual.hour).toBeCloseTo((1000 * 10 + 1000 * 1) / (1000 + 1000), 6);
  expect(sol.actual.day).toBeCloseTo((1000 * 10 + 1000 * 1) / (1000 + 1000), 6);
  expect(sol.contextTokens).toBe(2400);
  expect(sol.tools).toBe(4);
  const flash = overview.models[1];
  expect(flash.ideal).toBeCloseTo(1, 6);
  expect(flash.actual.realtime).toBeCloseTo(1, 6);
  expect(flash.tools).toBe(0);
});

it('6.2 倍率以 DS 0.6 为基准显示 10.33×，带秒等非倍数单位时不计算理想倍率', () => {
  const hourly = new Map<string, PricedTokens>([[`${hour(now)}|gpt-6.2-sol`, tokens(1000, 0)]]);
  const factors = { 'deepseek-v4.1-flash-1214': { factor: '0.6×' }, 'gpt-6.2-sol': { factor: '6.2×' } };
  f.sessions = [{ sessionId: 's1', larkAppId: 'app', workingDir: '/w' }];
  f.runtime.set('s1', { threadId: 't1', phase: 'running', selection: { executor: 'agent-plan-codex', model: 'gpt-6.2-sol' } });
  f.cost.set('/ark/t1', { hourly });
  const overview = readModelUsageOverview('/data', 's1', 'app', factors, snapshot, now)!;
  expect(overview.models[0].ideal).toBeCloseTo(6.2 / 0.6, 6);
  expect(modelUsageLines(overview)[0]).toContain('理想 10.33×');
  const wrongUnit = readModelUsageOverview('/data', 's1', 'app', {
    'deepseek-v4.1-flash-1214': { factor: '0.6×' }, 'gpt-6.2-sol': { factor: '6.2s' },
  }, snapshot, now)!;
  expect(wrongUnit.models[0].ideal).toBeUndefined();
  expect(modelUsageLines(wrongUnit)[0]).toContain('理想 —');
});
