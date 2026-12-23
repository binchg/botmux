/** 在方舟专属目录保存轻量提醒回执，不记录任务正文或认证。 */
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import type { PlanUsageAlert } from './agent-plan-usage-guard.js';

interface PlanGuardReceipt extends PlanUsageAlert {
  threadId: string;
  turnId: string;
  at: number;
  result: 'steered' | 'next-user-turn' | 'acknowledged' | 'unavailable';
}

const uuid = /^[a-f0-9-]{36}$/i;
const receiptPath = (root: string, id: string) => join(root, 'usage-guard', id + '.json');
export const planConvergenceInstruction = '【Botmux 用量检查】以当前用户明确目标和验收为准，复用已得到的结果。停止偏离目标的子任务、重复查读和重复重试，只做会改变交付结论的最短下一步。按需读取日志和规则，工具只回传必要摘要。保留必须的验证；若证据已经足够，交付结论；若确实阻塞，说明具体阻塞和所缺输入。';

export function readPlanGuardReceipt(root: string, id: string): PlanGuardReceipt | undefined {
  if (!uuid.test(id)) return;
  try {
    const path = receiptPath(root, id);
    if (statSync(path).size > 4096) return;
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (uuid.test(value.threadId) && typeof value.turnId === 'string' && Number.isFinite(value.at)) return value;
  } catch { /* 回执缺失不阻塞正常回合。 */ }
}

export function writePlanGuardReceipt(root: string, id: string, receipt: PlanGuardReceipt): void {
  if (!uuid.test(id) || !uuid.test(receipt.threadId)) return;
  try {
    mkdirSync(join(root, 'usage-guard'), { recursive: true, mode: 0o700 });
    const sample = JSON.stringify(receipt);
    atomicWriteFileSync(receiptPath(root, id), sample, { mode: 0o600 });
    appendFileSync(join(root, 'usage-guard', id + '.jsonl'), sample + '\n', { mode: 0o600 });
  } catch { /* 回执不可写时保留正常执行与用户来信。 */ }
}

/** ACP 没有同轮 steer 时只随下一条用户消息送达，且不能用于另一个线程。 */
export function pendingPlanGuard(root: string | undefined, id: string, threadId: string, now = Date.now()) {
  const record = root && readPlanGuardReceipt(root, id);
  if (!root || !record || record.threadId !== threadId || record.result !== 'next-user-turn' || now - record.at > 86_400_000) return;
  return { text: planConvergenceInstruction + '\n\n', confirm() {
    const latest = readPlanGuardReceipt(root, id);
    if (latest?.at === record.at && latest.result === record.result) {
      writePlanGuardReceipt(root, id, { ...record, result: 'acknowledged' });
    }
  } };
}
