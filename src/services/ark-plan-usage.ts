/** 方舟官方 AFP 账期和独立执行器的原生会话计数。 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentPlanProcessEnv } from './agent-plan-provider.js';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { findTraexRolloutBySessionId } from './traex-transcript.js';
import { readCodexSessionStatistics } from './codex-session-statistics.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import type { ModelExecutor } from './model-executor.js';
import { matchReferencePrice, referenceCost, type PriceSnapshot, type PricedTokens } from './agent-plan-prices.js';
import { readThreadReferenceCost } from './agent-plan-cost.js';
import { formatAgentPlanTokens } from './agent-plan-token-units.js';

const format = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 4 });
const quantity = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const windows: Record<string, string> = { '5h': '5小时', daily: '日', weekly: '周', monthly: '月' };

interface QuotaIdentity { account: string; profile: string; seat?: string }
/** 仅接受显式绑定的方舟账号、套餐和席位，避开机器上的任何默认账户。 */
export function arkPlanQuotaLines(payload: any, identity: QuotaIdentity, now: number): string[] {
  if (payload?.viewer?.tenant !== 'volc' || String(payload.viewer.account_id) !== identity.account
    || payload.viewer.profile !== identity.profile || !Array.isArray(payload.items)) return [];
  const product = identity.seat ? 'agent-plan-team' : 'agent-plan';
  const records = payload.items.filter((row: any) => row.product === product && row.subscribed === true
    && (identity.seat ? row.seat_id === identity.seat : row.edition === 'personal'));
  if (records.length !== 1 || !Array.isArray(records[0].periods)) return [];
  return records[0].periods.flatMap((row: any) => {
    const label = typeof row.label === 'string' && Object.hasOwn(windows, row.label) ? windows[row.label] : undefined;
    const used = quantity(row.used), total = quantity(row.total), resetAt = Date.parse(row.reset_at);
    if (!label || used === undefined || !total || !Number.isFinite(resetAt) || resetAt <= now) return [];
    const reset = new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return [`${label}额度 · 已用 ${format(used)} · 剩余 ${format(Math.max(0, total - used))} / ${format(total)} AFP · ${reset} 重置`];
  });
}

interface QuotaSnapshot { nextAt: number; updatedAt?: number; pending?: boolean; payload?: unknown }
const quotas = new Map<string, QuotaSnapshot>();
export function readArkPlanQuota(root: string, env: NodeJS.ProcessEnv, now: number): string[] {
  const bin = env.ARK_AGENT_PLAN_ARKCLI_BIN, account = env.ARK_AGENT_PLAN_ACCOUNT;
  const profile = env.ARK_AGENT_PLAN_QUOTA_PROFILE, seat = env.ARK_AGENT_PLAN_SEAT;
  if (!bin || !isAbsolute(bin) || !account || !profile) return [];
  const identity = { account, profile, seat };
  const key = JSON.stringify([root, bin, identity]);
  let state = quotas.get(key);
  if (!state) { state = { nextAt: 0 }; quotas.set(key, state); }
  if (!state.pending && state.nextAt <= now) {
    const target = state;
    target.pending = true;
    target.nextAt = now + 60_000;
    const args = ['usage', 'plan', '--product', seat ? 'agent-plan-team' : 'agent-plan', '--format', 'json', '--profile', profile];
    if (seat) args.push('--seat', seat);
    const home = join(root, 'quota');
    execFile(bin, args, { cwd: home, env: { ...agentPlanProcessEnv(env), HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
      timeout: 12_000, maxBuffer: 128 * 1024 }, (error, stdout) => {
      target.pending = false;
      if (error) return;
      try { target.payload = JSON.parse(stdout); target.updatedAt = Date.now(); } catch { /* 保留仍在有效期的官方回执。 */ }
    });
  }
  if (!state.updatedAt || now - state.updatedAt > 15 * 60_000) return [];
  return arkPlanQuotaLines(state.payload, identity, now);
}

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; calls: number; offset: number; inode: number;
  byModel: Map<string, PricedTokens>; tools: Set<string>; context?: number; contextWindow?: number;
  runningMs: number; turnStarted?: number }
const dshStats = new Map<string, Usage>();
function dshUsage(root: string, thread: string): Usage | undefined {
  try {
    const sessions = join(root, 'dsh', 'sessions');
    const path = readdirSync(sessions, { withFileTypes: true }).filter(file => file.isDirectory())
      .map(file => join(sessions, file.name, thread, 'session.v4.jsonl')).find(existsSync);
    if (!path) return;
    const stat = statSync(path);
    let usage = dshStats.get(path);
    if (!usage || usage.inode !== stat.ino || usage.offset > stat.size) {
      usage = { inode: stat.ino, offset: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0,
        byModel: new Map(), tools: new Set(), runningMs: 0 };
      if (dshStats.size >= 128) dshStats.delete(dshStats.keys().next().value!);
      dshStats.set(path, usage);
    }
    const target = usage;
    if (stat.size > target.offset) {
      const scan = scanJsonlFromOffset(path, target.offset, { endOffset: stat.size, onLine: line => {
        const row = JSON.parse(line);
        if (row.type === 'tool/call' && typeof row.data?.callId === 'string') target.tools.add(row.data.callId);
        if (row.type === 'request/context') target.contextWindow = quantity(row.data?.contextWindow);
        if (row.type === 'turn/start') target.turnStarted = quantity(row.time);
        if (row.type === 'turn/end' && target.turnStarted !== undefined) {
          const end = quantity(row.time);
          if (end !== undefined && end >= target.turnStarted) target.runningMs += end - target.turnStarted;
          target.turnStarted = undefined;
        }
        if (row.type !== 'assistant/message') return;
        const data = row.data?.usage;
        const input = quantity(data?.inputTokens), output = quantity(data?.outputTokens);
        if (input === undefined || output === undefined) return;
        const cacheRead = quantity(data.cacheReadTokens) ?? 0;
        const created = quantity(data.cacheWriteTokens) ?? 0;
        const fullInput = input + cacheRead + created;
        target.context = fullInput + output;
        target.input += fullInput;
        target.output += output;
        target.cacheRead += cacheRead;
        target.cacheWrite += created;
        target.calls++;
        const model = row.data?.message?.source?.model;
        if (typeof model === 'string' && /^[\w./-]{1,120}$/.test(model)) {
          const bucket = target.byModel.get(model) ?? { input: 0, output: 0, cached: 0, created: 0 };
          bucket.input += fullInput;
          bucket.output += output;
          bucket.cached += cacheRead;
          bucket.created += created;
          target.byModel.set(model, bucket);
        }
      } });
      if (scan) target.offset = scan.newOffset;
    }
    return target.calls ? target : undefined;
  } catch { return; }
}

const cacheHit = (cache: number | undefined, input: number) => cache !== undefined && input > 0 && cache <= input
  ? ` · 命中率 ${(cache / input * 100).toFixed(1)}%` : '';
interface UsageLines { summary: string; breakdown?: string; cacheDetails?: string; context?: string; runtimeSeconds?: number }

function usageLines(input: number, output: number, cache: number | undefined, compact: boolean): UsageLines {
  const hit = cacheHit(cache, input);
  const details = `当前线程 Token · 输入 ${format(input)} · 输出 ${format(output)}${cache === undefined ? '' : ` · 缓存命中 ${format(cache)}`}`;
  if (compact) return {
    summary: `入 ${formatAgentPlanTokens(input)} · 出 ${formatAgentPlanTokens(output)}`,
    cacheDetails: cache === undefined ? undefined : `缓存 ${formatAgentPlanTokens(cache)} Token`,
  };
  return { summary: details + (cache === undefined ? ' · 缓存命中 —' : '') + hit };
}

export function arkPlanTokenLines(root: string, executor?: ModelExecutor, thread?: string): UsageLines {
  if (thread && /^[a-f0-9-]{36}$/i.test(thread)) {
    if (executor === 'deepseek-harness') {
      const usage = dshUsage(root, thread);
      if (usage) return usageLines(usage.input, usage.output, usage.cacheRead, false);
    }
    if (executor === 'agent-plan-codex') {
      const path = findCodexRolloutBySessionId(thread, join(root, 'codex', 'sessions'));
      const stats = path && readCodexSessionStatistics(path);
      if (stats && stats.inputTokens !== undefined && stats.outputTokens !== undefined) {
        return usageLines(stats.inputTokens, stats.outputTokens, stats.cachedTokens, false);
      }
    }
    if (executor === 'traex') {
      const path = findTraexRolloutBySessionId(thread);
      const stats = path && readCodexSessionStatistics(path);
      if (stats && stats.inputTokens !== undefined && stats.outputTokens !== undefined) {
        return usageLines(stats.inputTokens, stats.outputTokens, stats.cachedTokens, false);
      }
    }
  }
  return { summary: '当前线程 Token · 暂未读取到用量' };
}

/** 合计此话题已关联且可读的方舟线程。费用只按实际模型、缓存和用量做参考估计。 */
export function arkPlanTopicUsage(root: string, threads: ReadonlyMap<string, ModelExecutor>, active?: string, prices?: PriceSnapshot,
  running = false, now = Date.now()): UsageLines {
  let input = 0, output = 0, cached = 0, writes = 0, counted = 0, read = 0, tools = 0, pricedTokens = 0, usd = 0;
  let runningMs = 0;
  let contextTokens: number | undefined, contextWindow: number | undefined;
  let incomplete = false;
  for (const [thread, executor] of threads) {
    if (!/^[a-f0-9-]{36}$/i.test(thread)) continue;
    if (executor === 'deepseek-harness') {
      const usage = dshUsage(root, thread);
      if (!usage) continue;
      input += usage.input;
      output += usage.output;
      cached += usage.cacheRead;
      writes += usage.cacheWrite;
      counted++;
      read++;
      tools += usage.tools.size;
      runningMs += usage.runningMs;
      if (thread === active) {
        contextTokens = usage.context;
        contextWindow = usage.contextWindow;
        if (running && usage.turnStarted !== undefined) runningMs += Math.max(0, now - usage.turnStarted);
      }
      for (const [model, tokens] of usage.byModel) {
        const price = prices && matchReferencePrice(model, prices.prices);
        if (!price) continue;
        pricedTokens += tokens.input + tokens.output;
        usd += referenceCost(tokens, price.price);
      }
    } else if (executor === 'agent-plan-codex') {
      const path = findCodexRolloutBySessionId(thread, join(root, 'codex', 'sessions'));
      if (!path) continue;
      const stats = readCodexSessionStatistics(path, now, running && active === thread);
      if (!stats || stats.inputTokens === undefined || stats.outputTokens === undefined) continue;
      const cost = readThreadReferenceCost(path, prices);
      input += cost?.usage.input ?? stats.inputTokens;
      output += cost?.usage.output ?? stats.outputTokens;
      read++;
      tools += stats.tools;
      runningMs += stats.runningMs;
      if (thread === active) { contextTokens = stats.contextTokens; contextWindow = stats.contextWindowTokens; }
      if (stats.cachedTokens !== undefined) { cached += cost?.usage.cached ?? stats.cachedTokens; counted++; }
      if (!cost) continue;
      writes += cost.usage.created;
      incomplete ||= cost.incomplete;
      pricedTokens += cost.pricedTokens;
      usd += cost.totalUsd;
    } else if (executor === 'traex') {
      const path = findTraexRolloutBySessionId(thread);
      if (!path) continue;
      const stats = readCodexSessionStatistics(path, now, running && active === thread);
      if (!stats || stats.inputTokens === undefined || stats.outputTokens === undefined) continue;
      const cost = readThreadReferenceCost(path, prices);
      input += cost?.usage.input ?? stats.inputTokens;
      output += cost?.usage.output ?? stats.outputTokens;
      read++;
      tools += stats.tools;
      runningMs += stats.runningMs;
      if (thread === active) { contextTokens = stats.contextTokens; contextWindow = stats.contextWindowTokens; }
      if (stats.cachedTokens !== undefined) { cached += cost?.usage.cached ?? stats.cachedTokens; counted++; }
      if (!cost) continue;
      writes += cost.usage.created;
      incomplete ||= cost.incomplete;
      pricedTokens += cost.pricedTokens;
      usd += cost.totalUsd;
    }
  }
  if (!read) return { summary: '' };
  const total = input + output;
  const usage = usageLines(input, output, counted === read ? cached : undefined, true);
  const partial = incomplete || read < threads.size;
  const amount = usd > 0 && usd < .01 ? usd.toFixed(4) : usd.toFixed(2);
  const estimate = pricedTokens > 0 ? `估 $${amount}${pricedTokens < total || partial ? '（部分）' : ''}`
    : total > 0 ? '费用待估' : undefined;
  const hit = counted === read ? cacheHit(cached, input).replace(' · 命中率 ', '') : '';
  const context = contextTokens === undefined || !contextWindow ? undefined
    : `上下文 ${formatAgentPlanTokens(contextTokens)}/${Math.round(contextTokens / contextWindow * 100)}%`;
  const seconds = Math.floor(runningMs / 1000);
  const runtimeSeconds = seconds >= 60 ? seconds - seconds % 60 : seconds || undefined;
  return { summary: [`话题 ${formatAgentPlanTokens(total)} Token${partial ? '（部分）' : ''}`, estimate,
    hit && `命中 ${hit}`, tools > 0 ? `工具 ${tools}次` : undefined].filter(Boolean).join(' · '),
    breakdown: usage.summary,
    cacheDetails: [usage.cacheDetails, writes > 0 ? `写缓存 ${formatAgentPlanTokens(writes)} Token` : undefined].filter(Boolean).join(' · '),
    context, runtimeSeconds };
}
