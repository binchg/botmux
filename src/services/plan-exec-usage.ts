/** Sol 临时线程没有持久日志。只接收已核对线程和轮次的原生累计回执。 */
import type { PricedTokens } from './agent-plan-prices.js';
import { planner } from './plan-exec-mode.js';
import { readPlanThreadPair, readPlanUsage, writePlanUsage } from './session-model-store.js';

const fields = ['input', 'output', 'cached', 'created'] as const;
const zero = (): PricedTokens => ({ input: 0, output: 0, cached: 0, created: 0 });
const valid = (u?: PricedTokens): u is PricedTokens => !!u && fields.every(k => Number.isSafeInteger(u[k]) && u[k] >= 0)
  && u.cached + u.created <= u.input;

export class PlanMeter {
  current?: PricedTokens;
  pending = true;

  observe(receipt: any) {
    const next = { input: receipt?.inputTokens, output: receipt?.outputTokens, cached: receipt?.cachedInputTokens,
      created: receipt?.cacheWriteInputTokens ?? receipt?.cacheCreationInputTokens ?? 0 };
    const prior = this.current ?? zero();
    if (!valid(next) || fields.some(k => next[k] < prior[k]) || next.input + next.output <= prior.input + prior.output) return;
    this.current = next;
    this.pending = false;
  }
}

/** 同一 Sol 只记增量，换 Sol 保留上次总数。历史缺口不能用新线程的第一次计数填补。 */
export function recordPlanUsage(dir: string, sessionId: string, execThreadId: string, planThreadId: string, meter: PlanMeter) {
  try {
    const app = process.env.BOTMUX_LARK_APP_ID ?? '';
    const old = readPlanUsage(dir, sessionId, app, execThreadId);
    if (old && (old.model !== planner.model || !valid(old.total) || (old.current && !valid(old.current)))) return;
    const same = old?.planThreadId === planThreadId;
    const prior = same && old.current ? old.current : zero();
    const total = { ...(old?.total ?? zero()) };
    const current = meter.current;
    if (current) {
      if (fields.some(k => current[k] < prior[k])) return;
      for (const k of fields) total[k] += current[k] - prior[k];
    }
    const incomplete = old ? old.incomplete || (!same && old.pending)
      : readPlanThreadPair(dir, sessionId)?.execThreadId === execThreadId;
    writePlanUsage(dir, app, { sessionId, execThreadId, planThreadId, model: planner.model,
      total, current, incomplete, pending: meter.pending });
  } catch {
    // 计量故障不能中断执行或触发模型重跑。
    console.warn('[plan-exec] 无法记录规划用量');
  }
}
