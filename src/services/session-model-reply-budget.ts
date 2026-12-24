/** 方舟套餐只标注最终回复；其余已有回复的标注预算保留。 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { isAgentTeamMachineOutput } from './agent-team-output-filter.js';
import { isAgentPlanExecutor } from './agent-plan-provider.js';
import { withSessionModelDisplay, type SessionModelDisplay } from './session-model-display.js';

interface Budget { epoch: string; count: number }
const header = /^> \*\*(?:模型：)?((TraeX|方舟|网关|Codex(?:（方舟套餐）)?|DeepSeek Harness) · ([^\r\n]+))\*\*(?:\r?\n){2}/u;
const planAliases: Record<string, string> = {
  'gpt-6.2-sol': 'Sol', 'gpt-6.2-astra': 'Astra', 'gpt-6.2-astra-ap': 'Astra', 'deepseek-v4.1-flash-1214': 'Flash',
};

function planReplyTag(label: string, model?: string | null, effort?: string | null): string {
  const safe = (value?: string | null) => value && /^[\w.-]{1,120}$/.test(value) ? value : undefined;
  const modelId = safe(model);
  const driver = label === 'DeepSeek Harness' ? 'DS' : 'Ark';
  const alias = modelId && (Object.hasOwn(planAliases, modelId.toLowerCase()) ? planAliases[modelId.toLowerCase()] : modelId);
  return [alias ? driver + alias : label === 'DeepSeek Harness' ? driver : 'ArkCodex', safe(effort)].filter(Boolean).join('-');
}

export function isTraexModelReply(content: string): boolean { return header.test(content); }
function budgetPath(dir: string, id: string): string {
  if (!id || id.length > 200) throw new Error('invalid_session_id');
  const root = join(dir, 'session-models');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return join(root, createHash('sha256').update(id).digest('hex') + '.reply-budget.json');
}
function read(path: string): Budget {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof value.epoch !== 'string' || !Number.isSafeInteger(value.count) || value.count < 0) throw new Error('invalid_reply_budget');
    return value;
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    return { epoch: randomUUID(), count: 0 };
  }
}
export function beginSessionModelReplyEpoch(dir: string, id: string): void {
  const path = budgetPath(dir, id);
  withFileLockSync(path, () => atomicWriteFileSync(path,
    JSON.stringify({ epoch: randomUUID(), count: 0 }), { mode: 0o600 }));
}
/** 调用点须在重复/内部/终态抑制之后；final 永远显示，发送重试复用已建卡片。 */
export function formatSessionModelReply(dir: string, id: string, content: string,
  final = false, display: SessionModelDisplay | null = null): string {
  if (!content.trim() || isAgentTeamMachineOutput(content)) return content;
  const match = header.exec(content);
  if (!display && !match) return content;
  const body = match ? content.slice(match[0].length) : content;
  const planDriver = match?.[2] === 'Codex（方舟套餐）' || match?.[2] === 'DeepSeek Harness' ? match[2] : undefined;
  if (planDriver || isAgentPlanExecutor(display?.executor)) {
    if (!final || !body.trim()) return body;
    const [stampedModel, stampedEffort] = match?.[3]?.split(' · ', 2) ?? [];
    const driver = planDriver ?? (display?.executor === 'deepseek-harness' ? 'DeepSeek Harness' : 'Codex（方舟套餐）');
    const tag = planReplyTag(driver, planDriver ? stampedModel : display?.model, planDriver ? stampedEffort : display?.effort);
    const footer = `\n\n> **${tag}**`;
    const text = body.trimEnd();
    return text.endsWith(footer) ? text : text + footer;
  }
  const labeled = display ? withSessionModelDisplay(body, display) : `> **${match![1]}**\n\n${body}`;
  const path = budgetPath(dir, id);
  return withFileLockSync(path, () => {
    const budget = read(path);
    const show = final || budget.count < 2;
    budget.count = Math.min(budget.count + 1, 3);
    atomicWriteFileSync(path, JSON.stringify(budget), { mode: 0o600 });
    return show ? labeled : body;
  });
}
