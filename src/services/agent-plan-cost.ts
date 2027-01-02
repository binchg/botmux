/** 按原生回执中的模型和累计 Token 增量计价；只读当前线程，不把现价套到所有历史模型。 */
import { statSync } from 'node:fs';
import { scanJsonlFromOffset, jsonlFrontierAnchor } from './jsonl-cursor.js';
import { matchReferencePrice, referenceCost, type PricedTokens, type PriceSnapshot } from './agent-plan-prices.js';

interface CostCursor {
  offset: number; size: number; mtime: number; inode: number; anchor?: string;
  model: string; last?: PricedTokens; buckets: Map<string, PricedTokens>; hours: Map<string, PricedTokens>;
  incomplete: boolean;
}
export interface ThreadCost { totalUsd: number; monthUsd: number; tokens: number; usage: PricedTokens; pricedTokens: number; approximate: string[]; incomplete: boolean;
  /** 北京时间小时桶，键为 `<hourIndex>|<model>`；用于实时、小时、天和区间汇总。 */
  hourly: ReadonlyMap<string, PricedTokens> }
const files = new Map<string, CostCursor>();
const keys = ['input', 'output', 'cached', 'created'] as const;
const zero = (): PricedTokens => ({ input: 0, output: 0, cached: 0, created: 0 });

/** 累计回执重复不收费；重新开始计数时使用服务端本次增量，不叠加重放的累计量。 */
function fold(cursor: CostCursor, row: any): void {
  const p = row.payload ?? {};
  if (row.type === 'turn_context') cursor.model = typeof p.model === 'string' ? p.model : '';
  if (row.type !== 'event_msg' || p.type !== 'token_count' || !p.info?.total_token_usage) return;
  const read = (u: any): PricedTokens | undefined => {
    if (!u || ![u.input_tokens, u.output_tokens].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return;
    const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    return { input: u.input_tokens, output: u.output_tokens, cached: n(u.cached_input_tokens),
      created: n(u.cache_write_input_tokens ?? u.cache_creation_input_tokens) };
  };
  const current = read(p.info.total_token_usage);
  if (!current) { cursor.incomplete = true; return; }
  const reset = cursor.last && (current.input < cursor.last.input || current.output < cursor.last.output);
  const delta = reset ? read(p.info.last_token_usage) : zero();
  if (!delta) { cursor.last = current; cursor.incomplete = true; return; }
  if (!reset) for (const key of keys) delta[key] = Math.max(0, current[key] - (cursor.last?.[key] ?? 0));
  cursor.last = current;
  if (!delta.input && !delta.output) return;
  const at = Date.parse(row.timestamp);
  // 本月统一采用北京时间自然月，保留无时间回执的累计量并标注统计不完整。
  const month = Number.isFinite(at) ? new Date(at + 8 * 3600000).toISOString().slice(0, 7) : 'unknown';
  if (month === 'unknown') cursor.incomplete = true;
  const key = JSON.stringify([month, cursor.model || 'unknown']);
  const value = cursor.buckets.get(key) ?? zero();
  for (const name of keys) value[name] += delta[name];
  cursor.buckets.set(key, value);
  const hour = Number.isFinite(at) ? Math.floor((at + 8 * 3600000) / 3600000) : -1;
  const hourKey = `${hour}|${cursor.model || 'unknown'}`;
  const hourly = cursor.hours.get(hourKey) ?? zero();
  for (const name of keys) hourly[name] += delta[name];
  cursor.hours.set(hourKey, hourly);
}

/** 首次有界内存扫描，之后仅解析追加完整行；截断或原地改写重建本线程快照。 */
export function readThreadReferenceCost(path: string, snapshot?: PriceSnapshot, now = Date.now()): ThreadCost | undefined {
  try {
    const stat = statSync(path);
    let cursor = files.get(path);
    const changed = cursor && (cursor.size !== stat.size || cursor.mtime !== stat.mtimeMs);
    if (!cursor || cursor.inode !== stat.ino || stat.size < cursor.size
      || (changed && cursor.anchor !== jsonlFrontierAnchor(path, cursor.offset))) {
      cursor = { offset: 0, size: -1, mtime: -1, inode: stat.ino, model: '', buckets: new Map(), hours: new Map(), incomplete: false };
      if (files.size >= 128) files.delete(files.keys().next().value!);
      files.set(path, cursor);
    }
    if (cursor.size !== stat.size || cursor.mtime !== stat.mtimeMs) {
      const target = cursor;
      const scan = scanJsonlFromOffset(path, cursor.offset, { endOffset: stat.size, onLine: line => {
        try { fold(target, JSON.parse(line)); } catch { target.incomplete = true; }
      } });
      if (!scan) return;
      cursor.offset = scan.newOffset; cursor.size = stat.size; cursor.mtime = stat.mtimeMs;
      cursor.anchor = jsonlFrontierAnchor(path, cursor.offset);
    }
    const month = new Date(now + 8 * 3600000).toISOString().slice(0, 7);
    const total: ThreadCost = { totalUsd: 0, monthUsd: 0, tokens: 0, usage: zero(), pricedTokens: 0, approximate: [], incomplete: cursor.incomplete, hourly: cursor.hours };
    for (const [key, usage] of cursor.buckets) {
      const [period, model] = JSON.parse(key);
      total.tokens += usage.input + usage.output;
      for (const name of keys) total.usage[name] += usage[name];
      const match = snapshot && matchReferencePrice(model, snapshot.prices);
      if (!match) continue;
      total.pricedTokens += usage.input + usage.output;
      const dollars = referenceCost(usage, match.price);
      total.totalUsd += dollars;
      if (period === month) total.monthUsd += dollars;
      if (match.approximate) total.approximate.push(`${model} → ${match.price.model}`);
    }
    total.approximate = [...new Set(total.approximate)];
    return total;
  } catch { return; }
}

/** 费用仅代表当前可读线程，未定价部分显式标明，不能用于扣减全账号月余额。 */
export function threadCostLines(cost: ThreadCost | undefined, snapshot: PriceSnapshot): string[] {
  const source = `Kaboo/${snapshot.source} · 价表 ${snapshot.updatedAt?.slice(0, 10) ?? '日期未提供'}`;
  if (!cost?.tokens || !cost.pricedTokens) return [`参考费用暂不可计算 · ${source}`];
  const percent = (cost.pricedTokens / cost.tokens * 100).toFixed(1);
  const partial = cost.pricedTokens < cost.tokens || cost.incomplete;
  return [`本线程参考 $${cost.totalUsd.toFixed(2)} · 本月（本线程）$${cost.monthUsd.toFixed(2)}${partial ? ` · 部分，定价覆盖 ${percent}%` : ''}`,
    `${source} · 非官方实扣${cost.approximate.length ? ' · 含同系列参考价' : ''}`];
}
