/** 覆盖运行器内复用、重启接续和隔离失败。所有模型请求由内存桩接收。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { verifyArkChoice } from '../src/services/ark-codex-menu.js';
import type { SingleTurnContext } from '../src/services/app-runner-turn.js';
import { createModelAppClient } from '../src/services/model-executor.js';
import { planEvidence } from '../src/services/plan-exec-evidence.js';
import { planner, worker } from '../src/services/plan-exec-mode.js';
import { releasePlan } from '../src/services/plan-exec-pair.js';
import { coordinatePlan, type PlanPass } from '../src/services/plan-exec-run.js';
import { readPlanThreadPair, readPlanUsage, writeSessionModel } from '../src/services/session-model-store.js';

vi.mock('../src/services/ark-codex-menu.js', () => ({ verifyArkChoice: vi.fn() }));
vi.mock('../src/services/model-executor.js', () => ({ createModelAppClient: vi.fn() }));
vi.mock('../src/services/plan-exec-evidence.js', () => ({ planEvidence: vi.fn() }));

const originalDir = config.session.dataDir;
const sid = randomUUID();
let dir: string, ctx: SingleTurnContext, clients: ReturnType<typeof fakeSol>[];
let isolated: boolean, snapshot: string;
const emit = vi.fn();
const history = vi.fn();
const run = vi.fn(async (_prompt: string, pass: PlanPass) => {
  pass.onThread?.(ctx.threadId!);
  pass.usedTools = false;
  pass.report = '执行结论';
  return { startedAtMs: 1, turnId: randomUUID() };
});
function fakeSol() {
  const id = randomUUID(), prompts: string[] = [];
  let notify: (v: any) => void, onClose: () => void;
  const client = {
    connected: true, id, prompts,
    initialize: vi.fn(async () => {}), onRequest: vi.fn(),
    onNotification: (f: typeof notify) => { notify = f; },
    onClose: (f: typeof onClose) => { onClose = f; },
    close: vi.fn(() => { client.connected = false; onClose?.(); }),
    closeAndWait: vi.fn(async () => { client.close(); return true; }),
    request: vi.fn(async (method: string, params: any) => {
      if (method === 'thread/start') return {
        thread: { id, ephemeral: true }, isolatedDynamicTools: isolated, model: planner.model,
        modelProvider: 'ark-agent-plan', sandbox: { type: 'readOnly' },
      };
      expect(method).toBe('turn/start');
      expect(params.threadId).toBe(id);
      const text = params.input[0].text;
      prompts.push(text);
      const turn = { id: randomUUID(), status: 'completed' };
      const item = { type: 'agentMessage', text: text.includes('<report>') ? '<PLAN_EXECUTE_DONE/>' : '只读清单' };
      const n = prompts.length;
      const total = { inputTokens: 100 * n, cachedInputTokens: 60 * n, cacheWriteInputTokens: 10 * n, outputTokens: 5 * n };
      notify({ method: 'turn/started', params: { threadId: id, turn } });
      const usage = (threadId: string, turnId: string, value: typeof total) =>
        notify({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: value } } });
      usage(randomUUID(), turn.id, { ...total, inputTokens: 999999 });
      usage(id, randomUUID(), { ...total, inputTokens: 999999 });
      usage(id, turn.id, total);
      usage(id, turn.id, total);
      notify({ method: 'item/completed', params: { threadId: id, turn, item } });
      notify({ method: 'turn/completed', params: { threadId: id, turn } });
    }),
  };
  return client;
}
function turn(fixed = true) {
  ctx.requestAbort = new AbortController();
  const original = fixed ? writeSessionModel(dir, ctx.args.sessionId, worker) : undefined;
  return coordinatePlan(ctx, '只问这一次', original, run);
}
beforeEach(() => {
  vi.stubEnv('BOTMUX_LARK_APP_ID', 'fixture');
  dir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'plan-pair-'));
  clients = [];
  ctx = { args: { cwd: dir, sessionId: sid, locale: 'zh' }, threadId: randomUUID(), activeExecutor: worker.executor,
    client: { request: history }, emitMarker: emit } as unknown as SingleTurnContext;
  isolated = true;
  snapshot = '测试文件片段';
  vi.mocked(verifyArkChoice).mockResolvedValue('席位一');
  vi.mocked(planEvidence).mockImplementation(() => ({
    context: snapshot, review: () => ({ text: '', incomplete: false, files: 0 }),
  }));
  vi.mocked(createModelAppClient).mockImplementation(() => {
    const client = fakeSol();
    clients.push(client);
    return client as unknown as ReturnType<typeof createModelAppClient>;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  releasePlan(ctx);
  vi.clearAllMocks();
  config.session.dataDir = originalDir;
  rmSync(dir, { recursive: true, force: true });
});

it('连续三轮只启动一个无工具 Sol，每轮一次规划一次终审，变更的线索重新发送', async () => {
  await turn();
  const first = readPlanThreadPair(dir, sid)!;
  ctx.requestAbort!.abort();
  await turn();
  snapshot = '新文件片段';
  await turn();
  expect(clients).toHaveLength(1);
  expect(clients[0].request.mock.calls[0][1]).toMatchObject({
    ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [], sandbox: 'read-only',
  });
  expect(clients[0].prompts).toHaveLength(6);
  expect(readPlanUsage(dir, sid, 'fixture', ctx.threadId!)).toMatchObject({
    total: { input: 600, cached: 360, created: 60, output: 30 }, incomplete: false, pending: false,
  });
  expect(readPlanUsage(dir, sid, 'other', ctx.threadId!)).toBeUndefined();
  expect(readPlanUsage(dir, sid, 'fixture', randomUUID())).toBeUndefined();
  expect(clients[0].prompts[0]).toContain('测试文件片段');
  expect(clients[0].prompts[2]).not.toContain('测试文件片段');
  expect(clients[0].prompts[4]).toContain('新文件片段');
  expect(history).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(3);
  expect(emit.mock.calls.filter(([name]) => name === 'final')).toHaveLength(3);
  const latest = readPlanThreadPair(dir, sid);
  expect(latest).toMatchObject({ execThreadId: ctx.threadId, planThreadId: first.planThreadId, continuity: 'live' });
  expect(JSON.stringify(latest)).not.toMatch(/测试文件|执行结论|席位一|清单|只问/);
  releasePlan(ctx);
  expect(clients[0].close).toHaveBeenCalledOnce();
});

it.each(['话题', '工作目录', '席位', '选模版本', '执行线程'])('%s变化不复用旧 Sol 或读取旧摘录', async key => {
  await turn();
  if (key === '话题') ctx.args.sessionId = randomUUID();
  if (key === '工作目录') mkdirSync(ctx.args.cwd = join(dir, 'next'));
  if (key === '席位') vi.mocked(verifyArkChoice).mockResolvedValue('席位二');
  if (key === '选模版本') writeSessionModel(dir, sid, planner);
  if (key === '执行线程') ctx.threadId = randomUUID();
  await turn();
  expect(clients).toHaveLength(2);
  expect(clients[0].close).toHaveBeenCalledOnce();
  expect(history).not.toHaveBeenCalled();
  expect(readPlanThreadPair(dir, ctx.args.sessionId)?.continuity).toBe('new');
});

it.each([true, false])('重启只交接最后一个已确认轮次的公开问答，轮次匹配 %s', async matches => {
  await turn();
  const prior = readPlanThreadPair(dir, sid)!;
  releasePlan(ctx);
  ctx = { ...ctx };
  history.mockResolvedValueOnce({ data: [{ id: matches ? prior.turnId : randomUUID(), status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: '<user_message>基准数</user_message>内部计划' }] },
    { type: 'userMessage', content: [{ type: 'text', text: '<user_message>未闭合' }] },
    { type: 'agentMessage', phase: 'commentary', text: '草稿' },
    { type: 'agentMessage', channel: 'analysis', phase: 'final_answer', text: '不可见内容' },
    { type: 'commandExecution', text: '终端' },
    { type: 'agentMessage', phase: 'final_answer', text: '历史答复' },
  ] }] });
  await turn();
  expect(history).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ threadId: ctx.threadId, limit: 1 }), 3000);
  const text = clients[1].prompts[0];
  expect(text.includes('基准数')).toBe(matches);
  expect(text.includes('历史答复')).toBe(matches);
  expect(text).not.toMatch(/内部计划|草稿|终端|未闭合|不可见内容/);
  expect(readPlanThreadPair(dir, sid)?.continuity).toBe(matches ? 'handoff' : 'new');
  expect(readPlanUsage(dir, sid, 'fixture', ctx.threadId!)).toMatchObject({
    total: { input: 400, output: 20 }, current: { input: 200, output: 10 }, incomplete: false,
  });
});

it.each([false, true])('重连时并行启动 Sol 和读取 DS，交接前不发起规划，期间切换执行线程 %s', async changed => {
  await turn();
  const prior = readPlanThreadPair(dir, sid)!;
  releasePlan(ctx);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  history.mockImplementationOnce(async () => {
    await pending;
    return { data: [{ id: prior.turnId, status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: '前轮答复' },
    ] }] };
  });
  const next = turn();
  try {
    await vi.waitFor(() => expect(clients[1]?.request).toHaveBeenCalledWith('thread/start', expect.anything(), 12000));
    expect(history).toHaveBeenCalledOnce();
    expect(clients[1].prompts).toHaveLength(0);
    expect(run).toHaveBeenCalledOnce();
    if (changed) ctx.threadId = randomUUID();
  } finally {
    finish();
    await next;
  }
  if (changed) {
    expect(clients[1].prompts).toHaveLength(0);
    expect(clients[1].close).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  } else {
    expect(clients[1].prompts[0]).toContain('前轮答复');
    expect(run).toHaveBeenCalledTimes(2);
  }
});

it('单次命令结束即关闭 Sol，不建立话题绑定', async () => {
  await turn(false);
  await turn(false);
  expect(clients).toHaveLength(2);
  for (const client of clients) expect(client.close).toHaveBeenCalledOnce();
  expect(readPlanThreadPair(dir, sid)).toBeUndefined();
});
it('协同执行遇到空回包只在 DS 线程续接，不重新规划或重放任务', async () => {
  run.mockImplementationOnce(async () => ({ startedAtMs: 1, turnId: randomUUID(), stallRecovery: true, emptyRecovery: true }));
  await turn();
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1][0]).toContain('未返回答复');
  expect(run.mock.calls[1][0]).not.toContain('只问这一次');
  expect(clients[0].prompts).toHaveLength(2);
  expect(emit.mock.calls.filter(([kind]) => kind === 'final')).toHaveLength(1);
});
it('原生服务未确认无工具隔离时拒绝启动执行模型', async () => {
  isolated = false;
  await turn();
  expect(run).not.toHaveBeenCalled();
  expect(clients[0].close).toHaveBeenCalledOnce();
  expect(readPlanThreadPair(dir, sid)).toBeUndefined();
});
it('复用后执行中取消释放原连接，下一轮不沿用半截规划', async () => {
  await turn();
  run.mockImplementationOnce(async () => {
    ctx.requestAbort!.abort();
    throw new Error('取消');
  });
  await turn();
  expect(clients[0].close).toHaveBeenCalledOnce();
  await turn();
  expect(clients).toHaveLength(2);
});
