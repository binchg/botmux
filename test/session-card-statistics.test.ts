/** 验证空统计延迟补齐、TraeX 来源选择与一分钟节流，禁止永久缓存占位符。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionCardStatistics, sessionCardStatisticsNeedsRefresh } from '../src/services/session-card-statistics.js';
import { sessionModelStatus, writeSessionModelRuntime, writePlanThreadPair } from '../src/services/session-model-store.js';
import { PlanMeter, recordPlanUsage } from '../src/services/plan-exec-usage.js';
import { planner, worker } from '../src/services/plan-exec-mode.js';
import * as resolver from '../src/services/transcript-resolver.js';
import * as statistics from '../src/services/codex-session-statistics.js';
import * as accounts from '../src/services/company-traex.js';
import * as plan from '../src/services/session-agent-plan.js';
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
  expect(sessionCardStatistics(dir, 's', sessionModelStatus(dir, 's'), 'zh', 'card', 15001)[1]).toBe('0.02亿 110.1K/43% 50.0% 0次');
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

it('历史 Sol 回执缺失时只列可核实的用量，不跨话题扫描、不把缺失标成零', () => {
  const dir = setup();
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'completed', threadId: 'native-traex',
    selection: { executor: 'agent-plan-codex', model: 'deepseek-v4.1-flash-1214', effort: 'low', planExec: true } });
  const state = sessionModelStatus(dir, 's');
  vi.spyOn(codexTranscript, 'findCodexRolloutBySessionId').mockReturnValue('/ark-rollout');
  vi.mocked(resolver.resolveSessionTranscriptPath).mockReturnValue({ path: '/native-rollout', kind: 'traex' });
  vi.spyOn(statistics, 'readCodexSessionStatistics').mockReturnValue(sample);
  vi.spyOn(accounts, 'dualCardEnv').mockReturnValue({ BOTMUX_LARK_APP_ID: 'selected' });
  vi.spyOn(plan, 'pricesFor').mockReturnValue(undefined);
  const usage = vi.spyOn(overview, 'readModelUsageOverview');
  const lines = sessionCardStatistics(dir, 's', state, 'zh', 'card', 0);
  expect(usage).not.toHaveBeenCalled();
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('运行1分');
  expect(lines[1]).toBe('主—/总费用待估 0.08亿（部分） — 90.0% 95次');
  expect(lines.join(' ')).not.toMatch(/理想|实际|Sol|实时|估 \\$0/);
});

it.each([true, false])('同执行线程按未取整金额合计，旧话题明确标注缺失，历史缺失 %s', legacy => {
  const dir = setup(), path = join(dir, 'ds.jsonl'), threadId = 'native-ds';
  vi.stubEnv('BOTMUX_LARK_APP_ID', 'selected');
  const runtime = { sessionId: 's', pid: process.pid, phase: 'completed' as const, threadId };
  writeSessionModelRuntime(dir, { ...runtime, selection: { ...worker, planExec: undefined } });
  const price = { source: 'fixture', inputPricePerMTok: 1, cacheReadPricePerMTok: 0.1,
    cacheCreationPricePerMTok: 2, outputPricePerMTok: 10 };
  const prices = vi.spyOn(plan, 'pricesFor').mockReturnValue({ source: 'fixture',
    prices: [{ ...price, model: worker.model }, { ...price, model: planner.model }] });
  vi.spyOn(accounts, 'dualCardEnv').mockReturnValue({ BOTMUX_LARK_APP_ID: 'selected' });
  vi.spyOn(codexTranscript, 'findCodexRolloutBySessionId').mockReturnValue(path);
  writeFileSync(path, [{ type: 'turn_context', payload: { model: worker.model } },
    { timestamp: '2027-01-02T00:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 260000,
      total_token_usage: { input_tokens: 1000000, cached_input_tokens: 500000, output_tokens: 3400 },
      last_token_usage: { total_tokens: 212700 } } } }].map(r => JSON.stringify(r)).join('\n') + '\n');
  const line = (now: number) => sessionCardStatistics(dir, 's', sessionModelStatus(dir, 's'), 'zh', 'card', now)[1];
  expect(line(0)).toBe('$0.58 0.01亿 212.7K/82% 50.0% 0次');
  writeSessionModelRuntime(dir, { ...runtime, selection: worker });
  if (legacy) writePlanThreadPair(dir, { sessionId: 's', execThreadId: threadId,
    planThreadId: 'old', scope: 'fixture', turnId: 't', continuity: 'new' });
  expect(line(1)).toContain('主—/总$0.58 0.01亿（部分）');
  const meter = new PlanMeter();
  meter.observe({ inputTokens: 10000, cachedInputTokens: 0, cacheWriteInputTokens: 1000, outputTokens: 300 });
  for (let i = 0; i < 2; i++) recordPlanUsage(dir, 's', threadId, 'sol', meter);
  expect(sessionCardStatisticsNeedsRefresh(dir, 's', 'zh', 'card', 60001)).toBe(true);
  const suffix = legacy ? '（部分）' : '';
  expect(line(60001)).toBe('主$0.01 0.00亿/总$0.60 0.01亿' + suffix + ' 212.7K/82% 50.0% 0次');
  meter.observe({ inputTokens: 44000, cachedInputTokens: 25000, cacheWriteInputTokens: 1000, outputTokens: 700 });
  recordPlanUsage(dir, 's', threadId, 'sol', meter);
  prices.mockReturnValue(undefined);
  expect(line(120001)).toContain('主费用待估 0.00亿/总费用待估 0.01亿');
  writeSessionModelRuntime(dir, { ...runtime, selection: { ...worker, planExec: undefined } });
  expect(line(120002)).toBe('费用待估 0.01亿 212.7K/82% 50.0% 0次');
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
