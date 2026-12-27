/** 用真实的原子文件替换和运行回执验证同轮换档，不启动第二个业务请求。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionModelRuntime, sessionModelStatus, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { watchLiveCodexModel } from '../src/services/app-runner-live-model.js';
import { requestLiveModelSwitch } from '../src/services/session-live-model-switch.js';
import { parseSessionModelIntent } from '../src/services/session-model-intent.js';
import { requestSessionModelCardRefresh } from '../src/services/session-model-card-refresh.js';

vi.mock('../src/services/session-model-card-refresh.js', () => ({ requestSessionModelCardRefresh: vi.fn() }));
let dir: string;
let stop: (() => void) | undefined;
const id = 'test', app = 'snow';
const before = { executor: 'codex-app' as const, model: 'gpt-6.3-astra', effort: 'xhigh', serviceTier: 'default', hookTrust: 'always' as const };
const after = { ...before, effort: 'max', serviceTier: 'priority' };
const state = () => sessionModelStatus(dir, id);
const turn = () => ({ turnId: 'turn', modelRuntime: readSessionModelRuntime(dir, id) });
const daemon = () => ({ larkAppId: app, worker: { send: vi.fn() }, session: {
  sessionId: id, larkAppId: app, status: 'active', cliId: 'codex-app' } }) as any;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'live-codex-'));
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { snow: { codexModelMenu: true } } }));
  writeSessionModelRuntime(dir, { sessionId: id, pid: process.pid, threadId: 'thread', turnId: 'turn',
    phase: 'running', selection: before });
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

it('新建选项文件后立即切换，临时无目标时原轮次重试，只有 applied 改变运行回执', async () => {
  const request = vi.fn().mockResolvedValueOnce({ status: 'targetUnavailable' }).mockResolvedValue({ status: 'applied' });
  const t = turn();
  stop = watchLiveCodexModel(dir, id, t, { request }, app);
  const saved = writeSessionModel(dir, id, after);
  expect(state().runtime?.selection).toEqual(before);
  await vi.waitFor(() => expect(state().runtime?.revision).toBe(saved.revision), { timeout: 2500 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith('turn/settings/update', {
    threadId: 'thread', turnId: 'turn', model: before.model, effort: 'max', serviceTier: 'priority' }, 2000);
  expect(t.modelRuntime).toMatchObject({ liveSettings: true, liveUpdate: { status: 'applied' }, selection: after });
  expect(state().status).toBe('accepted');
});

it('同一时刻只有一个请求，快速连点收敛到最后的模型、档位和速度', async () => {
  let resolve!: (result: unknown) => void;
  const request = vi.fn().mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValue({ status: 'applied' });
  writeSessionModel(dir, id, after);
  stop = watchLiveCodexModel(dir, id, turn(), { request }, app);
  expect(request).toHaveBeenCalledTimes(1);
  writeSessionModel(dir, id, { ...after, effort: 'medium' });
  const latest = writeSessionModel(dir, id, { ...after, model: 'gpt-6.2-sol', serviceTier: 'default', effort: 'high' });
  resolve({ status: 'applied' });
  await vi.waitFor(() => expect(state().runtime?.revision).toBe(latest.revision));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][1]).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high', serviceTier: null });
  expect(state().runtime?.selection).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'default' });
});
it('旧轮次迟到回执不覆盖替换后的运行器', async () => {
  let resolve!: (value: unknown) => void;
  writeSessionModel(dir, id, after);
  stop = watchLiveCodexModel(dir, id, turn(), { request: () => new Promise(r => { resolve = r; }) }, app);
  writeSessionModelRuntime(dir, { ...state().runtime!, turnId: 'other' });
  resolve({ status: 'applied' });
  await new Promise(r => setImmediate(r));
  expect(state().runtime).toMatchObject({ turnId: 'other', selection: before });
});

it('不支持的请求保留下一轮配置，不宣称生效也不打断原任务', async () => {
  const request = vi.fn().mockRejectedValue(new Error('method not found'));
  writeSessionModel(dir, id, after);
  stop = watchLiveCodexModel(dir, id, turn(), { request }, app);
  await vi.waitFor(() => expect(state().runtime?.liveUpdate?.status).toBe('deferred'));
  expect(request).toHaveBeenCalledTimes(1);
  expect(state()).toMatchObject({ status: 'pending_next_turn', runtime: { selection: before }, desired: after });
});

it('非目标机器人、信任变更及跨执行器都不发同轮请求', async () => {
  const request = vi.fn();
  expect(watchLiveCodexModel(dir, id, turn(), { request }, 'other')).toBeUndefined();
  for (const selection of [{ ...after, hookTrust: 'review' as const }, { ...after, executor: 'traex' as const }]) {
    writeSessionModel(dir, id, selection);
    stop = watchLiveCodexModel(dir, id, turn(), { request }, app);
    stop?.();
  }
  expect(request).not.toHaveBeenCalled();
});

it('老运行器将多次点击合并为一次安全切换，绝不重发原任务', async () => {
  vi.useFakeTimers();
  const ds = daemon();
  requestLiveModelSwitch(dir, ds, writeSessionModel(dir, id, { ...after, effort: 'low' }));
  const request = writeSessionModel(dir, id, after);
  expect(requestLiveModelSwitch(dir, ds, request)).toBe(true);
  expect(requestLiveModelSwitch(dir, ds, request)).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(ds.worker.send).toHaveBeenCalledTimes(1);
  expect(parseSessionModelIntent(ds.worker.send.mock.calls[0][0].content)).toMatchObject({
    model: after.model, effort: 'max', serviceTier: 'priority' });
});
it('新运行器自行换档，旧会话已换轮也不能再发送兼容命令', async () => {
  vi.useFakeTimers();
  const ds = daemon();
  const request = writeSessionModel(dir, id, after);
  requestLiveModelSwitch(dir, ds, request);
  writeSessionModelRuntime(dir, { ...state().runtime!, turnId: 'next', liveSettings: true });
  await vi.advanceTimersByTimeAsync(1000);
  requestLiveModelSwitch(dir, ds, request);
  await vi.advanceTimersByTimeAsync(3000);
  expect(ds.worker.send).not.toHaveBeenCalled();
});

it('长工具超过一分钟仍只排一次，恢复后同一轮不重发，回执确认后等队列稳定空闲再升级', async () => {
  vi.useFakeTimers();
  vi.mocked(requestSessionModelCardRefresh).mockClear();
  const ds = daemon();
  ds.worker.send.mockImplementation((_message: unknown, ack?: () => void) => ack?.());
  const target = { ...after, effort: 'ultra', routingMode: 'fixed' as const };
  const request = writeSessionModel(dir, id, target);
  requestLiveModelSwitch(dir, ds, request);
  await vi.advanceTimersByTimeAsync(120_000);
  requestLiveModelSwitch(dir, ds, request);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ds.worker.send).toHaveBeenCalledTimes(1);
  expect(state().runtime?.selection).toEqual(before);
  ds.worker.killed = true;
  const restored = daemon();
  requestLiveModelSwitch(dir, restored, request);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(restored.worker.send).not.toHaveBeenCalled();
  writeSessionModelRuntime(dir, { ...state().runtime!, revision: request.revision, selection: target, turnId: 'resumed' });
  await vi.advanceTimersByTimeAsync(16_000);
  expect(requestSessionModelCardRefresh).toHaveBeenCalledExactlyOnceWith(app, id);
  writeSessionModelRuntime(dir, { ...state().runtime!, phase: 'completed' });
  await vi.advanceTimersByTimeAsync(1_000);
  writeSessionModelRuntime(dir, { ...state().runtime!, phase: 'running', turnId: 'follow-up' });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(restored.worker.send).not.toHaveBeenCalled();
  writeSessionModelRuntime(dir, { ...state().runtime!, phase: 'completed' });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(restored.worker.send).toHaveBeenCalledExactlyOnceWith({ type: 'reload_app_runner_when_idle' });
});

it('派发失败后可以重试，旧轮次的记录不阻止新轮次接续', async () => {
  vi.useFakeTimers();
  const ds = daemon();
  ds.worker.send.mockImplementationOnce((_msg: unknown, ack: (e: Error) => void) => ack(new Error('ipc')))
    .mockImplementation((_msg: unknown, ack: () => void) => ack());
  const request = writeSessionModel(dir, id, after);
  for (const turnId of ['turn', 'turn', 'new-turn']) {
    writeSessionModelRuntime(dir, { ...state().runtime!, turnId });
    requestLiveModelSwitch(dir, ds, request);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(ds.worker.send).toHaveBeenCalledTimes(3);
});

it('只改 Fast 后老运行器补齐 fixed 时按新版本回执刷新一次，接续期间不提前结束', async () => {
  vi.useFakeTimers();
  vi.mocked(requestSessionModelCardRefresh).mockClear();
  const ds = daemon(), fast = { ...before, serviceTier: 'priority' };
  const first = writeSessionModel(dir, id, fast);
  requestLiveModelSwitch(dir, ds, first);
  await vi.advanceTimersByTimeAsync(900);
  const canonical = writeSessionModel(dir, id, { ...fast, routingMode: 'fixed' });
  expect(canonical.revision).not.toBe(first.revision);
  writeSessionModelRuntime(dir, { ...state().runtime!, phase: 'completed' });
  await vi.advanceTimersByTimeAsync(500);
  expect(requestSessionModelCardRefresh).not.toHaveBeenCalled();
  writeSessionModelRuntime(dir, { ...state().runtime!, phase: 'running', turnId: 'next',
    revision: canonical.revision, selection: { ...fast, routingMode: 'fixed' } });
  await vi.advanceTimersByTimeAsync(5000);
  expect(requestSessionModelCardRefresh).toHaveBeenCalledExactlyOnceWith(app, id);
  expect(ds.worker.send).toHaveBeenCalledTimes(1);
});
