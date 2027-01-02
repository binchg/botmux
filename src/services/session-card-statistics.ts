/** 即时卡统计快照：首次空值稍后重试，有真实数据后最多每分钟更新一次。 */
import { join } from 'node:path';
import { arkHome } from './ark-codex-menu.js';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { getSession } from './session-store.js';
import { sessionModelStatus } from './session-model-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { readCodexSessionStatistics, codexStatisticsText } from './codex-session-statistics.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { dualCardEnv } from './company-traex.js';
import { readThreadReferenceCost } from './agent-plan-cost.js';
import { pricesFor } from './session-agent-plan.js';
import { readByteCloudPlan } from './bytecloud-agent-plan.js';
import { modelUsageLines, readModelUsageOverview } from './model-usage-overview.js';

type State = ReturnType<typeof sessionModelStatus>;
interface Snapshot { lines: string[]; signature: string; nextAt: number; thread: string }
const snapshots = new Map<string, Snapshot>();
const keyFor = (dir: string, id: string, locale: string | undefined, card: string) => `${dir}:${id}:${locale ?? 'zh'}:${card}`;

const threadKey = (state: State) => [state.runtime?.selection?.executor, state.runtime?.threadId].join(':');

/** 只估算当前 Tx 线程，用量按原始回执分型号计价，不混入订阅和另一执行器的历史。 */
function estimate(prices: ReturnType<typeof pricesFor>, path: string, now: number) {
  if (!prices) return '费用待估';
  const cost = readThreadReferenceCost(path, prices, now);
  if (!cost?.pricedTokens) return '费用待估';
  const partial = cost.incomplete || cost.pricedTokens < cost.tokens;
  const digits = cost.totalUsd > 0 && cost.totalUsd < 0.01 ? 4 : 2;
  return `估 $${cost.totalUsd.toFixed(digits)}${partial ? '（部分）' : ''}`;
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
  const lines = codexStatisticsText(stats, session?.createdAt, now, locale === 'en').split('\n');
  const prices = env ? pricesFor(`${dir}:${session?.larkAppId}`, { ...process.env, ...env }, now) : undefined;
  const cost = stats && resolved && env && (ark || state.runtime?.selection?.executor === 'traex') && state.runtime?.threadId
    ? estimate(prices, resolved.path, now) : undefined;
  // 只有已回执的 Cx Ark 强弱协同会话展示双模型明细；普通单模型保持原来的简洁统计行。
  const coordinated = state.runtime?.selection?.planExec === true;
  const plan = coordinated && env && session?.larkAppId ? readByteCloudPlan(session.larkAppId, { ...process.env, ...env }, now, 'cached') : undefined;
  const overview = coordinated && env && session?.larkAppId
    ? readModelUsageOverview(dir, id, session.larkAppId, plan?.models, prices, now) : undefined;
  if (overview?.models.length) {
    lines.splice(1, lines.length - 1, ...modelUsageLines(overview));
  } else if (cost) lines[lines.length - 1] = cost + ' ' + lines[lines.length - 1];
  return { lines, thread: threadKey(state),
    signature: stats || overview ? JSON.stringify([resolved?.path, cost, stats?.runningMs, stats?.tools, stats?.inputTokens, stats?.outputTokens,
      stats?.cachedTokens, stats?.contextTokens, stats?.contextWindowTokens, overview?.models.map(row => [row.model, row.sessions, row.total, row.current, row.totalUsd, row.currentUsd, row.actual, row.tools])]) : '',
    nextAt: now + (overview || (stats && cost !== '费用待估') ? 60_000 : 15_000) };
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
