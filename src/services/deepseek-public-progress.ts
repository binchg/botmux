/** DeepSeek 公开阶段消息的唯一自报工具。接收正文，不读取工具输出或推理。 */
import { scrubSecrets } from './insight/scrub.js';
import type { JsonObject } from './app-runner-types.js';

const toolName = 'report_progress';
export const deepseekProgressTool = `mcp__botmux__${toolName}`;
export const deepseekProgressInstruction = `复杂任务有首个已核实结论、实质进展或具体阻塞时，在继续工具前调用 ${deepseekProgressTool} 发一句公开正文。用用户的语言，写查到了什么、改了什么或卡在哪，禁止工具名称、命令、原始输出、隐藏推理和空泛状态。后续仅在事实变化时发，约八次工具内检查一次。完成后直接写最终结论和验收结果，不能用阶段工具代替最终回复。`;

/** 拒绝多行命令、凭据和推理标记，再交给现有飞书出站处理。 */
export function deepseekProgressText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 180 || /[\x00-\x1f`]|<\/?(?:think|thinking|analysis|reasoning)\b/i.test(value)) return;
  const text = value.trim();
  if (!text || scrubSecrets(text) !== text) return;
  return text;
}

/** 仅注册一个本地、无外部写入的标准 MCP 工具。成功回执由 ACP 转交给 Botmux。 */
export function deepseekProgressMcp(request: JsonObject): JsonObject | undefined {
  const { id, method, params } = request;
  if (id === undefined) return;
  const reply = { jsonrpc: '2.0', id };
  switch (method) {
    case 'initialize': {
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      return { ...reply, result: { protocolVersion: supported.includes(params?.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name: 'botmux-public-progress', version: '1.0.0' } } };
    }
    case 'ping': return { ...reply, result: {} };
    case 'tools/list': return { ...reply, result: { tools: [{ name: toolName,
      description: '向用户发一句已核实的阶段结论、验证结果或具体阻塞。写实际发现，不贴工具正文。',
      inputSchema: { type: 'object', properties: { message: { type: 'string', minLength: 1, maxLength: 180 } },
        required: ['message'], additionalProperties: false } }] } };
    case 'tools/call': {
      const accepted = params?.name === toolName && deepseekProgressText(params?.arguments?.message);
      return { ...reply, result: { content: [{ type: 'text', text: accepted ? '已接收，继续原任务。' : '请提供一句简洁的公开结论。' }],
        ...(accepted ? {} : { isError: true }) } };
    }
    default: return { ...reply, error: { code: -32601, message: 'Method not found' } };
  }
}
