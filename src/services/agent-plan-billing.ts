/** Agent Plan 账单接入契约；只展示明确账期内的金额，不用 Token 或负载推算实扣。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSessionCardCustomization } from './session-card-customization.js';

export interface AgentPlanSettings {
  monthlyUsd: number;
  billingMode?: 'pending' | 'allowance' | 'subscription';
}
export interface AgentPlanBill {
  spentUsd: number;
  remainingUsd?: number;
  limitUsd?: number;
  observedAt: string;
  periodStart: string;
  periodEnd: string;
  stale: boolean;
}
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** 必须在准确机器人上显式开启；坏配置不影响其它卡片。 */
export function readAgentPlanSettings(dir: string, appId?: string): AgentPlanSettings | undefined {
  const value = readSessionCardCustomization(dir, appId).agentPlan;
  return value && amount(value.monthlyUsd) && value.monthlyUsd > 0
    && [undefined, 'pending', 'allowance', 'subscription'].includes(value.billingMode) ? value : undefined;
}

/** 快照必须绑定机器人、USD 和当前账期；旧账期、未来或缺失实扣数据一律不当作当前余额。 */
export function parseAgentPlanBill(value: any, appId: string, now = Date.now()): AgentPlanBill | undefined {
  if (!value || value.version !== 1 || value.appId !== appId || value.currency !== 'USD'
    || !amount(value.spentUsd) || (value.remainingUsd !== undefined && !amount(value.remainingUsd))
    || (value.limitUsd !== undefined && !amount(value.limitUsd))) return;
  const start = Date.parse(value.periodStart), end = Date.parse(value.periodEnd), observed = Date.parse(value.observedAt);
  if (![start, end, observed].every(Number.isFinite) || start > now || end <= now
    || observed < start || observed >= end || observed > now + 60_000) return;
  return { spentUsd: value.spentUsd, remainingUsd: value.remainingUsd, limitUsd: value.limitUsd,
    observedAt: new Date(observed).toISOString(), periodStart: new Date(start).toISOString(),
    periodEnd: new Date(end).toISOString(), stale: now - observed > 15 * 60_000 };
}

/** 官方账单适配器可原子更新此文件；缺少接口时保持未接入，不写虚拟消费。 */
export function readAgentPlanBill(dir: string, appId: string, now = Date.now()): AgentPlanBill | undefined {
  if (!/^[\w-]+$/.test(appId)) return;
  try { return parseAgentPlanBill(JSON.parse(readFileSync(join(dir, `agent-plan-billing-${appId}.json`), 'utf8')), appId, now); }
  catch { return; }
}

/** 月方案价格与官方余额分开，固定订阅不能相减为可用额度。 */
export function agentPlanBillingLines(settings: AgentPlanSettings, bill?: AgentPlanBill): string[] {
  const money = (n: number) => '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: n % 1 ? 2 : 0 });
  const mode = settings.billingMode === 'allowance' ? '月度额度' : settings.billingMode === 'subscription' ? '订阅费，另按量计费' : '计费口径待确认';
  const title = `Agent Plan ${money(settings.monthlyUsd)}/月 · ${mode}`;
  if (!bill) return [title, '已用 — · 剩余 — · 账单未接入或非当前账期'];
  const remaining = bill.remainingUsd ?? (settings.billingMode === 'allowance' && bill.limitUsd !== undefined
    ? Math.max(0, bill.limitUsd - bill.spentUsd) : undefined);
  return [title, `账单已用 ${money(bill.spentUsd)} · 剩余 ${remaining === undefined ? '—' : money(remaining)}${bill.stale ? ' · 快照已过期' : ''}`,
    `账期 ${bill.periodStart.slice(0, 10)} 至 ${bill.periodEnd.slice(0, 10)} · 更新 ${bill.observedAt.slice(0, 16).replace('T', ' ')} UTC`];
}
