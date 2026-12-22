/** 真实价格参考的计数边界：缓存/推理不可双算，模型切换/账期/重放必须正确。 */
import { afterEach, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchReferencePrice, parseReferencePrices, referenceCost, referencePriceLabel } from '../src/services/agent-plan-prices.js';
import { readThreadReferenceCost, threadCostLines } from '../src/services/agent-plan-cost.js';
import { parseTraexWeeklyQuota } from '../src/services/traex-plan-telemetry.js';
import { agentPlanModels, agentPlanModelStatus } from '../src/services/agent-plan-models.js';

const price = { model: 'openai/gpt-a', inputPricePerMTok: 10, outputPricePerMTok: 50,
  cacheReadPricePerMTok: 1, cacheCreationPricePerMTok: 12.5, source: 'openrouter' };
const snapshot = { source: 'openrouter', updatedAt: '2026-12-19T00:00:00Z', prices: [price, { ...price, model: 'deepseek/deepseek-v4.1-flash' }] };
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
/** 构造原生格式的最小 Token 回执，不包含对话内容。 */
const token = (input: number, cached = 0, created = 0, output = 0, at = '2026-12-18T18:00:00Z') => ({ type: 'event_msg', timestamp: at,
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached,
    cache_creation_input_tokens: created, output_tokens: output, reasoning_output_tokens: output / 2 } } } });
const context = (model: string) => ({ type: 'turn_context', payload: { model } });
const lines = (rows: any[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
/** 每个测试独立文件，允许验证追加和重写时的游标行为。 */
function file(rows: any[]) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-cost-')); dirs.push(dir);
  const path = join(dir, 'usage.jsonl'); writeFileSync(path, lines(rows)); return path;
}

it('参考价只匹配准确型号或明确的同系列日期版本，不能误匹配 batch 或高档模型', () => {
  const prices = [...snapshot.prices, { ...price, model: 'openai/gpt-b-pro' }, { ...price, model: 'openai/gpt-c:batch' }];
  expect(matchReferencePrice('GPT-A', prices)).toMatchObject({ approximate: false, price });
  expect(matchReferencePrice('deepseek-v4.1-flash-1214', prices)).toMatchObject({ approximate: true });
  expect(matchReferencePrice('gpt-b', prices)).toBeUndefined();
  expect(matchReferencePrice('gpt-c', prices)).toBeUndefined();
  expect(referencePriceLabel('unknown', prices)).toBe('参考价未收录');
  expect(parseReferencePrices({ prices: [price, { ...price, inputPricePerMTok: -1 }] }).prices).toEqual([price]);
});

it('缓存读写从输入扣除，推理已经计入输出，未指定写缓存价格按普通输入计', () => {
  const usage = { input: 1000000, cached: 600000, created: 300000, output: 100000 };
  expect(referenceCost(usage, price)).toBeCloseTo(10.35);
  expect(referenceCost(usage, { ...price, cacheCreationPricePerMTok: 0 })).toBeCloseTo(9.6);
});

it('按事件所属模型收费，重复累计不重计，按北京时间账期分月', () => {
  const path = file([context('gpt-a'), token(1000000, 0, 0, 0, '2026-11-30T15:59:59Z'),
    context('unpriced'), token(2000000), context('gpt-a'), token(3000000, 500000), token(3000000, 500000)]);
  const cost = readThreadReferenceCost(path, snapshot, Date.parse('2026-12-19T00:00:00Z'))!;
  expect(cost).toMatchObject({ totalUsd: 15.5, monthUsd: 5.5, tokens: 3000000, pricedTokens: 2000000 });
  expect(threadCostLines(cost, snapshot)[0]).toContain('定价覆盖 66.7%');
  appendFileSync(path, lines([token(3100000, 500000)]));
  expect(readThreadReferenceCost(path, snapshot)!.totalUsd).toBeCloseTo(16.5);
});

it('日志原地改写重建累计，部分尾行不计，未定价不得冒充零花费', () => {
  const path = file([context('gpt-a'), token(1000000)]);
  expect(readThreadReferenceCost(path, snapshot)!.totalUsd).toBe(10);
  writeFileSync(path, lines([context('unpriced'), token(2000000)]) + '{"type":');
  const cost = readThreadReferenceCost(path, snapshot)!;
  expect(cost.pricedTokens).toBe(0);
  expect(threadCostLines(cost, snapshot)[0]).toContain('暂不可计算');
});

it('优先读取当前 Codex 原生写缓存量，已包含在输入中，只按写缓存单价计费', () => {
  const event = token(1000000, 600000, 0);
  const original = event.payload.info.total_token_usage;
  const updated = { ...event, payload: { ...event.payload, info: {
    total_token_usage: { ...original, cache_write_input_tokens: 300000 },
  } } };
  const result = readThreadReferenceCost(file([context('gpt-a'), updated]), snapshot)!;
  expect(result.tokens).toBe(1000000);
  expect(result.usage.created).toBe(300000);
  expect(result.totalUsd).toBeCloseTo(5.35);
});

it('模型切换后累计计数重置，仅计算服务端本次用量并抵抗重复回执', () => {
  const reset: any = token(100, 50, 0, 10);
  reset.payload.info.last_token_usage = reset.payload.info.total_token_usage;
  const path = file([context('gpt-a'), token(1000000), context('deepseek-v4.1-flash-1214'), reset, reset]);
  const cost = readThreadReferenceCost(path, snapshot)!;
  expect(cost.tokens).toBe(1000110);
  expect(cost.totalUsd).toBeCloseTo(10.00105);
  expect(cost.approximate).toEqual(['deepseek-v4.1-flash-1214 → deepseek/deepseek-v4.1-flash']);
});

it('共享周额度和每模型扣费标记不能互相冒充', () => {
  const shared = parseTraexWeeklyQuota({ usage_percent: 20, quota_remaining: 240, quota_limit: 300,
    is_depleted: false, reset_time: 1797782399 })!;
  expect(shared).toMatchObject({ remainingPercent: 80, remaining: 240, limit: 300 });
  const row = agentPlanModels([{ model: 'gpt-a', displayName: 'GPT-A', efforts: ['high'], quota: { state: 'unknown' },
    internalQuotaApplies: false, loadPercent: 138 }], undefined, {}, []).rows[0];
  row.sharedQuota = shared; row.botQueued = 0;
  expect(agentPlanModelStatus(row)).toBe('额度 不扣内部周额度 · 队列 未提供 · 本 bot 排队 0 · 负载 138%');
  row.catalog!.internalQuotaApplies = true;
  expect(agentPlanModelStatus(row)).toContain('共享周额度剩余 80%');
  expect(parseTraexWeeklyQuota({ usage_percent: 101 })).toBeUndefined();
});
