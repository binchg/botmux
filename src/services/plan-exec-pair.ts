/** 原生无工具隔离只支持临时线程。固定协同保留活连接，运行器退出后从已核验的执行轮次接续。 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { compactPlanHandoff } from './agent-plan-context.js';
import type { SingleTurnContext } from './app-runner-turn.js';
import { planner, worker } from './plan-exec-mode.js';
import { openSol } from './plan-exec-sol.js';
import { executorHandoff } from './session-executor-handoff.js';
import { readPlanThreadPair, writePlanThreadPair, type SessionModelRequest } from './session-model-store.js';

type Sol = Awaited<ReturnType<typeof openSol>>;
const idle = new WeakMap<SingleTurnContext, { sol: Sol; scope: string; contextHash: string }>();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const nativeId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);

/** 普通模式、单次命令和已失效的绑定不继续占用规划进程。 */
export function releasePlan(ctx: SingleTurnContext) {
  const cached = idle.get(ctx);
  idle.delete(ctx);
  if (cached) void cached.sol.close().catch(() => undefined);
}

/** 只读上次成功执行的用户正文和最终答复，跳过工具、进展、内部规划、修补指令和隐藏内容。 */
async function previousExchange(ctx: SingleTurnContext, threadId: string, turnId: string) {
  try {
    const page = await ctx.client.request('thread/turns/list',
      { threadId, limit: 1, itemsView: 'summary', deferImages: true }, 3000);
    const turn = page?.data?.[0];
    if (turn?.id !== turnId || turn.status !== 'completed' || !Array.isArray(turn.items)) return '';
    const items = turn.items.filter((item: any) =>
      (item.type === 'userMessage' && item.content?.some((part: any) =>
        part.type === 'text' && /<user_message>[\s\S]*?<\/user_message>/.test(part.text)))
      || (item.type === 'agentMessage' && item.phase === 'final_answer' && item.channel !== 'analysis'));
    return compactPlanHandoff(executorHandoff({ turns: [{ items }] })).text;
  } catch { return ''; }
}

export async function planPair(ctx: SingleTurnContext, dir: string, selection: SessionModelRequest, account: string,
  context: string, signal?: AbortSignal) {
  const { sessionId, revision } = selection;
  const root = realpathSync(ctx.args.cwd);
  const exec = ctx.activeExecutor === worker.executor ? ctx.threadId : undefined;
  const scope = (id: string) => digest(JSON.stringify([sessionId, revision, root, account, planner, worker, id]));
  const contextHash = digest(context);
  const cached = idle.get(ctx);
  const current = exec && cached?.sol.connected && cached.scope === scope(exec) ? cached : undefined;
  if (current) idle.delete(ctx);
  else releasePlan(ctx);

  // 只使用本话题、同一选模版本和席位的原执行线程。没有绑定时绝不猜测最近的历史。
  let previous: Promise<string> | undefined;
  if (!current && nativeId(exec)) {
    try {
      const saved = readPlanThreadPair(dir, sessionId);
      if (saved && saved.execThreadId === exec && saved.scope === scope(exec) && nativeId(saved.turnId)) {
        previous = previousExchange(ctx, exec, saved.turnId);
      }
    } catch { /* 历史不可用时由 DS 自行接续，不转交任何未经核实的旧消息。 */ }
  }
  // 冷启动时并行读取 DS 摘录和建立空白只读线程。两者就绪且调用方复核绑定后才能发出规划请求。
  const sol = current?.sol ?? await openSol(ctx.args, signal);
  const handoff = previous ? await previous : '';
  return {
    sol, handoff, unchanged: current?.contextHash === contextHash,
    boundExec: current || handoff ? exec : undefined,
    keep(sol: Sol, turnId?: string): boolean {
      const tid = ctx.threadId;
      if (ctx.activeExecutor !== worker.executor || !nativeId(tid) || !nativeId(sol.thread)
        || tid === sol.thread || !sol.connected || !turnId) return false;
      const key = scope(tid);
      idle.set(ctx, { sol, scope: key, contextHash });
      try {
        writePlanThreadPair(dir, { sessionId, execThreadId: tid, planThreadId: sol.thread, scope: key,
          turnId, continuity: current ? 'live' : handoff ? 'handoff' : 'new' });
      } catch {
        // 已交付的执行结果仍然有效，禁止为存储失败重跑任务。
        console.warn('[plan-exec] 无法保存协同线程绑定');
      }
      return true;
    },
  };
}
