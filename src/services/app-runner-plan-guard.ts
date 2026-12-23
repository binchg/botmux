/** 只跟随当前公司线程的新增原生回执，按同轮能力投递用量检查。 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import { matchReferencePrice, readPlanPrices, type PricedTokens, type ReferencePrice } from './agent-plan-prices.js';
import { AgentPlanUsageGuard, type PlanUsageAlert } from './agent-plan-usage-guard.js';
import { planConvergenceInstruction, writePlanGuardReceipt } from './agent-plan-guard-state.js';
import { formatAgentPlanTokens } from './agent-plan-token-units.js';
import { userTextInput, writeLine } from './app-runner-protocol.js';
import type { AppServerClient } from './app-runner-client.js';
import type { ActiveTurn, JsonObject } from './app-runner-types.js';
import type { ModelExecutor } from './model-executor.js';
import { budgetMoney, claimWorkdayBudget, readWorkdayBudget, workdayBudgetHits, type PlanBudgetHit } from './agent-plan-workday-budget.js';

interface PlanGuardOptions {
  root: string;
  sessionId: string;
  threadId: string;
  model: string;
  executor: ModelExecutor;
  turn: ActiveTurn;
  client: AppServerClient;
  emit: (kind: string, data: unknown) => void;
}

const readLimit = 2 * 1024 * 1024;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** 两条原生协议均保留缓存分类，推理不另加到输出。 */
export function planGuardUsage(row: JsonObject, executor: ModelExecutor): { at: number; used: PricedTokens; model?: string } | undefined {
  if (executor === 'deepseek-harness' && row.type === 'assistant/message') {
    const data = row.data?.usage, at = number(row.time);
    const input = number(data?.inputTokens), output = number(data?.outputTokens);
    if (at === undefined || input === undefined || output === undefined) return;
    const cached = number(data.cacheReadTokens) ?? 0, created = number(data.cacheWriteTokens) ?? 0;
    return { at, used: { input: input + cached + created, output, cached, created }, model: row.data?.message?.source?.model };
  }
  if (executor !== 'agent-plan-codex' || row.type !== 'token_usage_record') return;
  const data = row.payload?.usage, at = Date.parse(row.timestamp);
  const input = number(data?.input_tokens), output = number(data?.output_tokens);
  if (!Number.isFinite(at) || input === undefined || output === undefined) return;
  return { at, used: { input, output, cached: number(data.cached_input_tokens) ?? 0,
    created: number(data.cache_write_input_tokens ?? data.cache_creation_input_tokens) ?? 0 } };
}

function nativePath(options: PlanGuardOptions): string | undefined {
  const { root, threadId, executor } = options;
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return;
  if (executor === 'agent-plan-codex') return findCodexRolloutBySessionId(threadId, join(root, 'codex', 'sessions')) ?? undefined;
  const base = join(root, 'dsh', 'sessions');
  return readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => join(base, entry.name, threadId, 'session.v4.jsonl')).find(existsSync);
}

/** 仅在真实活动、仍处于原用户指令版本时干预，复用已有同轮 steer 队列。 */
function notifyGuard(options: PlanGuardOptions, alert: PlanUsageAlert, at: number, budget?: PlanBudgetHit[]): void {
  const { turn, client, threadId, root, sessionId, executor, emit } = options;
  const epoch = turn.guidanceEpoch, turnId = turn.turnId;
  if (!turnId) return;
  turn.steerChain = turn.steerChain.then(async () => {
    if (turn.finished || turn.userInterrupted || turn.criticalHookFailure || turn.modelSwitchPending
      || turn.turnId !== turnId || turn.guidanceEpoch !== epoch || turn.pendingSteers.length || turn.finalText.trim()) return;
    const claimed = budget?.filter(hit => claimWorkdayBudget(root, hit, 'steer', at));
    if (budget && !claimed?.length) return;
    const receipt = { ...alert, threadId, turnId, at };
    const note = `${alert.reason === 'surge' ? '连续用量偏高' : '本轮累计用量偏高'} · ${formatAgentPlanTokens(alert.tokens)} Token`
      + (alert.estimatedUsd === undefined ? '' : ` · 参考 $${alert.estimatedUsd.toFixed(2)}`);
    const instruction = claimed?.length
      ? `【方舟共享预算】${claimed.map(hit => `${hit.kind === 'day' ? '今日' : '本小时'} ${budgetMoney(hit.used, hit.limit)}`).join(' · ')}。当前话题是仍在执行的主要消耗方。\n${planConvergenceInstruction}`
      : planConvergenceInstruction;
    if (executor === 'deepseek-harness') {
      writePlanGuardReceipt(root, sessionId, { ...receipt, result: 'next-user-turn' });
      if (!claimed?.length) emit('progress', { content: `${note}。已为下次追问登记收敛检查。`, turnId, startedAtMs: turn.startedAtMs,
        updatedAtMs: at, complete: true, routingNotice: true });
      return;
    }
    try {
      await client.request('turn/steer', { threadId, expectedTurnId: turnId, input: userTextInput(instruction) });
      writePlanGuardReceipt(root, sessionId, { ...receipt, result: 'steered' });
      if (!claimed?.length && !turn.finished) emit('progress', { content: `${note}。已提醒当前模型回到主线，收敛后续工具调用。`,
        turnId, startedAtMs: turn.startedAtMs, updatedAtMs: at, complete: true, routingNotice: true });
    } catch {
      writePlanGuardReceipt(root, sessionId, { ...receipt, result: 'unavailable' });
      writeLine('[app-runner] plan usage steer unavailable');
    }
  }).catch(() => {});
}

/** 每轮只有一个轻量读者，异常或旧记录不能阻塞真实模型运行。 */
export function startAppRunnerPlanGuard(options: PlanGuardOptions) {
  const guard = new AgentPlanUsageGuard();
  let cursor = 0, inode: number | undefined, path: string | undefined;
  const seenResponses = new Set<string>();
  let pricesAt = 0, price: ReferencePrice | undefined;
  let lastBudgetCheck = 0;
  try {
    path = nativePath(options);
    if (path) { const stat = statSync(path); cursor = stat.size; inode = stat.ino; }
  } catch { /* 新线程的日志可能尚未创建。 */ }
  const timer = setInterval(() => {
    if (!options.turn.turnId || options.turn.finished || options.turn.modelSwitchPending || options.turn.userInterrupted) return;
    const now = Date.now();
    try {
      // 并行话题都可继续，只干预采集器选定的主要消耗方，且与通知分别去重。
      if (now >= lastBudgetCheck && !options.turn.pendingSteers.length) {
        const budget = readWorkdayBudget(options.root, process.env.ARK_AGENT_PLAN_APP_ID ?? '', now);
        const hits = budget?.recipient === options.sessionId ? workdayBudgetHits(budget, now) : [];
        if (hits.length) {
          lastBudgetCheck = now + 10 * 60_000;
          notifyGuard(options, { reason: 'workday-budget', minutes: 0, tokens: 0 }, now, hits);
          return;
        }
        lastBudgetCheck = now + 30_000;
      }
      path ??= nativePath(options);
      if (!path) return;
      const stat = statSync(path);
      if (inode !== undefined && (stat.ino !== inode || stat.size < cursor)) {
        cursor = stat.size; inode = stat.ino; return;
      }
      inode = stat.ino;
      if (pricesAt <= now) {
        price = matchReferencePrice(options.model, readPlanPrices(options.root, now)?.prices ?? [])?.price;
        pricesAt = now + 60_000;
      }
      if (stat.size > cursor) {
        const start = Math.max(cursor, stat.size - readLimit);
        const scan = scanJsonlFromOffset(path, start, { endOffset: stat.size, onLine: line => {
          let row: JsonObject;
          try { row = JSON.parse(line); } catch { return; }
          const sample = planGuardUsage(row, options.executor);
          if (!sample || sample.at < options.turn.startedAtMs || sample.at > now) return;
          if (row.type === 'token_usage_record') {
            const { thread_id: threadId, turn_id: turnId, root_turn_id: rootTurnId } = row.payload;
            if (threadId !== options.threadId || (turnId !== options.turn.turnId && rootTurnId !== options.turn.turnId)) return;
            const responseId = row.payload?.response_id;
            if (typeof responseId !== 'string' || seenResponses.has(responseId)) return;
            if (seenResponses.size >= 4096) seenResponses.delete(seenResponses.keys().next().value!);
            seenResponses.add(responseId);
          }
          const rate = !sample.model || sample.model === options.model ? price : undefined;
          guard.record(sample.at, sample.used, rate);
        } });
        if (scan) cursor = scan.newOffset;
      }
      const alert = guard.check(now);
      if (alert && !options.turn.pendingSteers.length) {
        guard.markHint(now);
        notifyGuard(options, alert, now);
      }
    } catch { /* 原生日志缺失或截断时等待下一条可信回执。 */ }
  }, 15_000);
  timer.unref();
  return { close: () => clearInterval(timer) };
}
