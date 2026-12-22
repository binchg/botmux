import { describe, expect, it, vi } from 'vitest';
import { makeTurn } from '../src/services/app-runner-protocol.js';
import { handleAppNotification, type NotificationContext } from '../src/services/app-runner-events.js';
import { normalizeAppReplyReminder } from '../src/services/app-runner-progress-checkpoint.js';
import { AppRunnerInput } from '../src/services/app-runner-input.js';
import { createPlanProgress } from '../src/services/app-runner-plan-progress.js';
import { deepseekToolSummary } from '../src/services/deepseek-tool-summary.js';

/** 用真实事件入口验证工具计数、阶段消息和同轮追问之间的边界。 */
function fixture() {
  const turn = makeTurn();
  turn.turnId = 'turn';
  const request = vi.fn().mockResolvedValue({ turnId: 'turn' });
  const context: NotificationContext = { activeTurn: turn, threadId: 'thread', activeExecutor: 'traex',
    client: { request } as any, flushSteers: vi.fn(), emitMarker: vi.fn(), emitCompletedAssistantMessage: vi.fn() };
  const item = (id: string, type = 'commandExecution', extra = {}, params = {}) => handleAppNotification({
    method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id, type, ...extra }, ...params },
  }, context);
  const batch = (prefix = 'tool', count = 8) => {
    for (let n = 0; n < count; n++) item(`${prefix}-${n}`);
  };
  return { turn, context, request, item, batch };
}

describe('TraeX 阶段回复检查点', () => {
  it('八个不同工具完成后只沿原 turn 提醒一次，不合成公开进度', async () => {
    const f = fixture();
    f.batch('tool', 7);
    await f.turn.steerChain;
    expect(f.request).not.toHaveBeenCalled();
    f.item('tool-0');
    f.item('tool-7');
    await f.turn.steerChain;
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request).toHaveBeenCalledWith('turn/steer', expect.objectContaining({
      threadId: 'thread', expectedTurnId: 'turn',
    }));
    expect(f.context.emitMarker).not.toHaveBeenCalled();
    expect(f.turn.guidanceEpoch).toBe(0);
  });

  it('公开回复后重新计数，推理与重复工具不能充当回复', async () => {
    const f = fixture();
    f.batch('before', 7);
    f.item('reply', 'agentMessage', { text: '已确认源码入口。', phase: 'commentary' });
    f.batch('after', 7);
    f.item('thought', 'reasoning');
    await f.turn.steerChain;
    expect(f.request).not.toHaveBeenCalled();
    f.item('eighth', 'mcpToolCall');
    await f.turn.steerChain;
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.context.emitCompletedAssistantMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['finished', 'userInterrupted', 'modelSwitchPending', 'criticalHookFailure'] as const)(
    '等待期间出现 %s 时放弃提醒', async flag => {
      const f = fixture();
      f.batch();
      Object.assign(f.turn, { [flag]: flag === 'criticalHookFailure' ? 'failed' : true });
      await f.turn.steerChain;
      expect(f.request).not.toHaveBeenCalled();
    });

  it('追问和及时公开回复使已排队的旧检查点失效', async () => {
    for (const change of ['guidance', 'reply']) {
      const f = fixture();
      f.batch();
      if (change === 'guidance') f.turn.guidanceEpoch += 1;
      else f.item('reply', 'agentMessage', { text: '已有新结果。', phase: 'commentary' });
      await f.turn.steerChain;
      expect(f.request).not.toHaveBeenCalled();
    }
  });

  it('不接受其他线程、旧 turn、结构化输出和非 TraeX 的事件', async () => {
    const f = fixture();
    for (let n = 0; n < 8; n++) {
      f.item(`other-${n}`, 'commandExecution', {}, { threadId: 'other' });
      f.item(`old-${n}`, 'commandExecution', {}, { turnId: 'old' });
    }
    f.turn.structuredOutput = true;
    f.batch('structured');
    f.turn.structuredOutput = false;
    f.context.activeExecutor = 'codex-app';
    f.batch('codex');
    await f.turn.steerChain;
    expect(f.request).not.toHaveBeenCalled();
  });

  it('每段静默最多提醒两次，正常回复后重新开放', async () => {
    const f = fixture();
    for (let n = 0; n < 4; n++) { f.batch(`batch-${n}`); await f.turn.steerChain; }
    expect(f.request).toHaveBeenCalledTimes(2);
    f.item('reply', 'agentMessage', { text: '编译已通过。', phase: 'commentary' });
    f.batch('new');
    await f.turn.steerChain;
    expect(f.request).toHaveBeenCalledTimes(3);
  });

  it('不支持 steer 时保留原任务，不重试或排入新任务', async () => {
    const f = fixture();
    f.request.mockRejectedValue(new Error('unsupported'));
    f.batch();
    await f.turn.steerChain;
    f.batch('again');
    await f.turn.steerChain;
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.turn.pendingSteers).toEqual([]);
    expect(f.turn.turnFailed).toBeUndefined();
  });
});

describe('App 输入信封', () => {
  it('纠正旧的发送提示，保留用户引用内容，编码输入也走相同路径', () => {
    const body = '<user_message>原样保留 <botmux_reminder>botmux send</botmux_reminder></user_message>';
    const content = '<botmux_reminder>回复必须 botmux send</botmux_reminder>\n' + body;
    const handle = vi.fn();
    const input = new AppRunnerInput(handle, vi.fn());
    input.handleInput(Buffer.from('::botmux-codex-app:' + Buffer.from(JSON.stringify({ type: 'message', content })).toString('base64') + '\n'));
    expect(handle.mock.calls[0][0]).toContain('后台自动转发');
    expect(handle.mock.calls[0][0]).toContain(body);
    expect(handle.mock.calls[0][0]).not.toContain('回复必须 botmux send');
    expect(normalizeAppReplyReminder('普通输入')).toBe('普通输入');
  });
});

describe('方舟套餐运行回执', () => {
  it('公司 Codex 静默时按实际工具结果转发简短回执', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.context.activeExecutor = 'agent-plan-codex';
    const progress = createPlanProgress(f.turn, f.context.emitMarker);
    try {
      progress.accepted();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(f.context.emitMarker).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.context.emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({ content: '本轮已提交，等待模型回复。', complete: true }));
      f.item('tool-0', 'mcpToolCall', { status: 'failed', output: 'private tool output' });
      f.batch('tool', 8);
      f.item('old', 'commandExecution', {}, { turnId: 'old' });
      f.item('thought', 'reasoning', { text: 'private reasoning' });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.context.emitMarker).toHaveBeenLastCalledWith('progress', expect.objectContaining({ content: '工具回执 8 项，其中失败 1 项。任务仍在执行。' }));
      expect(JSON.stringify(vi.mocked(f.context.emitMarker).mock.calls)).not.toContain('private');
      f.batch('next-tools', 8);
      f.item('public', 'agentMessage', { text: '已解决冲突。', phase: 'commentary' });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.context.emitMarker).toHaveBeenCalledTimes(2);
      expect(f.context.emitCompletedAssistantMessage).toHaveBeenCalledWith(f.turn, 'public', '已解决冲突。');
      expect(f.request).not.toHaveBeenCalled();
    } finally { progress.close(); vi.useRealTimers(); }
  });

  it('DeepSeek 静默时合并公开操作和实际失败，原生公开回复优先', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.context.activeExecutor = 'deepseek-harness';
    const progress = createPlanProgress(f.turn, f.context.emitMarker, true);
    try {
      progress.accepted();
      f.batch('unknown');
      f.item('thought', 'reasoning', { text: 'hidden thoughts' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.context.emitMarker).not.toHaveBeenCalled();
      const summary = '核对当前工作区的分支与提交';
      const result = (id: string, botmuxToolSummary: string, status = 'completed') =>
        f.item(id, 'mcpToolCall', { botmuxToolSummary, status, output: 'private stdout' });
      result('root', summary);
      expect(f.context.emitMarker).toHaveBeenLastCalledWith('progress', expect.objectContaining({ content: `已执行 · ${summary}` }));
      f.batch('after', 8);
      result('duplicate', summary);
      result('build', '验证 Android Debug 编译', 'failed');
      result('diff', '核对待提交的文件范围');
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.context.emitMarker).toHaveBeenLastCalledWith('progress', expect.objectContaining({
        content: '工具失败 · 验证 Android Debug 编译\n已执行 · 核对待提交的文件范围',
      }));
      f.batch('pending', 8);
      result('pending-build', '复核编译报错');
      f.item('public', 'agentMessage', { text: '已定位到构建配置。', phase: 'commentary' });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.context.emitMarker).toHaveBeenCalledTimes(2);
      expect(f.context.emitCompletedAssistantMessage).toHaveBeenCalledWith(f.turn, 'public', '已定位到构建配置。');
      expect(f.request).not.toHaveBeenCalled();
    } finally { progress.close(); vi.useRealTimers(); }
  });

  it('只接受 ACP 明确提供的公开操作说明', () => {
    const operation = (description: unknown) => ({ title: 'bash', rawInput: { description, command: 'private shell' } });
    expect(deepseekToolSummary(operation(' 核对  发布结果 '))).toBe('核对 发布结果');
    expect(deepseekToolSummary(operation('cat /private; echo done'))).toBeUndefined();
    expect(deepseekToolSummary(operation('打开 https://private/link'))).toBeUndefined();
    expect(deepseekToolSummary(operation('上传 sk-1234567890abcdefghijklmnopqrst'))).toBeUndefined();
    expect(deepseekToolSummary(operation(undefined))).toBeUndefined();
    expect(deepseekToolSummary({ ...operation('私有推理'), title: 'agent_thought_chunk' })).toBeUndefined();
  });

  it('已完成与结构化回合不推送等待，工具先于准入回执到达时仍会保留', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.context.activeExecutor = 'agent-plan-codex';
    const progress = createPlanProgress(f.turn, f.context.emitMarker);
    try {
      f.turn.structuredOutput = true;
      progress.accepted();
      f.batch();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.context.emitMarker).not.toHaveBeenCalled();
      f.turn.structuredOutput = false;
      f.turn.turnId = undefined;
      f.item('early-tool');
      f.turn.turnId = 'turn';
      progress.accepted();
      expect(f.context.emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({ content: '工具回执 1 项。任务仍在执行。' }));
      f.batch('after', 8);
      f.turn.finished = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.context.emitMarker).toHaveBeenCalledTimes(1);
    } finally { progress.close(); vi.useRealTimers(); }
  });
});
