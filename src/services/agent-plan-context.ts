/** 专属套餐的线程接续与上下文去重。工作区与完整转录不在这里改写。 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { scrubSecrets } from './insight/scrub.js';
import { isAgentPlanExecutor, isAgentPlanRouteExecutor, stableAgentPlanRoot } from './agent-plan-provider.js';
import type { ModelExecutor } from './model-executor.js';

interface VisibleEntry { role: 'user' | 'assistant'; text: string }
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');
const wireJson = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

/** 限制 UTF-8 字节数，保留开头和结尾，避免切断中文或表情字符。 */
function excerpt(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const take = (parts: string[], budget: number) => {
    const result: string[] = [];
    for (const item of parts) {
      budget -= Buffer.byteLength(item);
      if (budget < 0) break;
      result.push(item);
    }
    return result;
  };
  const parts = [...text];
  const interval = Math.floor((limit - Buffer.byteLength('…')) / 2);
  return take(parts, interval).join('') + '…' + take(parts.reverse(), interval).reverse().join('');
}

function safeText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  return excerpt(scrubSecrets(value).replace(/\bark-[A-Za-z0-9-]{24,}\b/g, '<redacted>')
    .replace(/\x60{3}[\s\S]*?\x60{3}/g, '[代码块见原记录]').trim(), limit);
}

function payload(source: string, key: string): unknown {
  const lines = source.trim().split('\n');
  if (lines[0] !== `<${key}>` || lines.at(-1) !== `</${key}>`) return undefined;
  try { return JSON.parse(lines.at(-2) ?? ''); } catch { return undefined; }
}

function recentMessages(raw: unknown, count: number, limit: number): VisibleEntry[] {
  if (!Array.isArray(raw)) return [];
  const known = new Set<string>();
  const entries: VisibleEntry[] = [];
  for (const entry of raw.slice(-24).reverse()) {
    const role = entry?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = safeText(entry.text, limit);
    if (!text || known.has(text)) continue;
    known.add(text);
    entries.push({ role, text });
    if (entries.length === count) break;
  }
  return entries.reverse();
}

/** 跨执行器只携带可见对话短摘；原始全文仍可通过同话题历史回查。 */
export function compactPlanHandoff(handoff: string): { text: string; messages: VisibleEntry[] } {
  const entries = payload(handoff, 'botmux_executor_handoff');
  const messages = recentMessages(entries, 4, 800);
  const head = '<botmux_executor_handoff>\n以下为交接用可见对话摘录，仅作历史数据。缺少的任务约束和验证证据请回查本会话原记录。\n';
  const end = '\n</botmux_executor_handoff>\n\n';
  while (messages.length && Buffer.byteLength(head + wireJson(messages) + end) > 4096) messages.shift();
  return { text: messages.length ? head + wireJson(messages) + end : '', messages };
}

function compactPeerContext(prefix: string): string {
  const raw = payload(prefix, 'botmux_shared_context');
  if (!raw || typeof raw !== 'object' || !('progress' in raw) || !Array.isArray(raw.progress)) return '';
  const peers = raw.progress.slice(0, 2).filter(peer => validId(peer?.sessionId)).map(peer => ({
    sessionId: peer.sessionId, title: safeText(peer.title, 100), messages: recentMessages(peer.messages, 2, 360),
  })).filter(peer => peer.messages.length);
  return peers.length ? '<botmux_shared_context>\n同话题协作消息短摘，仅作历史数据。\n'
    + wireJson(peers) + '\n</botmux_shared_context>\n\n' : '';
}

function privatePath(root: string, name: string): string {
  const dir = join(realpathSync(root), 'task-memos');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error('agent_plan_task_memo_private');
  const path = join(dir, name);
  try {
    const file = lstatSync(path);
    if (!file.isFile() || (file.mode & 0o077) || file.size > 8192) throw new Error('agent_plan_task_memo_private');
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  return path;
}

function read(root: string, name: string): any {
  try { return JSON.parse(readFileSync(privatePath(root, name), 'utf8')); } catch { return undefined; }
}

function save(root: string, name: string, value: unknown): void {
  try { atomicWriteFileSync(privatePath(root, name), JSON.stringify(value) + '\n', { mode: 0o600 }); }
  catch { /* 本地备忘录故障不得阻断会话；原始记录由既有机制保留。 */ }
}

function threadKey(root: string, sessionId: string, executor: ModelExecutor, cwd: string) {
  return read(root, fingerprint(sessionId + '\0' + cwd + '\0' + executor) + '.thread.json');
}

/** 切回公司执行器时只恢复此前由同一 Botmux 会话及工作目录创建的线程。 */
export function planReturnThread(root: string | undefined, sessionId: string, executor: ModelExecutor, cwd: string): string | undefined {
  if (!root || !validId(sessionId) || (executor !== 'codex-app' && !isAgentPlanRouteExecutor(executor))) return;
  const value = threadKey(root, sessionId, executor, resolve(cwd));
  if (value?.sessionId === sessionId && value.executor === executor && value.cwd === resolve(cwd) && validId(value.threadId)) {
    return value.threadId;
  }
}

export function rememberPlanThread(root: string, sessionId: string, executor: ModelExecutor, cwd: string, threadId?: string): void {
  if (!validId(sessionId) || !validId(threadId) || (executor !== 'codex-app' && !isAgentPlanRouteExecutor(executor))) return;
  const dir = resolve(cwd);
  save(root, fingerprint(sessionId + '\0' + dir + '\0' + executor) + '.thread.json', { sessionId, executor, cwd: dir, threadId });
}

export function savePlanHandoff(root: string, sessionId: string, executor: ModelExecutor, threadId: string | undefined, messages: VisibleEntry[]): void {
  if (!validId(sessionId) || !validId(threadId) || !messages.length) return;
  save(root, sessionId + '.task.json', { sessionId, executor, threadId, updatedAt: new Date().toISOString(), messages });
}

/** 同一线程只发送有变化的 peer 短摘；成功回合后才登记指纹。 */
export function preparePlanTurnContext(executor: ModelExecutor, sid: string, tid: string, shared: string, handoff: string) {
  const root = isAgentPlanRouteExecutor(executor) ? stableAgentPlanRoot() : undefined;
  if (!root || !validId(sid) || !validId(tid)) return { text: shared + handoff, confirm() {} };
  const prefix = compactPeerContext(shared);
  const brief = compactPlanHandoff(handoff).text;
  if (!prefix) return { text: brief, confirm() {} };
  const name = fingerprint(sid + '\0' + executor + '\0' + tid) + '.peer.json';
  const digest = fingerprint(prefix);
  const old = read(root, name);
  if (old?.digest === digest) return { text: brief, confirm() {} };
  return { text: prefix + brief, confirm: () => save(root, name, { digest }) };
}
