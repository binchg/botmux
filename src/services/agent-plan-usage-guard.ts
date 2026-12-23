/** 由原生用量判断同一回合的连续异常。费用按已有参考价计算。 */
import { referenceCost, type PricedTokens, type ReferencePrice } from './agent-plan-prices.js';

const minuteMs = 60_000;
const cooldownMs = 10 * minuteMs;
const maxHints = 2;
const tokenLimit = 20_000_000;
const costLimit = 2;

interface MinuteUsage { minute: number; tokens: number; cost?: number; receipts: number }
export interface PlanUsageAlert { reason: 'surge' | 'cumulative' | 'workday-budget'; minutes: number; tokens: number; estimatedUsd?: number }

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;

/** 固定分钟窗口，暂停后间隔不拼成连续异常；零用量和重复回执由调用方过滤。 */
export class AgentPlanUsageGuard {
  private readonly windows = new Map<number, MinuteUsage>();
  private total = 0;
  private pricedTotal = 0;
  private totalCost = 0;
  private hintCount = 0;
  private lastAt = Number.NEGATIVE_INFINITY;
  private hintedTokens = 0;
  private hintedCost = 0;
  private latestMinute = -1;
  private firstMinute?: number;

  record(at: number, usage: PricedTokens, price?: ReferencePrice): void {
    const tokens = usage.input + usage.output;
    const minute = Math.floor(at / minuteMs);
    if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(minute) || minute < this.latestMinute - 8) return;
    this.latestMinute = Math.max(this.latestMinute, minute);
    this.firstMinute ??= minute;
    this.total += tokens;
    const row = this.windows.get(minute) ?? { minute, tokens: 0, receipts: 0, cost: 0 };
    row.tokens += tokens;
    row.receipts++;
    if (price) {
      const cost = referenceCost(usage, price);
      this.pricedTotal += tokens;
      this.totalCost += cost;
      if (row.cost !== undefined) row.cost += cost;
    } else row.cost = undefined;
    this.windows.set(minute, row);
    for (const key of this.windows.keys()) if (key < this.latestMinute - 8) this.windows.delete(key);
  }

  /** 两个已结束分钟都偏高，或长轮跨过新增量预算。单次峰值与闲置不会触发。 */
  check(now: number): PlanUsageAlert | undefined {
    const minute = Math.floor(now / minuteMs);
    if (this.firstMinute === undefined || this.hintCount >= maxHints || now - this.lastAt < cooldownMs) return;
    const previous = this.windows.get(minute - 2), latest = this.windows.get(minute - 1);
    if (!previous || !latest) return;
    const history = [...this.windows.values()].filter(row => row.minute >= minute - 8 && row.minute < minute - 2);
    const tokenBaseline = median(history.map(row => row.tokens));
    const costBaseline = median(history.flatMap(row => row.cost === undefined ? [] : [row.cost]));
    const high = (row: MinuteUsage) => row.tokens >= Math.max(2_000_000, tokenBaseline * 2)
      || (row.cost ?? 0) >= Math.max(0.30, costBaseline * 2);
    if (previous.receipts >= 3 && latest.receipts >= 3 && high(previous) && high(latest)) {
      return { reason: 'surge', minutes: 2, tokens: previous.tokens + latest.tokens,
        estimatedUsd: previous.cost !== undefined && latest.cost !== undefined ? previous.cost + latest.cost : undefined };
    }
    if (minute - this.firstMinute >= 3 && (this.total - this.hintedTokens >= tokenLimit || this.totalCost - this.hintedCost >= costLimit)) {
      return { reason: 'cumulative', minutes: minute - this.firstMinute, tokens: this.total,
        estimatedUsd: this.pricedTotal === this.total ? this.totalCost : undefined };
    }
  }

  /** 每次触发登记一次，送达失败也在同一冷却窗口合并。 */
  markHint(now: number): void {
    this.hintCount++;
    this.lastAt = now;
    this.hintedTokens = this.total;
    this.hintedCost = this.totalCost;
  }
}
