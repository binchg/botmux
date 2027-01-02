import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { runTurn } from '../src/services/app-runner-continuation.js';
import { codexAppOutputLimitPrompt } from '../src/services/codex-app-auto-continue.js';
import { makeTurn, type JsonObject } from '../src/services/app-runner-protocol.js';
import { handleAppNotification } from '../src/services/app-runner-events.js';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'continuation-loop-'));
  config.session.dataDir = dir;
  vi.stubEnv('BOTMUX_OUTPUT_LIMIT_BASE_DELAY_MS', '2');
  vi.stubEnv('BOTMUX_OUTPUT_LIMIT_MAX_DELAY_MS', '2');
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const baseArgs = { sessionId: 's', codexBin: 'codex', traexBin: 'traex', cwd: '/tmp', locale: 'zh' };
const runContext = (calls: Array<{ content: string; autoContinue: boolean }>, runSingleTurn: any, signal?: AbortSignal) => ({
  args: baseArgs, signal, emitMarker: vi.fn(), recoverAuthClient: async () => {}, recoverUpdatedClient: async () => false,
  runSingleTurn: async (content: string, autoContinue: boolean) => {
    calls.push({ content, autoContinue });
    return runSingleTurn(calls.length, content, autoContinue);
  },
});

it('输出上限后续跑使用续跑提示而非重发原请求，并保持单次最终回复', async () => {
  const calls: Array<{ content: string; autoContinue: boolean }> = [];
  const emitMarker = vi.fn();
  const ctx = runContext(calls, async (n: number) => n === 1
    ? { turnId: 't1', startedAtMs: 0, outputLimitError: 'max_output_tokens' }
    : { turnId: 't2', startedAtMs: 10 });
  await runTurn('只执行一次', { ...ctx, emitMarker });
  expect(calls).toEqual([
    { content: '只执行一次', autoContinue: false },
    { content: codexAppOutputLimitPrompt('zh'), autoContinue: true },
  ]);
  expect(calls[1].content).not.toContain('只执行一次');
  expect(emitMarker.mock.calls.filter(([kind]) => kind === 'final')).toHaveLength(0);
  expect(emitMarker.mock.calls.filter(([kind]) => kind === 'progress')).toHaveLength(1);
});

it('连续输出上限在 3 次后停止并只输出一条最终提示', async () => {
  const calls: Array<{ content: string; autoContinue: boolean }> = [];
  const emitMarker = vi.fn();
  const ctx = runContext(calls, async (n: number) => ({ turnId: `t${n}`, startedAtMs: 0, outputLimitError: 'max_output_tokens' }));
  await runTurn('原任务', { ...ctx, emitMarker });
  expect(calls).toHaveLength(4);
  expect(calls.slice(1).every(call => call.content === codexAppOutputLimitPrompt('zh') && call.autoContinue)).toBe(true);
  const finals = emitMarker.mock.calls.filter(([kind]) => kind === 'final');
  expect(finals).toHaveLength(1);
  expect(finals[0][1].content).toContain('自动继续已达上限（3 次）');
});

it('退避期间用户取消或切换模型触发中止后不再发起续轮', async () => {
  vi.stubEnv('BOTMUX_OUTPUT_LIMIT_BASE_DELAY_MS', '80');
  vi.stubEnv('BOTMUX_OUTPUT_LIMIT_MAX_DELAY_MS', '80');
  const controller = new AbortController();
  const calls: Array<{ content: string; autoContinue: boolean }> = [];
  const emitMarker = vi.fn();
  const ctx = runContext(calls, async () => {
    setTimeout(() => controller.abort(), 10);
    return { turnId: 't1', startedAtMs: 0, outputLimitError: 'max_output_tokens' };
  }, controller.signal);
  await runTurn('原任务', { ...ctx, emitMarker });
  expect(calls).toHaveLength(1);
  expect(emitMarker.mock.calls.filter(([kind]) => kind === 'final')).toHaveLength(0);
});

it('重复到达的失败终态事件不会二次处理', () => {
  const turn = makeTurn(false);
  turn.turnId = 't1';
  turn.startedAtMs = 0;
  const context = { activeTurn: turn, threadId: 'th', activeExecutor: 'agent-plan-codex', client: {} as any,
    flushSteers: () => {}, emitMarker: () => {}, emitCompletedAssistantMessage: () => {} };
  const failed: JsonObject = { method: 'turn/completed', params: { threadId: 'th', turn: {
    id: 't1', status: 'failed', error: { message: 'Incomplete response returned, reason: max_output_tokens' } } } };
  handleAppNotification(failed, context);
  expect(turn.outputLimitError).toContain('max_output_tokens');
  expect(turn.finished).toBe(true);
  turn.outputLimitError = '正在续跑';
  handleAppNotification(failed, context);
  expect(turn.outputLimitError).toBe('正在续跑');
});
