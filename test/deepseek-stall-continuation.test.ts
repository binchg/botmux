import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTurn, type RunContext } from '../src/services/app-runner-continuation.js';
import type { Args, TurnOutcome } from '../src/services/app-runner-types.js';
import { deepseekStallRecoveryPrompt } from '../src/services/deepseek-stall-watchdog.js';

const BASE_ARGS: Args = {
  sessionId: 'deepseek-stall-continuation',
  codexBin: 'codex',
  traexBin: 'traex',
  cwd: process.cwd(),
  locale: 'zh',
};

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'deepseek-stall-continuation-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  vi.stubEnv('BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES', '2');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function makeContext(
  outcomes: TurnOutcome[],
  args: Args = BASE_ARGS,
  onCall?: (index: number, attempted: Set<string>) => void,
) {
  let index = 0;
  const emitMarker = vi.fn();
  const runSingleTurn = vi.fn(async (
    _content: string,
    _autoContinue: boolean,
    attempted: Set<string>,
    _forcedModel?: string,
  ) => {
    const current = index++;
    onCall?.(current, attempted);
    return outcomes[current] ?? { turnId: `turn-${current + 1}`, startedAtMs: current };
  });
  const context: RunContext = {
    args,
    emitMarker,
    runSingleTurn,
    recoverAuthClient: vi.fn().mockResolvedValue(undefined),
    recoverUpdatedClient: vi.fn().mockResolvedValue(false),
  };
  return { context, emitMarker, runSingleTurn };
}

describe('DeepSeek 无进展有限恢复', () => {
  it('正常结束不触发任何恢复或额外提示', async () => {
    const { context, emitMarker, runSingleTurn } = makeContext([{ turnId: 'turn-1', startedAtMs: 10 }]);
    await runTurn('<user_message>原任务</user_message>', context);
    expect(runSingleTurn).toHaveBeenCalledTimes(1);
    expect(runSingleTurn.mock.calls[0][0]).toBe('<user_message>原任务</user_message>');
    expect(runSingleTurn.mock.calls[0][1]).toBe(false);
    expect(emitMarker).not.toHaveBeenCalled();
  });

  it('有限恢复使用恢复提示和 autoContinue，并清理已尝试模型集合', async () => {
    const { context, emitMarker, runSingleTurn } = makeContext([
      { turnId: 'turn-1', startedAtMs: 1, stallRecovery: true },
      { turnId: 'turn-2', startedAtMs: 2, stallRecovery: true },
      { turnId: 'turn-3', startedAtMs: 3 },
    ], BASE_ARGS, (index, attempted) => {
      if (index < 2) attempted.add('deepseek-v4.1-flash-1214');
    });
    await runTurn('原任务', context);
    expect(runSingleTurn).toHaveBeenCalledTimes(3);
    const recoveryPrompt = deepseekStallRecoveryPrompt('zh');
    expect(runSingleTurn.mock.calls[1][0]).toBe(recoveryPrompt);
    expect(runSingleTurn.mock.calls[2][0]).toBe(recoveryPrompt);
    expect(runSingleTurn.mock.calls[1][1]).toBe(true);
    expect(runSingleTurn.mock.calls[2][1]).toBe(true);
    expect(runSingleTurn.mock.calls[1][2].size).toBe(0);
    expect(runSingleTurn.mock.calls[2][2].size).toBe(0);
    const progress = emitMarker.mock.calls.filter(([kind]) => kind === 'progress');
    expect(progress).toHaveLength(2);
    expect(progress[0][1].content).toContain('1/2');
    expect(progress[1][1].content).toContain('2/2');
    expect(emitMarker.mock.calls.some(([kind]) => kind === 'final')).toBe(false);
  });

  it('达到最大恢复次数后输出最终错误并停止，不无限续跑', async () => {
    vi.stubEnv('BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES', '1');
    const { context, emitMarker, runSingleTurn } = makeContext([
      { turnId: 'turn-1', startedAtMs: 1, stallRecovery: true },
      { turnId: 'turn-2', startedAtMs: 2, stallRecovery: true },
      { turnId: 'turn-3', startedAtMs: 3, stallRecovery: true },
    ]);
    await runTurn('原任务', context);
    expect(runSingleTurn).toHaveBeenCalledTimes(2);
    const finals = emitMarker.mock.calls.filter(([kind]) => kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0][1]).toMatchObject({
      turnId: 'turn-2',
      content: expect.stringContaining('自动恢复已达上限（1 次）'),
    });
    const progress = emitMarker.mock.calls.filter(([kind]) => kind === 'progress');
    expect(progress).toHaveLength(1);
    expect(progress[0][1].content).toContain('1/1');
  });

  it('恢复次数配置为零时首次无进展直接停止', async () => {
    vi.stubEnv('BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES', '0');
    const { context, emitMarker, runSingleTurn } = makeContext([
      { turnId: 'turn-1', startedAtMs: 1, stallRecovery: true },
    ]);
    await runTurn('原任务', context);
    expect(runSingleTurn).toHaveBeenCalledTimes(1);
    expect(emitMarker).toHaveBeenCalledWith('final', expect.objectContaining({
      content: expect.stringContaining('自动恢复已达上限（0 次）'),
    }));
  });

  it('英文环境使用英文提示与上限说明', async () => {
    vi.stubEnv('BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES', '0');
    const { context, emitMarker } = makeContext([
      { turnId: 'turn-1', startedAtMs: 1, stallRecovery: true },
    ], { ...BASE_ARGS, locale: 'en' });
    await runTurn('original task', context);
    expect(emitMarker).toHaveBeenCalledWith('final', expect.objectContaining({
      content: expect.stringContaining('auto-recovery reached its limit (0 attempts)'),
    }));
  });
});
