/** 读取专属采集器的官方预算快照，按账期与窗口去重通知和干预。 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface PlanBudgetWindow {
  start: number;
  end: number;
  used: number | null;
  budget: number | null;
}

interface WorkdayBudget {
  schema: 1;
  appId: string;
  observedAt: number;
  reset: number;
  concurrent: number;
  day: PlanBudgetWindow;
  hour: PlanBudgetWindow;
  recipient?: string;
}

export interface PlanBudgetHit {
  id: string;
  kind: 'day' | 'hour';
  used: number;
  limit: number;
}

const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const validWindow = (w?: PlanBudgetWindow) => w && Number.isSafeInteger(w.start) && Number.isSafeInteger(w.end) && w.start < w.end
  && (w.used === null || number(w.used)) && (w.budget === null || number(w.budget));

/** 快照过期、跨席位或数据不完整时保持未知，不能当作零用量。 */
export function readWorkdayBudget(root: string, appId: string, now = Date.now()): WorkdayBudget | undefined {
  if (!/^cli_[a-z0-9]+$/.test(appId)) return;
  try {
    const path = join(root, 'workday-budget.json');
    if (statSync(path).size > 65_536) return;
    const value = JSON.parse(readFileSync(path, 'utf8')) as WorkdayBudget;
    if (value.schema === 1 && value.appId === appId && number(value.observedAt) && value.observedAt <= now + 1000
      && now - value.observedAt <= 180_000 && Number.isSafeInteger(value.reset) && value.reset > now
      && validWindow(value.day) && validWindow(value.hour) && number(value.concurrent)) return value;
  } catch { /* 异常数据不干扰普通回合。 */ }
}

export function workdayBudgetHits(value: WorkdayBudget, now: number): PlanBudgetHit[] {
  return (['day', 'hour'] as const).flatMap(kind => {
    const w = value[kind];
    return now >= w.start && now < w.end && w.used !== null && w.budget !== null && w.used > w.budget + 0.005
      ? [{ id: `${value.reset}-${kind}-${w.start}`, kind, used: w.used, limit: w.budget }] : [];
  });
}

/** 同一额度窗口在所有相关运行器之间最多领取一次。 */
export function claimWorkdayBudget(root: string, hit: PlanBudgetHit, channel: 'notice' | 'steer', now = Date.now()): boolean {
  if (!/^\d{13}-(?:day|hour)-\d{13}$/.test(hit.id)) return false;
  const dir = join(root, 'workday-budget-events');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${channel}-${hit.id}.json`), JSON.stringify({ ...hit, at: now }), { flag: 'wx', mode: 0o600 });
    return true;
  } catch { return false; }
}

/** 留存飞书接受或失败回执，区别于仅领取通知窗口。 */
export function recordWorkdayBudgetNotice(root: string, hit: PlanBudgetHit, messageId?: string): void {
  if (!/^\d{13}-(?:day|hour)-\d{13}$/.test(hit.id)) return;
  try {
    const result = messageId && /^om_[a-z0-9]+$/i.test(messageId) ? { status: 'sent', messageId } : { status: 'failed' };
    atomicWriteFileSync(join(root, 'workday-budget-events', `notice-${hit.id}.result.json`),
      JSON.stringify({ ...result, at: Date.now() }), { mode: 0o600 });
  } catch { /* 通知已经尝试，不在结果不明时重复发送。 */ }
}

export const budgetMoney = (used: number, limit: number) => `$${used.toFixed(2)} / $${limit.toFixed(2)}`;

/** 额度未知时不显示假数字，持续复用原卡补刷。 */
export function workdayBudgetSummary(value: WorkdayBudget, now = Date.now()): string | undefined {
  const lines = (['day', 'hour'] as const).flatMap(kind => {
    const w = value[kind];
    return now >= w.start && now < w.end && w.budget !== null && w.used !== null
      ? [`${kind === 'day' ? '日' : '小时'} ${budgetMoney(w.used, w.budget)}`] : [];
  });
  if (lines.length) return [...lines, `并行 ${value.concurrent}`].join(' · ');
}
