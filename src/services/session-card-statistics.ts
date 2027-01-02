/** 即时卡统计快照：首次空值稍后重试，有真实数据后最多每分钟更新一次。 */
import { join } from 'node:path';
import { arkHome } from './ark-codex-menu.js';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { getSession } from './session-store.js';
import { readPlanUsage, sessionModelStatus } from './session-model-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { readCodexSessionStatistics, codexStatisticsText, type ToolActivity } from './codex-session-statistics.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { dualCardEnv } from './company-traex.js';
import { readThreadReferenceCost, type ThreadCost } from './agent-plan-cost.js';
import { matchReferencePrice, referenceCost, type PriceSnapshot } from './agent-plan-prices.js';
import { planner } from './plan-exec-mode.js';
import { pricesFor } from './session-agent-plan.js';

type State = ReturnType<typeof sessionModelStatus>;
interface Snapshot { lines: string[]; signature: string; nextAt: number; thread: string; activity?: ToolActivity }
const snapshots = new Map<string, Snapshot>();
const keyFor = (dir: string, id: string, locale: string | undefined, card: string) => `${dir}:${id}:${locale ?? 'zh'}:${card}`;

const threadKey = (state: State) => [state.runtime?.selection?.executor, state.runtime?.threadId,
  state.runtime?.selection?.planExec === true, state.runtime?.phase, state.runtime?.turnId].join(':');

// 累计量统一以亿为单位保留两位小数，只有当前上下文使用 K。
const tokens = (n?: number) => n === undefined ? '—' : (n / 1e8).toFixed(2) + '亿';
const money = (n?: number) => n === undefined ? '费用待估' : n > 0 && n < 0.0001 ? '<$0.0001'
  : '$' + n.toFixed(n > 0 && n < 0.01 ? 4 : 2);
const partial = (cost?: ThreadCost) => !!cost && (cost.incomplete || cost.pricedTokens < cost.tokens);

/** 主为只读 Sol 累计值。总为主加当前执行线程，先按原始分量分别计价，再相加和取整。 */
function pairUsage(dir: string, id: string, app: string, exec: string, workerTokens: number | undefined,
  worker: ThreadCost | undefined, prices: PriceSnapshot | undefined) {
  let saved;
  try { saved = readPlanUsage(dir, id, app, exec); } catch { /* 旧记录损坏也要保留执行用量。 */ }
  const usage = saved?.model === planner.model && saved.total;
  const count = usage && usage.input + usage.output;
  const match = prices && matchReferencePrice(planner.model, prices.prices);
  const main = count && match && usage ? referenceCost(usage, match.price) : undefined;
  const sum = worker?.pricedTokens && main !== undefined ? worker.totalUsd + main : undefined;
  const total = count && workerTokens !== undefined ? count + workerTokens : workerTokens;
  const incomplete = !count || saved?.incomplete || saved?.pending || partial(worker) || workerTokens === undefined;
  const displayed = !count && worker?.pricedTokens ? worker.totalUsd : sum;
  return '主' + (count ? money(main) + ' ' + tokens(count) : '—')
    + '/总' + money(displayed) + ' ' + tokens(total) + (incomplete ? '（部分）' : '');
}

/** 使用实际执行器与原生线程查找日志；允许首次未落盘的路径在下一窗口重新解析。 */
function measure(dir: string, id: string, state: State, locale: string | undefined, now: number): Snapshot {
  const session = getSession(id);
  const env = dualCardEnv(session?.larkAppId);
  const ark = state.runtime?.selection?.executor === 'agent-plan-codex' && env;
  const path = ark && state.runtime?.threadId && findCodexRolloutBySessionId(state.runtime.threadId, join(arkHome(ark.BOTMUX_LARK_APP_ID), 'sessions'));
  const resolved = ark ? (path ? { path } : undefined) : resolveSessionTranscriptPath({ cliId: state.runtime?.selection?.executor === 'traex' ? 'traex' : 'codex',
    sessionId: id, cliSessionId: state.runtime?.threadId ?? session?.cliSessionId, cwd: session?.workingDir, fresh: true });
  const stats = resolved ? readCodexSessionStatistics(resolved.path, now, state.runnerAlive && state.runtime?.phase === 'running') : undefined;
  const prices = env ? pricesFor(`${dir}:${session?.larkAppId}`, { ...process.env, ...env }, now) : undefined;
  const tx = state.runtime?.selection?.executor === 'traex';
  const tid = state.runtime?.threadId;
  const paid = stats && resolved && env && (ark || tx) && tid;
  const cost = paid && prices ? readThreadReferenceCost(resolved.path, prices, now) : undefined;
  const usd = cost?.pricedTokens ? cost.totalUsd : undefined;
  const price = paid ? money(usd) + (partial(cost) ? '（部分）' : '') : undefined;
  const count = stats?.inputTokens !== undefined && stats.outputTokens !== undefined ? stats.inputTokens + stats.outputTokens : undefined;
  const compact = locale !== 'en' && !tx && !['0', '1'].includes(process.env.BOTMUX_BOT_INDEX ?? '0');
  const pair = stats && ark && state.runtime?.selection?.planExec && tid
    ? pairUsage(dir, id, ark.BOTMUX_LARK_APP_ID, tid, count, cost, prices) : undefined;
  const usage = pair ?? [price, tokens(count)].filter(Boolean).join(' ');
  const lines = codexStatisticsText(stats, session?.createdAt, now, locale === 'en', compact ? usage : undefined).split('\n');
  if (!compact && price) lines[1] = (pair ?? (usd === undefined ? price : '估 ' + price)) + ' ' + lines[1];
  const activity = ark && state.runnerAlive && state.runtime?.phase === 'running' && /deepseek/i.test(state.runtime.selection?.model ?? '')
    && stats?.activity?.turnId === state.runtime.turnId ? stats?.activity : undefined;
  if (activity && now - activity.since >= 60_000 && locale !== 'en') {
    const waiting = activity.pending ? '等工具返回' + Math.floor((now - activity.lastEvent) / 1000) + '秒' : '';
    const returned = activity.returned ? '工具已返回' + activity.returned + '次' : '';
    const hint = waiting || returned;
    if (hint) lines[0] += ' · ' + hint;
  }
  return { lines, thread: threadKey(state), activity,
    signature: stats ? JSON.stringify([resolved?.path, usage, stats.runningMs, stats.tools, stats.inputTokens, stats.outputTokens,
      stats.cachedTokens, stats.contextTokens, stats.contextWindowTokens, activity]) : '',
    nextAt: now + (stats && !usage.includes('费用待估') ? 60_000 : 15_000) };
}

/** 复用当前即时卡的增量读数，不为静默检查重复扫描历史。 */
export function sessionCardToolActivity(dir: string, id: string, locale: string, card: string, state: State, now: number) {
  const snapshot = snapshots.get(keyFor(dir, id, locale, card));
  return snapshot && snapshot.thread === threadKey(state) && snapshot.nextAt >= now ? snapshot.activity : undefined;
}

/** 守护进程只复核有当前执行快照的线程，避免每个周期重新读完所有历史会话文件。 */
export function hasSessionToolActivity(dir: string, id: string, locale: string, card: string) {
  return !!snapshots.get(keyFor(dir, id, locale, card))?.activity;
}

/** 同一卡在窗口内复用统计，保留三行布局；空统计不会永久冻结。 */
export function sessionCardStatistics(dir: string, id: string, state: State, locale?: string, card?: string, now = Date.now()): string[] {
  const key = card ? keyFor(dir, id, locale, card) : undefined;
  const previous = key ? snapshots.get(key) : undefined;
  if (previous && previous.thread === threadKey(state) && now < previous.nextAt) return previous.lines;
  const current = measure(dir, id, state, locale, now);
  if (key) {
    if (snapshots.size >= 512) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(key, current);
  }
  return current.lines;
}

/** 只在真实测量变化时补卡；静止会话不会仅因创建时长变化而反复请求飞书。 */
export function sessionCardStatisticsNeedsRefresh(dir: string, id: string, locale: string | undefined, card: string, now = Date.now()): boolean {
  if (!readSessionCardCustomization(dir, getSession(id)?.larkAppId).modelInCard) return false;
  const previous = snapshots.get(keyFor(dir, id, locale, card));
  if (!previous) return true;
  const state = sessionModelStatus(dir, id);
  if (threadKey(state) !== previous.thread) return true;
  if (now < previous.nextAt) return false;
  const next = measure(dir, id, state, locale, now);
  if (next.signature !== previous.signature) return true;
  previous.nextAt = next.nextAt;
  return false;
}
