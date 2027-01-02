/** 按模型汇总 Botmux 会话用量；只读本机执行器原生日志，不保存正文或凭据。 */
import { join } from 'node:path';
import { arkHome } from './ark-codex-menu.js';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { findTraexRolloutBySessionId } from './traex-transcript.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { readCodexSessionStatistics } from './codex-session-statistics.js';
import { readThreadReferenceCost } from './agent-plan-cost.js';
import { readSessionExecutor, sessionModelStatus, readLastUsedPlanModel } from './session-model-store.js';
import { listSessions, getSession } from './session-store.js';
import { matchReferencePrice, referenceCost, type PriceSnapshot, type PricedTokens } from './agent-plan-prices.js';
import { seatModelFor, type SeatModel } from './bytecloud-agent-plan.js';
import { formatAgentPlanTokens } from './agent-plan-token-units.js';
import { planner, worker } from './plan-exec-mode.js';

export const BASELINE_MODEL = 'deepseek-v4.1-flash-1214';
const TRACKED = new Set(['agent-plan-codex', 'deepseek-harness', 'traex']);
const HOUR = 3_600_000, DAY = 86_400_000, BEIJING = 8 * HOUR;
const keys = ['input', 'output', 'cached', 'created'] as const;
const zero = (): PricedTokens => ({ input: 0, output: 0, cached: 0, created: 0 });
const add = (target: PricedTokens, value: PricedTokens) => { for (const key of keys) target[key] += value[key]; };
const tokensOf = (value: PricedTokens) => value.input + value.output;
const hourIndex = (at: number) => Math.floor((at + BEIJING) / HOUR);
const dayIndex = (at: number) => Math.floor((at + BEIJING) / DAY);

/** 日志、套餐配置和历史绑定里的模型名大小写及 -ap 后缀不统一，统一归一后再聚合。 */
export function canonicalModel(model: string): string {
  return (model ?? '').trim().toLowerCase()
    .replace(/^(openai|deepseek|z-ai|moonshotai|bytedance-seed)\//, '').replace(/-ap$/, '');
}

const factorNumber = (factor?: string) => {
  // 只接受明确倍数单位，避免把秒等其他单位误当成倍率。
  const match = factor && /^(\d+(?:\.\d+)?)\s*[xX×倍]$/.exec(factor.trim());
  return match ? Number(match[1]) : undefined;
};
const factorText = (factor?: string) => factor ?? '—';
const multiplierText = (value?: number) => value === undefined ? '—' : `${value.toFixed(2)}×`;
const MODEL_LABELS: Record<string, string> = {
  'deepseek-v4.1-flash-1214': '4.1 Flash', 'kimi-k3.1-pro': 'Kimi K3.1 Pro',
  'glm-5.4': 'GLM 5.4', 'doubao-seed-code-ultrafast': 'Seed UltraFast',
};
const modelLabel = (model: string) => {
  const key = canonicalModel(model);
  const gpt = /^gpt-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/.exec(key);
  if (gpt) {
    const name = gpt[2].split('-').map(part => part ? part[0].toUpperCase() + part.slice(1) : '').join(' ');
    return `${gpt[1]} ${name}`;
  }
  return MODEL_LABELS[key] ?? key;
};

interface ModelAggregate {
  model: string; sessions: Set<string>; total: PricedTokens; current: PricedTokens;
  tools: number; contextTokens?: number; contextWindow?: number;
}
export interface ModelUsageRow {
  model: string; label: string; factor?: string; ideal?: number; sessions: number;
  total: PricedTokens; current: PricedTokens; totalUsd: number; currentUsd: number;
  totalPriced: boolean; currentPriced: boolean; tools: number;
  contextTokens?: number; contextWindow?: number;
  actual: { realtime?: number; hour?: number; day?: number };
}
export interface ModelUsageOverview {
  sessions: number; models: ModelUsageRow[]; hourly: ReadonlyMap<string, PricedTokens>; generatedAt: number;
}

/** 同一份用量按当前模型价对比 DS 基准价，只做同口径参考比较，不冒充实扣。 */
function actualRatio(model: string, usage: PricedTokens, snapshot?: PriceSnapshot): number | undefined {
  if (!snapshot || tokensOf(usage) === 0) return undefined;
  const modelPrice = matchReferencePrice(model, snapshot.prices);
  const basePrice = matchReferencePrice(BASELINE_MODEL, snapshot.prices);
  if (!modelPrice || !basePrice) return undefined;
  const denominator = referenceCost(usage, basePrice.price);
  return denominator > 0 ? referenceCost(usage, modelPrice.price) / denominator : undefined;
}

function bucketUsage(hourly: ReadonlyMap<string, PricedTokens>, model: string, startHour: number, endHour: number) {
  const target = canonicalModel(model);
  const usage = zero();
  let found = false;
  for (const [key, value] of hourly) {
    const split = key.indexOf('|');
    if (split < 0) continue;
    const hour = Number(key.slice(0, split));
    if (!Number.isFinite(hour) || hour < startHour || hour >= endHour) continue;
    if (canonicalModel(key.slice(split + 1)) !== target) continue;
    add(usage, value);
    found = true;
  }
  return found ? usage : undefined;
}

/** 按指定区间（左闭右开）汇总后相除；空窗口或缺少基准价返回 undefined，不显示 0×。 */
export function modelActualMultiplier(overview: Pick<ModelUsageOverview, 'hourly'>, model: string,
  snapshot?: PriceSnapshot, range?: { start?: number; end?: number }): number | undefined {
  const start = range?.start === undefined ? -Infinity : hourIndex(range.start);
  const end = range?.end === undefined ? Infinity : hourIndex(range.end);
  const usage = bucketUsage(overview.hourly, model, start, end);
  return usage ? actualRatio(canonicalModel(model), usage, snapshot) : undefined;
}

function routeFor(sessionId: string, dir: string) {
  const state = sessionModelStatus(dir, sessionId);
  const binding = readSessionExecutor(dir, sessionId);
  const last = readLastUsedPlanModel(dir, sessionId);
  const routes = new Map<string, string>();
  const addRoute = (threadId?: string, executor?: string) => {
    if (threadId && executor && TRACKED.has(executor)) routes.set(threadId, executor);
  };
  addRoute(state.runtime?.threadId, state.runtime?.selection?.executor);
  addRoute(binding?.threadId, binding?.executor);
  for (const ref of binding?.planThreads ?? []) addRoute(ref.threadId, ref.executor);
  addRoute(last?.threadId, last?.executor);
  const selectedModel = state.runtime?.selection?.executor && TRACKED.has(state.runtime.selection.executor)
    ? canonicalModel(state.runtime.selection.model) : undefined;
  return { state, routes, selectedModel, lastModel: canonicalModel(last?.model ?? '') || undefined };
}

function transcript(executor: string, sessionId: string, threadId: string, appId: string, cwd?: string): string | undefined {
  if (executor === 'traex') return findTraexRolloutBySessionId(threadId) ?? undefined;
  const arkPath = findCodexRolloutBySessionId(threadId, join(arkHome(appId), 'sessions'));
  if (arkPath) return arkPath;
  return resolveSessionTranscriptPath({ cliId: 'codex', sessionId, cliSessionId: threadId, cwd, fresh: true })?.path;
}

/** 扫描当前机器人绑定到公司执行器的会话；累计会话按稳定 Botmux sessionId 去重。 */
export function readModelUsageOverview(dir: string, sessionId: string, appId: string, factors?: Record<string, SeatModel>,
  snapshot?: PriceSnapshot, now = Date.now()): ModelUsageOverview | undefined {
  const session = getSession(sessionId);
  if (!session || !appId) return;
  const aggregates = new Map<string, ModelAggregate>();
  const hourly = new Map<string, PricedTokens>();
  const seenPaths = new Set<string>();
  const ensure = (model: string) => {
    const key = canonicalModel(model);
    let row = aggregates.get(key);
    if (!row) {
      row = { model: key, sessions: new Set(), total: zero(), current: zero(), tools: 0 };
      aggregates.set(key, row);
    }
    return row;
  };
  let all: ReturnType<typeof listSessions> = [];
  try { all = listSessions().filter(row => row.larkAppId === appId); } catch { return; }
  const currentRoute = routeFor(sessionId, dir);
  const currentModel = currentRoute.selectedModel ?? currentRoute.lastModel;
  if (currentModel) ensure(currentModel).sessions.add(sessionId);
  for (const row of all) {
    const { state, routes, selectedModel, lastModel } = routeFor(row.sessionId, dir);
    if (row.sessionId !== sessionId && !routes.size && !selectedModel && !lastModel) continue;
    for (const [threadId, executor] of routes) {
      const path = transcript(executor, row.sessionId, threadId, appId, row.workingDir);
      if (!path || seenPaths.has(path)) continue;
      seenPaths.add(path);
      const cost = readThreadReferenceCost(path, snapshot, now);
      if (!cost) continue;
      const modelsInPath = new Set<string>();
      for (const [key, usage] of cost.hourly) {
        const split = key.indexOf('|');
        if (split < 0) continue;
        const model = canonicalModel(key.slice(split + 1));
        if (!model || model === 'unknown' || tokensOf(usage) === 0) continue;
        modelsInPath.add(model);
        const hour = Number(key.slice(0, split));
        const item = ensure(model);
        item.sessions.add(row.sessionId);
        add(item.total, usage);
        if (row.sessionId === sessionId) add(item.current, usage);
        if (row.sessionId === sessionId && Number.isFinite(hour) && hour >= 0) {
          const globalKey = `${hour}|${model}`;
          const bucket = hourly.get(globalKey) ?? zero();
          add(bucket, usage); hourly.set(globalKey, bucket);
        }
      }
      const stats = readCodexSessionStatistics(path, now, row.sessionId === sessionId && state.runnerAlive && state.runtime?.phase === 'running');
      const statsModel = row.sessionId === sessionId ? currentModel ?? [...modelsInPath][0]
        : lastModel ?? [...modelsInPath][0];
      if (stats && statsModel && aggregates.has(statsModel)) {
        const item = aggregates.get(statsModel)!;
        if (row.sessionId === sessionId) {
          item.tools += stats.tools;
          item.contextTokens = stats.contextTokens;
          item.contextWindow = stats.contextWindowTokens;
        }
      }
    }
  }
  const baselineFactor = factorNumber(seatModelFor(factors, BASELINE_MODEL)?.factor) ?? 0.6;
  const planExec = currentRoute.state.runtime?.selection?.planExec === true;
  const preferred = (planExec
    ? [currentModel ?? canonicalModel(worker.model), canonicalModel(planner.model)]
    : [currentModel, canonicalModel(planner.model), BASELINE_MODEL, ...aggregates.keys()])
    .filter((value): value is string => !!value);
  const ordered = [...new Set(preferred)].map(model => aggregates.get(model))
    .filter((value): value is ModelAggregate => !!value)
    .sort((a, b) => Number(b.model === currentModel) - Number(a.model === currentModel) || tokensOf(b.total) - tokensOf(a.total))
    .slice(0, 2);
  if (!ordered.length) return;
  const nowHour = hourIndex(now), nowDay = dayIndex(now);
  const hourStart = nowHour * HOUR - BEIJING, dayStart = nowDay * DAY - BEIJING;
  const modelView = (row: ModelAggregate) => {
    const factor = seatModelFor(factors, row.model)?.factor;
    const factorValue = factorNumber(factor);
    const ideal = factorValue === undefined || !(baselineFactor > 0) ? undefined : factorValue / baselineFactor;
    const totalPrice = pricedCost(row.total, snapshot, row.model);
    const currentPrice = pricedCost(row.current, snapshot, row.model);
    return { model: row.model, label: modelLabel(row.model), factor, ideal, sessions: row.sessions.size,
      total: row.total, current: row.current, totalUsd: totalPrice.usd, currentUsd: currentPrice.usd,
      totalPriced: totalPrice.priced, currentPriced: currentPrice.priced,
      tools: row.tools, contextTokens: row.contextTokens, contextWindow: row.contextWindow,
      actual: {
        realtime: actualRatio(row.model, row.current, snapshot),
        hour: modelActualMultiplier({ hourly }, row.model, snapshot, { start: hourStart, end: hourStart + HOUR }),
        day: modelActualMultiplier({ hourly }, row.model, snapshot, { start: dayStart, end: dayStart + DAY }),
      } };
  };
  const models = ordered.map(modelView);
  return { sessions: new Set(ordered.flatMap(row => [...row.sessions])).size, models, hourly, generatedAt: now };
}

/** 缺少参考价时返回未命中，不把零费用写成真实估算。 */
function pricedCost(usage: PricedTokens, snapshot: PriceSnapshot | undefined, model: string) {
  const tokens = tokensOf(usage);
  if (!snapshot || !tokens) return { usd: 0, priced: false };
  const match = matchReferencePrice(model, snapshot.prices);
  if (!match) return { usd: 0, priced: false };
  return { usd: referenceCost(usage, match.price), priced: true };
}

const formatCost = (usd: number, pricedFlag: boolean, total: number) => {
  if (!total) return '估 $0';
  if (!pricedFlag) return '—';
  return `估 $${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
};
const formatContext = (tokens: number) => tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M`
  : tokens >= 1000 ? `${Number((tokens / 1000).toFixed(1))}K` : `${tokens}`;
const formatOther = (row: ModelUsageRow) => {
  const context = row.contextTokens !== undefined && row.contextWindow
    ? `上下文 ${formatContext(row.contextTokens)}/${Math.round(row.contextTokens / row.contextWindow * 100)}%` : undefined;
  const cache = row.current.input > 0 ? `缓存 ${(Math.min(1, row.current.cached / row.current.input) * 100).toFixed(1)}%` : undefined;
  return [context, cache, row.tools > 0 ? `工具 ${row.tools}次` : undefined].filter(Boolean).join(' · ');
};

/** 卡片文本：只展示当前会话和当前模式涉及的模型，费用与 Token 精简前置。 */
export function modelUsageLines(overview: ModelUsageOverview): string[] {
  const lines: string[] = [];
  for (const row of overview.models) {
    const actual = `实时 ${multiplierText(row.actual.realtime)} / 时 ${multiplierText(row.actual.hour)} / 天 ${multiplierText(row.actual.day)}`;
    lines.push(`${row.label} ${factorText(row.factor)} · 理想 ${multiplierText(row.ideal)} · 实际 ${actual}`);
    const current = tokensOf(row.current);
    const cost = formatCost(row.currentUsd, row.currentPriced, current);
    const token = current ? `Token ${formatAgentPlanTokens(current)}` : undefined;
    const other = formatOther(row);
    lines.push([cost, token, other].filter(Boolean).join(' · '));
  }
  return lines;
}
