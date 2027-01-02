import { describe, expect, it, vi } from 'vitest';
import { makeTurn } from '../src/services/app-runner-protocol.js';
import { createAssistantProgressEmitter, handleAppNotification, type NotificationContext } from '../src/services/app-runner-events.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { recordConfirmedReads, requestedPaths } from '../src/services/plan-exec-reads.js';
import { normalizeAppReplyReminder } from '../src/services/app-runner-progress-checkpoint.js';
import { AppRunnerInput } from '../src/services/app-runner-input.js';
import { deepseekProgressMcp, deepseekProgressText } from '../src/services/deepseek-public-progress.js';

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

describe('协同 worker 执行进展', () => {
  it('跨目录多文件读取只确认点名原路径，不把同名、失败和管道命令当成凭据', () => {
    const turn = makeTurn();
    turn.planCwd = '/repo';
    turn.planPaths = requestedPaths('核对 /release/version.json 和 /repo/docs/notes.md 。');
    const cmd = { type: 'commandExecution', status: 'completed', cwd: '/repo', exitCode: 0 };
    recordConfirmedReads(turn, { ...cmd, command: 'cat /repo/version.json /else/notes.md' });
    expect(recordConfirmedReads(turn, { ...cmd, command: 'cat /release/version.json | head' })).toBe(false);
    expect(recordConfirmedReads(turn, { ...cmd, command: 'cat /release/version.json && touch x' })).toBe(false);
    recordConfirmedReads(turn, { ...cmd, command: 'cat /repo/docs/notes.md', exitCode: 1 });
    expect([...turn.confirmedReads!]).toEqual([]);
    expect(recordConfirmedReads(turn, { ...cmd, command: "/bin/zsh -lc 'cat /release/version.json /repo/docs/notes.md'" })).toBe(true);
    expect(recordConfirmedReads(turn, { ...cmd, command: "/usr/bin/zsh -lc 'cat /release/version.json'" })).toBe(true);
    expect([...turn.confirmedReads!]).toEqual(['version.json', 'notes.md']);
  });
  it('协同工具和推理事件保留在内部，不逐条变成聊天卡片', () => {
    const turn = makeTurn();
    turn.turnId = 'turn';
    turn.modelRuntime = { sessionId: 's', pid: process.pid, phase: 'running', selection: {
      executor: 'agent-plan-codex', model: 'deepseek-v4.1-flash-1214', effort: 'low', planExec: true,
    } } as any;
    const emitMarker = vi.fn();
    const context: NotificationContext = { activeTurn: turn, threadId: 'thread', activeExecutor: 'agent-plan-codex',
      client: { request: vi.fn() } as any, flushSteers: vi.fn(), emitMarker, emitCompletedAssistantMessage: vi.fn() };
    const started = (item: Record<string, unknown>) => handleAppNotification({
      method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item },
    }, context);
    started({ id: 'cmd', type: 'commandExecution', command: 'rg secret .',
      commandActions: [{ type: 'search', query: 'foo', path: '/repo/src/a.ts' }] });
    started({ id: 'cmd', type: 'commandExecution', command: 'rg secret .',
      commandActions: [{ type: 'search', query: 'foo', path: '/repo/src/a.ts' }] });
    started({ id: 'thought', type: 'reasoning' });
    turn.planCwd = '/repo';
    for (const [cwd, name, exitCode] of [['/repo', 'math.txt', 0], ['/else', 'other.txt', 0], ['/repo', 'failed.txt', 1]]) {
      handleAppNotification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
        item: { id: name, type: 'commandExecution', status: 'completed', cwd, exitCode,
          commandActions: [{ type: 'read', path: name }] } } }, context);
    }
    expect([...turn.confirmedReads!]).toEqual(['math.txt']);
    expect(emitMarker).not.toHaveBeenCalled();
  });

  it('非 planExec 普通单模型不发送内部工具进展', () => {
    const turn = makeTurn();
    turn.turnId = 'turn';
    const emitMarker = vi.fn();
    const context: NotificationContext = { activeTurn: turn, threadId: 'thread', activeExecutor: 'codex-app',
      client: { request: vi.fn() } as any, flushSteers: vi.fn(), emitMarker, emitCompletedAssistantMessage: vi.fn() };
    handleAppNotification({ method: 'item/started', params: { threadId: 'thread', turnId: 'turn',
      item: { id: 'cmd', type: 'commandExecution', command: 'pwd' } } }, context);
    expect(emitMarker).not.toHaveBeenCalled();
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
  it('公司 Codex 保留模型公开进展，工具完成与失败不生成计数消息', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.context.activeExecutor = 'agent-plan-codex';
    try {
      f.batch('completed', 35);
      for (let n = 0; n < 9; n++) f.item(`failed-${n}`, 'mcpToolCall', { status: 'failed' });
      await vi.advanceTimersByTimeAsync(25_000);
      f.item('public', 'agentMessage', { text: '已解决冲突。', phase: 'commentary' });
      expect(f.context.emitMarker).not.toHaveBeenCalled();
      expect(f.context.emitCompletedAssistantMessage).toHaveBeenCalledWith(f.turn, 'public', '已解决冲突。');
      expect(f.request).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('DeepSeek 只转发真实的阶段正文，不将工具标题或推理显示为回复', () => {
    const f = fixture();
    f.context.activeExecutor = 'deepseek-harness';
    f.batch('private', 9);
    f.item('thought', 'reasoning', { text: 'hidden thoughts' });
    f.item('build', 'mcpToolCall', { status: 'failed', botmuxToolSummary: 'Inspect build', output: 'private stdout' });
    expect(f.context.emitCompletedAssistantMessage).not.toHaveBeenCalled();
    f.item('public', 'agentMessage', { text: '已定位到构建配置。', phase: 'commentary' });
    expect(f.context.emitCompletedAssistantMessage).toHaveBeenCalledExactlyOnceWith(f.turn, 'public', '已定位到构建配置。');
    expect(f.context.emitMarker).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it('DeepSeek 的本地 MCP 只接收一条模型公开正文', () => {
    const call = (message: unknown) => deepseekProgressMcp({ id: 2, method: 'tools/call',
      params: { name: 'report_progress', arguments: { message } } });
    expect(deepseekProgressMcp({ id: 1, method: 'tools/list' })?.result.tools.map((tool: { name: string }) => tool.name))
      .toEqual(['report_progress']);
    expect(deepseekProgressText(' 已确认复现，下一步验证修复。 ')).toBe('已确认复现，下一步验证修复。');
    expect(call('已确认复现，下一步验证修复。')?.result.isError).toBeUndefined();
    for (const invalid of ['\ncat /private', '<think>推理</think>', 'token=not-for-display', '文'.repeat(181), ' ']) {
      expect(call(invalid)?.result.isError).toBe(true);
    }
  });
});

it('工具输出和源码箭头不结束执行，只识别单独一行的提示符', () => {
  const ready = createCodexAppAdapter().readyPattern!;
  expect(ready.test('列表 › 详情')).toBe(false);
  expect(ready.test("process.stdout.write('› ');")).toBe(false);
  expect(ready.test('完成\r\n› ')).toBe(true);
});

it('重连终端保留光标后面的空白行，仍能识别空闲且不误认旧提示符', () => {
  vi.useFakeTimers();
  const detector = new IdleDetector(createCodexAppAdapter()), idle = vi.fn();
  detector.onIdle(idle);
  try {
    const tail = '\r\n'.repeat(30) + '\x1b[21;3H';
    detector.feed('› \r\n开始任务' + tail);
    vi.advanceTimersByTime(10000);
    expect(idle).not.toHaveBeenCalled();
    detector.feed('完成\r\n›' + tail);
    vi.advanceTimersByTime(10000);
    expect(idle).toHaveBeenCalledOnce();
  } finally {
    detector.dispose();
    vi.useRealTimers();
  }
});

it('重连旧终端只在已结束且末尾仍有提示符时确认空闲', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-reattach-')), sessionId = 'app-reattach';
  try {
    vi.stubEnv('SESSION_DATA_DIR', dir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
    const adapter = createCodexAppAdapter();
    expect(adapter.busyPattern).toBeUndefined();
    const receipt = { sessionId, pid: process.pid };
    writeSessionModelRuntime(dir, { ...receipt, phase: 'completed' });
    expect(adapter.busyPattern?.test('执行完成。› \r\n')).toBe(false);
    expect(adapter.busyPattern?.test('执行完成。\r\n› ')).toBe(false);
    expect(adapter.busyPattern?.test('› \n新请求')).toBe(true);
    writeSessionModelRuntime(dir, { ...receipt, phase: 'running' });
    expect(adapter.busyPattern).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('单模型与协同使用相同正文和去重策略，协同=%s', planExec => {
  const emitMarker = vi.fn(), onMessage = createAssistantProgressEmitter(emitMarker);
  const turn = makeTurn();
  turn.modelRuntime = { selection: { planExec } } as any;
  turn.planProgress = [];
  const text = '已定位 `app.ts` 的回归，复测通过。';
  onMessage(turn, 'item', text);
  onMessage(turn, 'item', text);
  if (planExec) onMessage(turn, 'hidden', '<think>内部内容</think>');
  turn.userInterrupted = true;
  onMessage(turn, 'late', text);
  expect(emitMarker).toHaveBeenCalledOnce();
  expect(emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({ content: text, complete: true }));
  expect(turn.planProgress).toEqual(planExec ? [text] : []);
});
