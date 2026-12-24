/** 将官方 DeepSeek Harness 的 ACP 会话接入 Botmux 现有 app-server 运行器。 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AppServerClient } from './services/app-runner-client.js';
import { agentPlanProviderId } from './services/agent-plan-provider.js';
import { deepseekProgressInstruction, deepseekProgressText, deepseekProgressTool } from './services/deepseek-public-progress.js';
import type { JsonObject } from './services/app-runner-types.js';

const cwd = process.cwd();
const model = process.env.BOTMUX_DSH_DEFAULT_MODEL!;
const acp = new AppServerClient(process.execPath, cwd, process.env,
  [process.argv[2], '--profile', 'acp', '--patch', process.argv[3]], false);
const write = (message: JsonObject) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const notify = (method: string, params: JsonObject) => write({ method, params });
const sessions = new Map<string, { model: string; effort?: string; instructions?: string }>();
const progressServer = { name: 'botmux', command: process.execPath,
  args: [fileURLToPath(new URL('./deepseek-progress-mcp.js', import.meta.url))], env: [] };
let active: { threadId: string; id: string; text: string; itemId: string; messageId?: string;
  publicText: Set<string>; progressCalls: Map<string, string> } | undefined;

function completeMessage(turn: NonNullable<typeof active>, phase: string): void {
  const text = turn.text.trim();
  if (text && (phase === 'final_answer' || !turn.publicText.has(text))) {
    notify('item/completed', { threadId: turn.threadId, turnId: turn.id,
      item: { type: 'agentMessage', id: turn.itemId, text, phase } });
    turn.publicText.add(text);
  }
  turn.text = '';
  turn.itemId = randomUUID();
}

acp.onNotification(({ method, params }) => {
  const turn = active;
  if (method !== 'session/update' || !turn || params?.sessionId !== turn.threadId) return;
  const update = params.update;
  const ids = { threadId: turn.threadId, turnId: turn.id };
  if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
    if (turn.messageId && update.messageId && turn.messageId !== update.messageId) completeMessage(turn, 'commentary');
    if (typeof update.messageId === 'string') turn.messageId = update.messageId;
    if (!turn.text) notify('item/started', { ...ids, item: { type: 'agentMessage', id: turn.itemId } });
    turn.text += update.content.text;
    notify('item/agentMessage/delta', { ...ids, itemId: turn.itemId, delta: update.content.text });
  }
  if (update?.sessionUpdate === 'tool_call') {
    completeMessage(turn, 'commentary');
    const text = update.title === deepseekProgressTool ? deepseekProgressText(update.rawInput?.message) : undefined;
    if (typeof update.toolCallId === 'string' && text) turn.progressCalls.set(update.toolCallId, text);
    notify('item/started', { ...ids, item: { type: 'mcpToolCall', id: update.toolCallId } });
  }
  if (update?.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
    const text = turn.progressCalls.get(update.toolCallId);
    turn.progressCalls.delete(update.toolCallId);
    // 只有模型主动编写且工具确认接收的公开正文能成为阶段回复。
    if (text && update.status === 'completed' && !turn.publicText.has(text)) {
      turn.publicText.add(text);
      notify('item/completed', { ...ids, item: { type: 'agentMessage', id: randomUUID(), text, phase: 'commentary' } });
    }
    notify('item/completed', { ...ids, item: { type: 'mcpToolCall', id: update.toolCallId, status: update.status } });
  }
});
// 审批型工具保留 ACP 审批边界，客户端没有用户同意时返回取消。
acp.onRequest(message => {
  if (message.method !== 'session/request_permission') return false;
  acp.respond(message.id, { outcome: { outcome: 'cancelled' } });
  return true;
});

async function selectModel(sessionId: string, requested: string): Promise<void> {
  const value = JSON.stringify([agentPlanProviderId, requested]);
  const response = await acp.request('session/set_config_option', { sessionId, configId: 'model', value });
  if (!response.configOptions?.some((option: JsonObject) => option.id === 'model' && option.currentValue === value)) {
    throw new Error('deepseek_harness_plan_model_mismatch');
  }
}

/** 以官方 ACP 的选择回执为准，未确认的档位不提交首轮任务。 */
async function selectEffort(sessionId: string, effort: string): Promise<void> {
  if (!['low', 'high', 'max'].includes(effort)) throw new Error('deepseek_harness_effort_unsupported');
  const configId = 'reasoning_effort';
  const response = await acp.request('session/set_config_option', { sessionId, configId, value: effort });
  if (!response.configOptions?.some((option: JsonObject) => option.id === configId && option.currentValue === effort)) {
    throw new Error('deepseek_harness_effort_mismatch');
  }
}

/** ACP 错误只返回用于准入的状态类，避免把上游请求或凭据透传到飞书。 */
function providerFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const status = /\b(?:401|403|404|429|502|503|504)\b/.exec(message)?.[0];
  if (status) return `DeepSeek Harness 上游返回 ${status}`;
  if (/quota|余额不足|额度不足/i.test(message)) return 'DeepSeek Harness 上游 quota exhausted';
  if (/overload|too many requests|rate.limit/i.test(message)) return 'DeepSeek Harness 上游 rate limit';
  return 'DeepSeek Harness 执行失败';
}

async function startPrompt(threadId: string, turnId: string, prompt: JsonObject[]): Promise<void> {
  const turn = { threadId, id: turnId, text: '', itemId: randomUUID(), publicText: new Set<string>(),
    progressCalls: new Map<string, string>() };
  active = turn;
  let status = 'completed';
  let error: JsonObject | undefined;
  try {
    const result = await acp.request('session/prompt', { sessionId: threadId, prompt });
    if (result.stopReason === 'cancelled') status = 'interrupted';
    else if (result.stopReason !== 'end_turn') {
      status = 'failed';
      error = { message: 'DeepSeek Harness 在完成回复前停止' };
    } else if (!turn.text.trim()) {
      status = 'failed';
      error = { message: 'DeepSeek Harness 本轮未生成最终正文' };
    }
  } catch (cause) {
    status = 'failed';
    error = { message: providerFailure(cause) };
  } finally {
    completeMessage(turn, 'final_answer');
    active = undefined;
    notify('turn/completed', { threadId, turn: { id: turnId, status, ...(error ? { error } : {}) } });
  }
}

async function dispatch(method: string, params: JsonObject): Promise<JsonObject> {
  switch (method) {
    case 'initialize': {
      const result = await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'botmux', version: '1' }, clientCapabilities: {} });
      if (result.agentInfo?.name !== 'deepseek-harness-acp' || !result.agentCapabilities?.sessionCapabilities?.resume) {
        throw new Error('official_deepseek_harness_acp_required');
      }
      return { userAgent: 'botmux-deepseek-harness/1.0.0' };
    }
    case 'hooks/list': return { data: [] };
    case 'config/read': return { config: { model, model_provider: agentPlanProviderId, model_reasoning_effort: 'none' } };
    case 'thread/name/set': return {};
    case 'thread/read': return { thread: { id: params.threadId, turns: [] } };
    case 'thread/start':
    case 'thread/resume': {
      const requested = params.model || model;
      const resume = method === 'thread/resume';
      const result = await acp.request(resume ? 'session/resume' : 'session/new', {
        cwd, mcpServers: [progressServer], ...(resume ? { sessionId: params.threadId } : {}),
      });
      const threadId = result.sessionId ?? (resume ? params.threadId : undefined);
      if (typeof threadId !== 'string' || resume && threadId !== params.threadId) throw new Error('deepseek_harness_thread_mismatch');
      await selectModel(threadId, requested);
      sessions.set(threadId, { model: requested, instructions: params.developerInstructions });
      return { thread: { id: threadId }, model: requested };
    }
    case 'turn/start': {
      const threadId = params.threadId, session = sessions.get(threadId);
      if (!session || active || params.outputSchema) throw new Error('deepseek_harness_turn_unavailable');
      const requested = params.model || session.model;
      if (requested !== session.model) {
        await selectModel(threadId, requested);
        session.model = requested;
        session.effort = undefined;
      }
      if (params.effort && params.effort !== 'none' && params.effort !== session.effort) {
        await selectEffort(threadId, params.effort);
        session.effort = params.effort;
      }
      const prompt = (params.input as JsonObject[]).map(input => {
        if (input.type === 'text') return { type: 'text', text: input.text };
        const image = input.type === 'image' && /^data:(image\/[^;]+);base64,(.+)$/.exec(input.url);
        if (image) return { type: 'image', mimeType: image[1], data: image[2] };
        throw new Error('deepseek_harness_input_unsupported');
      });
      const instructions = [session.instructions, deepseekProgressInstruction].filter(Boolean).join('\n\n');
      prompt.unshift({ type: 'text', text: instructions });
      session.instructions = undefined;
      const id = randomUUID();
      // 先返回 turn ID，随后转发 ACP 流，避免首个事件早于运行回执。
      setImmediate(() => void startPrompt(threadId, id, prompt));
      return { turn: { id } };
    }
    case 'turn/interrupt':
      if (!active || active.threadId !== params.threadId || active.id !== params.turnId) throw new Error('deepseek_harness_no_matching_turn');
      acp.notify('session/cancel', { sessionId: active.threadId });
      return {};
    default: throw new Error('deepseek_harness_rpc_unsupported');
  }
}

const input = createInterface({ input: process.stdin });
input.on('line', line => {
  let request: JsonObject;
  try { request = JSON.parse(line); } catch { return; }
  if (typeof request.id !== 'number' || typeof request.method !== 'string') return;
  void dispatch(request.method, request.params ?? {}).then(result => write({ id: request.id, result }),
    () => write({ id: request.id, error: { code: -32000, message: `DeepSeek Harness 无法处理 ${request.method}` } }));
});
input.on('close', () => acp.close());
acp.onClose(() => { input.close(); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { input.close(); acp.close(); });
