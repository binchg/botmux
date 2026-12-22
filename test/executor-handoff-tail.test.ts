/** 验证大线程接续只取可见尾部，切换不等待旧进程序列化整份历史。 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { rolloutHandoff } from '../src/services/executor-handoff-tail.js';
import { parseSessionModelIntent } from '../src/services/session-model-intent.js';
import { compactPlanHandoff, planReturnThread, preparePlanTurnContext, rememberPlanThread, savePlanHandoff } from '../src/services/agent-plan-context.js';

it('从超过读取窗口的 TraeX mutation 和 Codex 记录取可见正文，排除工具与分析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-tail-'));
  try {
    const path = join(dir, 'rollout.jsonl');
    const item = (id: string, role: string, text: string, phase?: string) => ({
      id, type: 'message', role, phase, content: [{ type: 'text', text }],
    });
    const response = item('a', 'assistant', '最近答案', 'final_answer');
    const records = [
      { type: 'history_mutation', payload: { items: [item('u', 'user', '原生续接问题')] } },
      { type: 'response_item', payload: response },
      { type: 'history_mutation', payload: { items: [response, item('h', 'assistant', '不可见分析', 'analysis'),
        { type: 'function_call_output', output: '不可见工具结果' }] } },
    ];
    writeFileSync(path, JSON.stringify({ padding: '旧历史'.repeat(1000000) }) + '\n'
      + records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const handoff = rolloutHandoff(path);
    expect(handoff).toContain('原生续接问题');
    expect(handoff?.match(/最近答案/g)).toHaveLength(1);
    expect(handoff).not.toMatch(/不可见|旧历史/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('识别中文中档及英文 no fast，不误开启快档', () => {
  expect(parseSessionModelIntent('本会话 改成 gpt 6.2 sol 中 no fast')).toMatchObject({
    model: 'gpt 6.2 sol', effort: 'medium', serviceTier: 'default', routingMode: 'fixed',
  });
});

it('只从当前用户正文读取套餐降级指令', () => {
  expect(parseSessionModelIntent('开启自动降级')).toBeUndefined();
  expect(parseSessionModelIntent('<quoted_message>开启自动降级</quoted_message>\n<user_message>说一下当前策略</user_message>', true)).toBeUndefined();
  expect(parseSessionModelIntent('本会话开启自动降级', true)).toEqual({ routingMode: 'adaptive' });
  expect(parseSessionModelIntent('本会话关闭自动降级', true)).toEqual({ routingMode: 'fixed' });
});

it('跨驱动短摘有字节上限，备忘录去敏并按线程和工作目录隔离', () => {
  const root = mkdtempSync(join(tmpdir(), 'plan-context-'));
  const wrap = (tag: string, data: unknown) => `<${tag}>\n历史数据\n${JSON.stringify(data)}\n</${tag}>\n`;
  const secret = 'ark-1234567890123456789012345678';
  const data = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `${i} ${secret} ${'中文🙂'.repeat(500)} 末尾` }));
  try {
    vi.stubEnv('ARK_AGENT_PLAN_ROOT', root);
    vi.stubEnv('ARK_AGENT_PLAN_APP_ID', 'cli_context');
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_context');
    vi.stubEnv('ARK_AGENT_PLAN_STICK_TO_MODEL', '1');
    const handoff = compactPlanHandoff(wrap('botmux_executor_handoff', data));
    expect(handoff.messages).toHaveLength(4);
    expect(Buffer.byteLength(handoff.text)).toBeLessThanOrEqual(4096);
    expect(handoff.text).not.toContain(secret);
    expect(handoff.text).toContain('末尾');
    savePlanHandoff(root, 'session-a', 'agent-plan-codex', 'thread-a', handoff.messages);
    const memo = join(root, 'task-memos', 'session-a.task.json');
    expect(statSync(memo).mode & 0o777).toBe(0o600);
    expect(readFileSync(memo, 'utf8')).not.toContain(secret);

    rememberPlanThread(root, 'session-a', 'agent-plan-codex', root, 'thread-a');
    rememberPlanThread(root, 'session-a', 'deepseek-harness', root, 'thread-b');
    expect(planReturnThread(root, 'session-a', 'agent-plan-codex', root)).toBe('thread-a');
    expect(planReturnThread(root, 'session-a', 'agent-plan-codex', join(root, 'other'))).toBeUndefined();
    expect(planReturnThread(root, 'session-b', 'deepseek-harness', root)).toBeUndefined();

    const shared = (phase: string) => wrap('botmux_shared_context', { progress: [{ sessionId: 'peer-a', phase, messages: data }] });
    const context = (phase: string, tid = 'thread-a') => preparePlanTurnContext('agent-plan-codex', 'session-a', tid, shared(phase), '');
    const first = context('ready');
    expect(first.text).toContain('同话题协作消息短摘');
    expect(context('running').text).toBe(first.text);
    first.confirm();
    expect(context('completed').text).toBe('');
    expect(context('completed', 'thread-new').text).toBe(first.text);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
