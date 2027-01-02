/** 方舟套餐只标注最终回复；其余已有回复的标注预算保留。 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { isAgentTeamMachineOutput } from './agent-team-output-filter.js';
import { agentPlanRoot, isAgentPlanExecutor } from './agent-plan-provider.js';
import { withSessionModelDisplay, type SessionModelDisplay } from './session-model-display.js';
import { getSession } from './session-store.js';
import { cardModelCatalog, codexMenuSession } from './codex-card-models.js';
import { arkName } from './ark-codex-menu.js';
import { compactAccountModel, dualCardEnv, nativeModels } from './company-traex.js';
import { readSessionModelRuntime } from './session-model-store.js';
import type { AvailableSessionModel } from './session-model-selection.js';

interface Budget { epoch: string; count: number }
const header = /^> \*\*(?:模型：)?((TraeX|方舟|网关|Codex(?:（方舟套餐）)?|DeepSeek Harness) · ([^\r\n]+))\*\*(?:\r?\n){2}/u;
const planAliases: Record<string, string> = {
  'gpt-6.2-sol': 'Sol', 'gpt-6.2-astra': 'Astra', 'gpt-6.2-astra-ap': 'Astra', 'deepseek-v4.1-flash-1214': 'Flash',
  'doubao-seed-code-ultrafast': 'SeedUltraFast',
  'kimi-k3.1-pro-ap': 'Kimi-K3.1-Pro', 'kimi-k3.1-pro': 'Kimi-K3.1-Pro',
  'glm-5.4-ap': 'GLM-5.4', 'glm-5.4': 'GLM-5.4',
};

function planReplyTag(label: string, model?: string | null, effort?: string | null): string {
  const safe = (value?: string | null) => value && /^[\w.-]{1,120}$/.test(value) ? value : undefined;
  const modelId = safe(model);
  const driver = label === 'DeepSeek Harness' ? 'DS' : label === 'TraeX' ? 'TraeX' : 'Ark';
  const alias = modelId && (Object.hasOwn(planAliases, modelId.toLowerCase()) ? planAliases[modelId.toLowerCase()] : modelId);
  const head = alias ? (label === 'TraeX' ? `${driver}-${alias}` : driver + alias)
    : label === 'DeepSeek Harness' ? driver : label === 'TraeX' ? driver : 'ArkCodex';
  return [head, safe(effort)].filter(Boolean).join('-');
}

/** 套餐机器人里的 TraeX 复用同一套餐回复格式；普通 TraeX 仍按原预算展示。 */
function planReplyDriver(label: string | undefined, display: SessionModelDisplay | null): string | undefined {
  if (label === 'Codex（方舟套餐）' || label === 'DeepSeek Harness') return label;
  if (label !== undefined && label !== 'TraeX' && !isAgentPlanExecutor(display?.executor)) return undefined;
  if (label === 'TraeX' || display?.executor === 'traex') {
    try { return agentPlanRoot() ? 'TraeX' : undefined; } catch { return undefined; }
  }
  return display?.executor === 'deepseek-harness' ? 'DeepSeek Harness' : 'Codex（方舟套餐）';
}

export function isTraexModelReply(content: string): boolean { return header.test(content); }

/** 仅在投递时缩短原始标记，进度保留排队提示，最终卡只保留执行型号。 */
function compactTxLabel(stamp: string, footer: boolean, models?: AvailableSessionModel[]) {
  const [model, effort, ...status] = stamp.split(' · ');
  if (!/^[\w.-]{1,120}$/.test(model) || !/^[a-z]+$/.test(effort ?? '')) return;
  const label = compactAccountModel({ executor: 'traex', model, effort }, footer, models);
  return footer ? label : [label, ...status].join(' · ');
}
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
/** 最终回复正文与页脚模型短码分离；页脚由卡片构造器放在「发送给」之前。 */
export interface CodexMenuFooter { sessionId: string; label?: string; compact?: true }
export interface SessionModelReplyParts<Footer = string> {
  text: string;
  footerModel?: Footer;
}
/** 守护进程的最终卡片可以携带结构化会话标识，命令行显式传入展示值时只返回文字。 */
export function formatSessionModelReplyParts(dir: string, id: string, content: string,
  final: true): SessionModelReplyParts<string | CodexMenuFooter>;
export function formatSessionModelReplyParts(dir: string, id: string, content: string,
  final?: boolean, display?: SessionModelDisplay | null): SessionModelReplyParts;
/** 调用点须在重复/内部/终态抑制之后；final 永远显示，发送重试复用已建卡片。 */
export function formatSessionModelReplyParts(dir: string, id: string, content: string,
  final = false, display?: SessionModelDisplay | null): SessionModelReplyParts<string | CodexMenuFooter> {
  if (!content.trim() || isAgentTeamMachineOutput(content)) return { text: content };
  const match = header.exec(content);
  const body = match ? content.slice(match[0].length) : content;
  if (final && display === undefined) {
    let menu: ReturnType<typeof cardModelCatalog>;
    try {
      const session = getSession(id);
      if (codexMenuSession(session)) menu = cardModelCatalog(session!.larkAppId);
    } catch { /* 会话登记不可用时保留原回复。 */ }
    if (menu?.mode === 'mixed' || (menu?.dual && match?.[2] === 'TraeX')) {
      if (match?.[2] !== 'TraeX') return { text: content, footerModel: { sessionId: id } };
      if (!body.trim()) return { text: body };
      const [stampedModel, stampedEffort] = match[3]?.split(' · ', 2) ?? [];
      const tag = menu.dual
        ? compactTxLabel(match[3], true, menu.models)
        : stampedModel ? planReplyTag('TraeX', stampedModel, stampedEffort) : undefined;
      return { text: body.trimEnd(), footerModel: { sessionId: id, ...(tag ? { label: tag } : {}), ...(menu.dual ? { compact: true as const } : {}) } };
    }
    if (menu?.dual) {
      // 同名 Sol 必须区分来源，不能把点击后尚未执行的选择盖到原回复上。
      try {
        const runtime = readSessionModelRuntime(dir, id), actual = runtime?.selection;
        if (runtime?.turnId && ['running', 'completed'].includes(runtime.phase)
          && (actual?.executor === 'codex-app' && nativeModels.includes(actual.model)
            || actual?.executor === 'agent-plan-codex' && arkName(actual.model)) && /^[a-z]+$/.test(actual.effort)) {
          return { text: content, footerModel: { sessionId: id, label: compactAccountModel(actual, true, menu.models), compact: true } };
        }
      } catch { /* 缺回执时保留原回复。 */ }
      return { text: content, footerModel: { sessionId: id, compact: true } };
    }
    if (menu?.mode === 'codex') return { text: content, footerModel: { sessionId: id } };
  }
  if (!display && !match) return { text: content };
  const planDriver = planReplyDriver(match?.[2], display ?? null);
  if (planDriver) {
    if (!final || !body.trim()) return { text: body };
    const stamped = match?.[2] === 'Codex（方舟套餐）' || match?.[2] === 'DeepSeek Harness' || match?.[2] === 'TraeX';
    const [stampedModel, stampedEffort] = stamped ? match?.[3]?.split(' · ', 2) ?? [] : [];
    const tag = planReplyTag(planDriver, stamped ? stampedModel : display?.model, stamped ? stampedEffort : display?.effort);
    return { text: body.trimEnd(), footerModel: tag };
  }
  let label = match?.[1];
  if (!final && !display && match?.[2] === 'TraeX') {
    try {
      if (dualCardEnv(getSession(id)?.larkAppId)) label = compactTxLabel(match[3], false) ?? label;
    } catch { /* 无会话记录时保留原始进度。 */ }
  }
  const labeled = display ? withSessionModelDisplay(body, display) : `> **${label}**\n\n${body}`;
  const path = budgetPath(dir, id);
  return withFileLockSync(path, () => {
    const budget = read(path);
    const show = final || budget.count < 2;
    budget.count = Math.min(budget.count + 1, 3);
    atomicWriteFileSync(path, JSON.stringify(budget), { mode: 0o600 });
    return { text: show ? labeled : body };
  });
}
export function formatSessionModelReply(dir: string, id: string, content: string,
  final = false, display: SessionModelDisplay | null = null): string {
  return formatSessionModelReplyParts(dir, id, content, final, display).text;
}
