/** 真实追加、工具通知、终态和续跑入口串联。仅用内存模拟方舟，不连接外部模型。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { runTurn } from '../src/services/app-runner-continuation.js';
import { runSingleTurn, type SingleTurnContext } from '../src/services/app-runner-turn.js';
import { handleAppNotification, createAssistantProgressEmitter } from '../src/services/app-runner-events.js';
import { createAppRunnerSteering } from '../src/services/app-runner-steering.js';
import { writeSessionModel } from '../src/services/session-model-store.js';
import { readDeepSeekStallPolicy } from '../src/services/deepseek-stall-watchdog.js';
import { worker } from '../src/services/plan-exec-mode.js';

const old = config.session.dataDir;
beforeEach(() => {
  config.session.dataDir = mkdtempSync(join(tmpdir(), 'ark-followup-'));
  vi.useFakeTimers();
  vi.stubEnv('BOTMUX_DEEPSEEK_STALL_ENABLED', '1');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(config.session.dataDir, { recursive: true, force: true });
  config.session.dataDir = old;
});

async function launch(model = worker.model) {
  const args = { cwd: config.session.dataDir, sessionId: 'test', codexBin: '', traexBin: '', locale: 'zh' as const };
  writeSessionModel(args.cwd, args.sessionId, { ...worker, planExec: undefined, model });
  const emitMarker = vi.fn(), queued = vi.fn();
  let count = 0;
  const request = vi.fn(async (method: string, _params: any) => method === 'turn/start'
    ? { turn: { id: 't' + (++count) } } : { turnId: 't' + count });
  const ctx = { args, activeExecutor: worker.executor, activeHookTrust: 'always', threadId: 'thread',
    activeTurn: null, requestAbort: new AbortController(), pendingHandoff: '', emitMarker,
    client: { request, onClose: () => () => {} }, sharedContextPrefix: () => '',
    ensureExecutor: async () => {}, ensureThread: async () => 'thread', currentHookTrustIssue: async () => undefined,
    persistExecutor: () => {} } as unknown as SingleTurnContext;
  const steering = createAppRunnerSteering({
    dataDir: args.cwd, sessionId: args.sessionId, threadId: ctx.threadId, client: ctx.client,
    get activeTurn() { return ctx.activeTurn; }, enqueueNextTurn: queued, sharedContextPrefix: ctx.sharedContextPrefix, emitMarker,
  });
  Object.assign(ctx, steering);
  const completion = runTurn('首次请求', { args, emitMarker, signal: ctx.requestAbort!.signal,
    runSingleTurn: (...params) => runSingleTurn(ctx, ...params),
    recoverAuthClient: async () => {}, recoverUpdatedClient: async () => false });
  const event = (method: string, params: any) => handleAppNotification({
    method, params: { threadId: 'thread', turnId: ctx.activeTurn?.turnId, ...params },
  }, { ...ctx, emitCompletedAssistantMessage: createAssistantProgressEmitter(emitMarker) });
  const finish = (status = 'completed') => event('turn/completed', { turn: { id: ctx.activeTurn?.turnId, status } });
  const tool = (id: number, phase = 'completed') => event('item/' + phase, { item: { type: 'commandExecution', id: String(id) } });
  const answer = async () => {
    event('item/completed', { item: { type: 'agentMessage', text: '最终答案', phase: 'final_answer', id: 'answer' } });
    finish();
    await completion;
  };
  await vi.advanceTimersByTimeAsync(0);
  const calls = (name: string) => request.mock.calls.filter(([kind]) => kind === name).map(([, p]) => p);
  return { ctx, calls, emitMarker, queued, steering, event, tool, finish, answer, completion };
}

it('方舟 DS 没有追加时也在第八次工具后提醒，进展后重新计数', async () => {
  const f = await launch();
  for (let i = 0; i < 7; i++) f.tool(i);
  f.tool(0);
  expect(f.calls('turn/steer')).toHaveLength(0);
  f.tool(7);
  await f.ctx.activeTurn!.steerChain;
  expect(f.calls('turn/steer')).toHaveLength(1);
  expect(f.calls('turn/steer')[0].input[0].text).not.toContain('用户追加');
  await vi.advanceTimersByTimeAsync(16000);
  f.event('item/completed', { item: { id: 'c', type: 'agentMessage', phase: 'commentary', text: '已确认部分结果' } });
  for (let i = 8; i < 16; i++) f.tool(i);
  await f.ctx.activeTurn!.steerChain;
  expect(f.calls('turn/steer')).toHaveLength(2);
  expect(f.calls('turn/interrupt')).toHaveLength(0);
  await f.answer();
});

it('方舟追问被确认后累计八次独立工具，提醒和计时共用额度，持续执行不中断', async () => {
  expect(readDeepSeekStallPolicy({}, true)).toMatchObject({ thresholdMs: 60000, visibleThresholdMs: 60000, recoveryMs: 180000 });
  const f = await launch();
  f.steering.handleUserMessage('追加工作');
  await f.ctx.activeTurn!.steerChain;
  for (let i = 0; i < 7; i++) f.tool(i);
  f.tool(0);
  expect(f.calls('turn/steer')).toHaveLength(1);
  f.tool(7);
  await f.ctx.activeTurn!.steerChain;
  expect(f.calls('turn/steer')).toHaveLength(2);
  expect(f.calls('turn/steer')[1].expectedTurnId).toBe('t1');
  for (let i = 8; i < 60; i++) {
    f.tool(i);
    await vi.advanceTimersByTimeAsync(6000);
  }
  expect(f.calls('turn/steer')).toHaveLength(3);
  expect(f.calls('turn/interrupt')).toHaveLength(0);
  expect(f.calls('turn/start')).toHaveLength(1);
  await f.answer();
});

it('没有任何新事件时先提醒，原生服务确认中断后再续接一次', async () => {
  const f = await launch();
  await vi.advanceTimersByTimeAsync(180000);
  expect(f.calls('turn/steer')).toHaveLength(2);
  expect(f.calls('turn/interrupt')).toEqual([{ threadId: 'thread', turnId: 't1' }]);
  expect(f.calls('turn/start')).toHaveLength(1);
  f.finish('interrupted');
  await vi.advanceTimersByTimeAsync(0);
  expect(f.calls('turn/start')).toHaveLength(2);
  expect(f.calls('turn/start')[1].input[0].text).not.toContain('首次请求');
  await f.answer();
  expect(f.emitMarker.mock.calls.filter(([k]) => k === 'final')).toHaveLength(1);
});

it('追加被接收后空白结束，原线程续接，不重复发送用户原文', async () => {
  const f = await launch();
  f.steering.handleUserMessage('追加工作');
  await f.ctx.activeTurn!.steerChain;
  f.finish();
  await vi.advanceTimersByTimeAsync(0);
  const next = f.calls('turn/start')[1];
  expect(next.threadId).toBe('thread');
  expect(next.input[0].text).toContain('上一轮未返回答复');
  expect(next.input[0].text).not.toContain('追加工作');
  expect(f.queued).not.toHaveBeenCalled();
  await f.answer();
});

it('工具还未结束时保持现场，用户暂停后不继续', async () => {
  const f = await launch();
  f.tool(1, 'started');
  await vi.advanceTimersByTimeAsync(600000);
  expect(f.calls('turn/interrupt')).toHaveLength(0);
  f.ctx.activeTurn!.userInterrupted = true;
  f.finish('interrupted');
  await f.completion;
  expect(f.calls('turn/start')).toHaveLength(1);
});

it('已经结束的轮次不吞追问，GPT 不参与 DS 自动干预', async () => {
  const f = await launch('gpt-6.2-sol');
  await vi.advanceTimersByTimeAsync(600000);
  f.finish();
  f.steering.handleUserMessage('新请求');
  await f.completion;
  expect(f.queued).toHaveBeenCalledExactlyOnceWith('新请求');
  expect(f.calls('turn/steer')).toHaveLength(0);
  expect(f.calls('turn/start')).toHaveLength(1);
});

it('持续空白只允许两次续接，再无回复则明确停止', async () => {
  const f = await launch();
  for (let i = 0; i < 3; i++) {
    f.finish();
    await vi.advanceTimersByTimeAsync(0);
  }
  await f.completion;
  expect(f.calls('turn/start')).toHaveLength(3);
  expect(f.emitMarker.mock.calls.filter(([k]) => k === 'final').map(([, p]) => p.content))
    .toEqual([expect.stringContaining('自动恢复已达上限')]);
});

it('中断请求已发出时追加消息只排队一次，不再启动旧任务的恢复轮', async () => {
  const f = await launch();
  await vi.advanceTimersByTimeAsync(180000);
  expect(f.calls('turn/interrupt')).toHaveLength(1);
  f.steering.handleUserMessage('只做新请求');
  f.finish('interrupted');
  await f.completion;
  expect(f.queued).toHaveBeenCalledExactlyOnceWith('只做新请求');
  expect(f.calls('turn/start')).toHaveLength(1);
});

it('同轮更新取消尚未派发的旧提醒', async () => {
  const f = await launch();
  f.steering.handleUserMessage('追加一');
  await f.ctx.activeTurn!.steerChain;
  for (let i = 0; i < 8; i++) f.tool(i);
  f.steering.handleUserMessage('追加二');
  await f.ctx.activeTurn!.steerChain;
  expect(f.calls('turn/steer').map(v => v.input[0].text)).toEqual(['追加一', '追加二']);
  await f.answer();
});
