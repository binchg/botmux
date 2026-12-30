import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTurn } from '../src/services/app-runner-protocol.js';
import type { ActiveTurn } from '../src/services/app-runner-types.js';
import { handleAppNotification, type NotificationContext } from '../src/services/app-runner-events.js';
import {
  deepseekStallRecoveryPrompt,
  deepseekStallSteerPrompt,
  deepseekStallVisibleSteerPrompt,
  isDeepSeekModel,
  readDeepSeekStallPolicy,
  startDeepSeekStallWatchdog,
  type DeepSeekStallPolicy,
} from '../src/services/deepseek-stall-watchdog.js';

const FAST_POLICY: DeepSeekStallPolicy = {
  enabled: true,
  thresholdMs: 1000,
  maxSteers: 2,
  maxRecoveries: 2,
  recoveryMs: 3000,
  toolRecoveryMs: 5000,
  intervalMs: 1000,
  requestTimeoutMs: 500,
};

function fixture(options: {
  model?: string;
  locale?: string;
  policy?: Partial<DeepSeekStallPolicy>;
  structured?: boolean;
} = {}) {
  const turn = makeTurn(options.structured ?? false);
  turn.turnId = 'turn';
  const request = vi.fn().mockResolvedValue({});
  const emitMarker = vi.fn();
  const logs: string[] = [];
  const watchdog = startDeepSeekStallWatchdog({
    turn,
    threadId: 'thread',
    client: { request } as any,
    model: options.model ?? 'deepseek-v4.1-flash-1214',
    locale: options.locale ?? 'zh',
    policy: { ...FAST_POLICY, ...options.policy },
    emitMarker,
    log: line => logs.push(line),
  });
  return { turn, request, emitMarker, logs, watchdog };
}

async function advance(ms: number, turn?: ActiveTurn): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  if (turn) await turn.steerChain;
}

function notificationContext(turn: ActiveTurn, emitMarker: (kind: string, payload: unknown) => void): NotificationContext {
  return {
    activeTurn: turn,
    threadId: 'thread',
    activeExecutor: 'traex',
    client: { request: vi.fn() } as any,
    flushSteers: vi.fn(),
    emitMarker,
    emitCompletedAssistantMessage: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DeepSeek 无进展策略', () => {
  it('默认开启且环境变量可调优，非法值回退默认', () => {
    expect(readDeepSeekStallPolicy({})).toEqual({
      enabled: true,
      thresholdMs: 180_000,
      visibleThresholdMs: 300_000,
      maxSteers: 2,
      maxRecoveries: 2,
      recoveryMs: 540_000,
      toolRecoveryMs: 900_000,
      intervalMs: 15_000,
      requestTimeoutMs: 15_000,
    });
    expect(readDeepSeekStallPolicy({ BOTMUX_DEEPSEEK_STALL_ENABLED: 'off' }).enabled).toBe(false);
    expect(readDeepSeekStallPolicy({ BOTMUX_DEEPSEEK_STALL_ENABLED: '0' }).enabled).toBe(false);
    expect(readDeepSeekStallPolicy({ BOTMUX_DEEPSEEK_STALL_THRESHOLD_MS: '60000' })).toMatchObject({
      thresholdMs: 60_000, recoveryMs: 180_000, toolRecoveryMs: 300_000,
    });
    expect(readDeepSeekStallPolicy({
      BOTMUX_DEEPSEEK_STALL_THRESHOLD_MS: 'bad',
      BOTMUX_DEEPSEEK_STALL_MAX_STEERS: '-1',
      BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES: '1.5',
    })).toMatchObject({ thresholdMs: 180_000, maxSteers: 2, maxRecoveries: 2 });
    expect(readDeepSeekStallPolicy({
      BOTMUX_DEEPSEEK_STALL_MAX_STEERS: '0',
      BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES: '0',
    })).toMatchObject({ maxSteers: 0, maxRecoveries: 0 });
  });

  it('只匹配 DeepSeek 模型，GPT 完全不参与', () => {
    expect(isDeepSeekModel('deepseek-v4.1-flash-1214')).toBe(true);
    expect(isDeepSeekModel('DeepSeek-V4')).toBe(true);
    expect(isDeepSeekModel('gpt-6.2-sol')).toBe(false);
    expect(isDeepSeekModel('gpt-6.2-astra-ap')).toBe(false);
    expect(isDeepSeekModel(undefined)).toBe(false);
  });

  it('提示词保留原任务并禁止重复副作用', () => {
    expect(deepseekStallSteerPrompt('zh', 180_000)).toContain('3 分钟');
    expect(deepseekStallSteerPrompt('zh')).toContain('不要调用 botmux send');
    expect(deepseekStallSteerPrompt('en')).toContain('do not call botmux send');
    expect(deepseekStallVisibleSteerPrompt('zh', 300_000)).toContain('5 分钟');
    expect(deepseekStallVisibleSteerPrompt('zh')).toContain('不要调用 botmux send');
    expect(deepseekStallVisibleSteerPrompt('en')).toContain('not call botmux send');
    expect(deepseekStallRecoveryPrompt('zh')).toContain('自动恢复');
    expect(deepseekStallRecoveryPrompt('en')).toContain('auto-recovered');
  });

  it('GPT、关闭开关和结构化输出不启动看门狗', async () => {
    const gpt = fixture({ model: 'gpt-6.2-sol' });
    const disabled = fixture({ policy: { enabled: false } });
    const structured = fixture({ structured: true });
    expect(gpt.watchdog).toBeUndefined();
    expect(disabled.watchdog).toBeUndefined();
    expect(structured.watchdog).toBeUndefined();
    await advance(10_000);
    expect(gpt.request).not.toHaveBeenCalled();
    expect(disabled.request).not.toHaveBeenCalled();
    expect(structured.request).not.toHaveBeenCalled();
  });
});

describe('DeepSeek 无进展看门狗', () => {
  it('阈值先软 steer 两次，恢复时间到达后中断并标记恢复', async () => {
    const f = fixture();
    await advance(999);
    expect(f.request).not.toHaveBeenCalled();
    await advance(1, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0][0]).toBe('turn/steer');
    expect(f.request.mock.calls[0][1]).toMatchObject({ threadId: 'thread', expectedTurnId: 'turn' });
    expect(f.request.mock.calls[0][1].input[0].text).toContain('原任务与授权范围保持不变');
    expect(f.emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({
      routingNotice: true, content: expect.stringContaining('1/2'),
    }));

    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1][0]).toBe('turn/steer');

    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.request.mock.calls[2]).toEqual(['turn/interrupt', { threadId: 'thread', turnId: 'turn' }]);
    expect(f.turn.stallRecovery).toBe(true);
    expect(f.logs.some(line => line.includes('interrupted stalled turn'))).toBe(true);
  });

  it('工具执行中延迟硬中断到工具恢复阈值', async () => {
    const f = fixture();
    f.turn.toolItems = new Set(['tool']);
    await advance(1000, f.turn);
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    await advance(1000, f.turn);
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.request.mock.calls[2][0]).toBe('turn/interrupt');
  });

  it('真实模型或工具事件会重置无进展计时', async () => {
    const f = fixture();
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    await advance(500);
    handleAppNotification({
      method: 'item/started',
      params: { threadId: 'thread', turnId: 'turn', item: { id: 'thought', type: 'reasoning' } },
    }, notificationContext(f.turn, f.emitMarker));
    expect(f.turn.adaptiveActivityAt).toBe(1_001_500);
    await advance(500, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1][0]).toBe('turn/steer');
  });

  it('只有助手可见消息刷新可见进展时间，工具事件不替代可见回复', () => {
    const turn = makeTurn();
    turn.turnId = 'turn';
    const emitMarker = vi.fn();
    handleAppNotification({
      method: 'item/started',
      params: { threadId: 'thread', turnId: 'turn', item: { id: 'tool', type: 'commandExecution' } },
    }, notificationContext(turn, emitMarker));
    expect(turn.adaptiveActivityAt).toBeDefined();
    expect(turn.visibleActivityAt).toBeUndefined();
    handleAppNotification({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread', turnId: 'turn', itemId: 'msg', delta: '进展' },
    }, notificationContext(turn, emitMarker));
    expect(turn.visibleActivityAt).toBeDefined();
  });

  it('工具持续活动但无助手可见回复时提醒进展，可见回复后停止计时', async () => {
    const f = fixture({ policy: { thresholdMs: 1000, visibleThresholdMs: 1000, maxSteers: 2 } });
    const tool = () => handleAppNotification({
      method: 'item/completed',
      params: { threadId: 'thread', turnId: 'turn', item: { id: 'tool', type: 'commandExecution' } },
    }, notificationContext(f.turn, f.emitMarker));
    await advance(500);
    tool();
    await advance(500, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0][0]).toBe('turn/steer');
    expect(f.request.mock.calls[0][1].input[0].text).toContain('可见进展检查');
    expect(f.emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({
      content: expect.stringContaining('可见进展'),
    }));
    await advance(500);
    handleAppNotification({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread', turnId: 'turn', itemId: 'msg', delta: '已确认下一步' },
    }, notificationContext(f.turn, f.emitMarker));
    tool();
    await advance(500, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('工具持续活动且提醒无效时按恢复阈值中断，避免无限工具循环', async () => {
    const f = fixture({ policy: { thresholdMs: 1000, visibleThresholdMs: 1000, maxSteers: 1, recoveryMs: 3000 } });
    const tool = () => handleAppNotification({
      method: 'item/completed',
      params: { threadId: 'thread', turnId: 'turn', item: { id: 'tool', type: 'commandExecution' } },
    }, notificationContext(f.turn, f.emitMarker));
    for (let i = 0; i < 6; i += 1) {
      await advance(500);
      tool();
      if (i % 2 === 0) await Promise.resolve();
    }
    await f.turn.steerChain;
    expect(f.request.mock.calls.map(call => call[0])).toEqual(['turn/steer', 'turn/interrupt']);
    expect(f.turn.stallRecovery).toBe(true);
  });

  it('同轮追问改变 guidanceEpoch 后重新计时并恢复 steer 次数', async () => {
    const f = fixture();
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    f.turn.guidanceEpoch += 1;
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1][0]).toBe('turn/steer');
  });

  it('steer 不可用时按恢复阈值直接中断', async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new Error('unsupported'));
    await advance(1000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.logs.some(line => line.includes('steer unavailable'))).toBe(true);
    await advance(2000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1][0]).toBe('turn/interrupt');
    expect(f.turn.stallRecovery).toBe(true);
  });

  it('steer 请求超时后仍会继续尝试中断恢复', async () => {
    const f = fixture();
    f.request.mockImplementationOnce(() => new Promise(() => {}));
    await advance(1000);
    await advance(600, f.turn);
    expect(f.logs.some(line => line.includes('timed out'))).toBe(true);
    await advance(1400, f.turn);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1][0]).toBe('turn/interrupt');
  });

  it('中断不可用时清除恢复标记并提示手动继续', async () => {
    const f = fixture({ policy: { maxSteers: 0 } });
    f.request.mockRejectedValueOnce(new Error('interrupt failed'));
    await advance(3000, f.turn);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0][0]).toBe('turn/interrupt');
    expect(f.turn.stallRecovery).toBe(false);
    expect(f.emitMarker).toHaveBeenCalledWith('progress', expect.objectContaining({
      content: expect.stringContaining('自动中断恢复暂不可用'),
    }));
  });

  it('关闭看门狗后不再干预', async () => {
    const f = fixture();
    f.watchdog?.close();
    await advance(10_000, f.turn);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ['正常结束', (turn: ActiveTurn) => { turn.finished = true; }],
    ['用户中断', (turn: ActiveTurn) => { turn.userInterrupted = true; }],
    ['关键 Hook 失败', (turn: ActiveTurn) => { turn.criticalHookFailure = 'hook failed'; }],
    ['等待切换模型', (turn: ActiveTurn) => { turn.modelSwitchPending = true; }],
    ['已安排自适应换模', (turn: ActiveTurn) => { turn.adaptiveNextModel = 'gpt-6.2-sol'; }],
    ['已有最终回复', (turn: ActiveTurn) => { turn.finalText = '已完成'; }],
  ])('%s 时不干预', async (_name, apply) => {
    const f = fixture();
    apply(f.turn);
    await advance(10_000, f.turn);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.emitMarker).not.toHaveBeenCalled();
  });
});

describe('DeepSeek 无进展中断事件', () => {
  it('无进展中断不写入错误终态，保留恢复标记交给续跑循环', async () => {
    const turn = makeTurn();
    turn.turnId = 'turn';
    turn.stallRecovery = true;
    const context = notificationContext(turn, vi.fn());
    handleAppNotification({
      method: 'turn/completed',
      params: { threadId: 'thread', turnId: 'turn', turn: { id: 'turn', status: 'interrupted', error: { message: 'host interrupt' } } },
    }, context);
    await turn.done;
    expect(turn.finished).toBe(true);
    expect(turn.turnFailed).toBe(true);
    expect(turn.providerError).toBeUndefined();
    expect(turn.finalText).toBe('');
    expect(turn.stallRecovery).toBe(true);
  });

  it('普通失败和正常完成保持原有分类并清除恢复标记', async () => {
    const failedTurn = makeTurn();
    failedTurn.turnId = 'turn';
    failedTurn.stallRecovery = true;
    handleAppNotification({
      method: 'turn/completed',
      params: { threadId: 'thread', turnId: 'turn', turn: { id: 'turn', status: 'failed', error: { message: 'upstream failed' } } },
    }, notificationContext(failedTurn, vi.fn()));
    expect(failedTurn.stallRecovery).toBe(false);
    expect(failedTurn.finalText).toBe('Codex App turn failed: upstream failed');

    const normalTurn = makeTurn();
    normalTurn.turnId = 'turn';
    normalTurn.stallRecovery = true;
    handleAppNotification({
      method: 'turn/completed',
      params: { threadId: 'thread', turnId: 'turn', turn: { id: 'turn', status: 'completed' } },
    }, notificationContext(normalTurn, vi.fn()));
    expect(normalTurn.stallRecovery).toBe(false);
    expect(normalTurn.turnFailed).toBe(false);
    expect(normalTurn.finalText).toBe('');
  });
});
