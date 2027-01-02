/** 验证空统计延迟补齐、TraeX 来源选择与一分钟节流，禁止永久缓存占位符。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionCardStatistics, sessionCardStatisticsNeedsRefresh } from '../src/services/session-card-statistics.js';
import { sessionModelStatus, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import * as resolver from '../src/services/transcript-resolver.js';
import * as statistics from '../src/services/codex-session-statistics.js';
import * as accounts from '../src/services/company-traex.js';
import * as plan from '../src/services/session-agent-plan.js';
import * as bytecloud from '../src/services/bytecloud-agent-plan.js';
import * as overview from '../src/services/model-usage-overview.js';
import * as codexTranscript from '../src/services/codex-transcript.js';
vi.mock('../src/services/session-store.js', () => ({ getSession: () => ({ larkAppId: 'selected', workingDir: '/workspace', createdAt: '2026-11-16T00:00:00Z' }) }));
beforeEach(() => vi.stubEnv('BOTMUX_BOT_INDEX', '2'));
afterEach(() => vi.unstubAllEnvs());
const dirs: string[] = [];
beforeEach(() => { vi.spyOn(resolver, 'resolveSessionTranscriptPath').mockReturnValue(null); });
afterEach(() => { vi.restoreAllMocks(); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })); });
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-statistics-')); dirs.push(dir);
  writeFileSync(join(dir, 'session-card-customization.json'), '{"bots":{"selected":{"modelInCard":true}}}');
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'completed', threadId: 'native-traex',
    selection: { executor: 'traex', model: 'gpt-6.1-sol', effort: 'xhigh' } });
  return dir;
};
const sample = { runningMs: 90000, tools: 95, turns: 5, inputTokens: 8000000, outputTokens: 10000, cachedTokens: 7200000, incomplete: false };

it('Tx 原生回执按缓存和输出计价，价格到达后补刷，切回 Cx 不沿用费用', () => {
  const dir = setup(), state = sessionModelStatus(dir, 's'), path = join(dir, 'tx.jsonl');
  const timestamp = '2026-12-31T10:00:00Z';
  writeFileSync(path, [{ timestamp, type: 'turn_context', payload: { model: 'Kimi-K3.1-Pro' } },
    { timestamp, type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 256000,
      total_token_usage: { input_tokens: 2000000, cached_input_tokens: 1000000, output_tokens: 10000 },
      last_token_usage: { total_tokens: 110100 } } } }].map(r => JSON.stringify(r)).join('\n') + '\n');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path, kind: 'traex' });
  vi.spyOn(accounts, 'dualCardEnv').mockReturnValue({ BOTMUX_LARK_APP_ID: 'selected' });
  const prices = vi.spyOn(plan, 'pricesFor').mockReturnValue(undefined);
  expect(sessionCardStatistics(dir, 's', state, 'zh', 'card', 0)[1]).toContain('费用待估');
  prices.mockReturnValue({ source: 'fixture', prices: [{ source: 'fixture', model: 'moonshotai/kimi-k3.1-pro',
    inputPricePerMTok: 3, cacheReadPricePerMTok: 0.01, outputPricePerMTok: 10, cacheCreationPricePerMTok: 0 }] });
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 15000)).toBe(true);
  expect(sessionCardStatistics(dir, 's', state, 'zh', 'card', 15000)[1]).toBe('估 $3.11 110.1K/43% 0.02亿 50.0% 0次');
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'running', threadId: 'native-cx',
    selection: { executor: 'codex-app', model: 'gpt-6.3-astra', effort: 'xhigh' } });
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 15001)).toBe(true);
  expect(sessionCardStatistics(dir, 's', sessionModelStatus(dir, 's'), 'zh', 'card', 15001)[1]).not.toContain('估');
});

it('首次无日志不阻塞卡片；十五秒后显示真实运行、消耗、缓存率和工具数', () => {
  const dir = setup(), state = sessionModelStatus(dir, 's');
  expect(sessionCardStatistics(dir, 's', state, 'zh', 'card', 0).join(' ')).toContain('运行—');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path: '/native-rollout', kind: 'traex' });
  vi.spyOn(statistics, 'readCodexSessionStatistics').mockReturnValue(sample);
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 14999)).toBe(false);
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 15000)).toBe(true);
  const lines = sessionCardStatistics(dir, 's', state, 'zh', 'card', 15000).join(' ');
  expect(lines).toContain('运行1分');
  expect(lines).toContain('— 0.08亿 90.0% 95次');
  expect(resolver.resolveSessionTranscriptPath).toHaveBeenCalledWith(expect.objectContaining({ cliId: 'traex', cliSessionId: 'native-traex', fresh: true }));
});

it('真实统计最多每分钟更新，无新测量时不因创建时长变化而补卡', () => {
  const dir = setup(), state = sessionModelStatus(dir, 's');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path: '/native-rollout', kind: 'traex' });
  const read = vi.spyOn(statistics, 'readCodexSessionStatistics').mockReturnValue(sample);
  sessionCardStatistics(dir, 's', state, 'zh', 'card', 0);
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 60000)).toBe(false);
  read.mockReturnValue({ ...sample, contextTokens: 189_900, contextWindowTokens: 760_000 });
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 119999)).toBe(false);
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 120000)).toBe(true);
  expect(sessionCardStatistics(dir, 's', state, 'zh', 'card', 120000)[1]).toBe('189.9K/25% 0.08亿 90.0% 95次');
});

it('已确认双模型协同（planExec，简单或复杂任务）展示详细模型统计行', () => {
  const dir = setup();
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'completed', threadId: 'native-traex',
    selection: { executor: 'agent-plan-codex', model: 'deepseek-v4.1-flash-1214', effort: 'low', planExec: true } });
  const state = sessionModelStatus(dir, 's');
  vi.spyOn(codexTranscript, 'findCodexRolloutBySessionId').mockReturnValue('/ark-rollout');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path: '/native-rollout', kind: 'traex' });
  vi.spyOn(statistics, 'readCodexSessionStatistics').mockReturnValue(sample);
  vi.spyOn(accounts, 'dualCardEnv').mockReturnValue({ BOTMUX_LARK_APP_ID: 'selected' });
  vi.spyOn(plan, 'pricesFor').mockReturnValue(undefined);
  vi.spyOn(bytecloud, 'readByteCloudPlan').mockReturnValue(undefined);
  vi.spyOn(overview, 'readModelUsageOverview').mockReturnValue({
    sessions: 1, generatedAt: 0, hourly: new Map(),
    models: [{
      model: 'gpt-6.2-sol', label: '6.2 Sol', factor: '7×', ideal: 7 / 0.6, sessions: 1,
      total: { input: 1000, output: 500, cached: 500, created: 0 }, current: { input: 1000, output: 500, cached: 500, created: 0 },
      totalUsd: 0.0021, currentUsd: 0.0021, totalPriced: true, currentPriced: true, tools: 4,
      contextTokens: 2400, contextWindow: 32000, actual: { realtime: 1 },
    }],
  });
  const usage = vi.spyOn(overview, 'readModelUsageOverview');
  const lines = sessionCardStatistics(dir, 's', state, 'zh', 'card', 0);
  expect(usage).toHaveBeenCalled();
  expect(lines[0]).toContain('运行1分');
  expect(lines[1]).toBe('6.2 Sol 7× · 理想 11.67× · 实际 实时 1.00× / 时 — / 天 —');
  expect(lines[2]).toBe('估 $0.0021 · Token 0.000015亿 · 上下文 2.4K/8% · 缓存 50.0% · 工具 4次');
  expect(lines).toHaveLength(3);
  expect(lines.join(' ')).not.toContain('累计');
  expect(lines.join(' ')).not.toContain('创建1秒');
});

it.each([
  ['模式缺失', undefined],
  ['模式未知', 'unknown-mode'],
  ['未确认布尔值', false],
])('普通单模型（%s）不展示双模型汇总，只保留两行简洁统计', (_name, planExec) => {
  const dir = setup();
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'completed', threadId: 'native-traex',
    selection: { executor: 'traex', model: 'gpt-6.1-sol', effort: 'xhigh', planExec } as any });
  const state = sessionModelStatus(dir, 's');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path: '/native-rollout', kind: 'traex' });
  vi.spyOn(statistics, 'readCodexSessionStatistics').mockReturnValue(sample);
  vi.spyOn(accounts, 'dualCardEnv').mockReturnValue({ BOTMUX_LARK_APP_ID: 'selected' });
  vi.spyOn(plan, 'pricesFor').mockReturnValue(undefined);
  const usage = vi.spyOn(overview, 'readModelUsageOverview').mockReturnValue({
    sessions: 3, generatedAt: 0, hourly: new Map(),
    models: [{
      model: 'deepseek-v4.1-flash-1214', label: '4.1 Flash', factor: '0.6×', ideal: 1, sessions: 2,
      total: { input: 1000, output: 500, cached: 500, created: 0 }, current: { input: 1000, output: 500, cached: 500, created: 0 },
      totalUsd: 0.0021, currentUsd: 0.0021, totalPriced: true, currentPriced: true, tools: 4,
      contextTokens: 2400, contextWindow: 32000, actual: { realtime: 1 },
    }],
  });
  const lines = sessionCardStatistics(dir, 's', state, 'zh', 'card', 0);
  expect(lines).toEqual(['创建不足1分钟 运行1分', '费用待估 — 0.08亿 90.0% 95次']);
  expect(lines.join(' ')).not.toContain('累计');
  expect(lines.join(' ')).not.toContain('理想');
  expect(usage).not.toHaveBeenCalled();
});
