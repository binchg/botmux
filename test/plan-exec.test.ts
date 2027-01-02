/** 模拟同席位、真实 Git 的规划与验收边界，单测不触发任何计费。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import { codexTopicCard } from '../src/im/lark/codex-topic-start.js';
import { selectedKey } from '../src/im/lark/topic-pair-menu.js';
import { compactAccountModel, selectionSummary } from '../src/services/company-traex.js';
import { pairedCommand } from '../src/im/lark/topic-pair-switch.js';
import { validateModelSelection } from '../src/services/session-model-selection.js';
import { readSessionModel, writeSessionModel } from '../src/services/session-model-store.js';
import { arkChoices, arkKey, verifyArkChoice } from '../src/services/ark-codex-menu.js';
import { planExecKey, planExecLabel, planExecCommand, planExecOption, planner, worker } from '../src/services/plan-exec-mode.js';
import { handlePlanInput } from '../src/services/plan-exec-input.js';
import { planEvidence, safePlanPath } from '../src/services/plan-exec-evidence.js';
import { coordinatePlan, type PlanPass } from '../src/services/plan-exec-run.js';
import { openSol } from '../src/services/plan-exec-sol.js';
import { PlanMeter } from '../src/services/plan-exec-usage.js';
import type { SingleTurnContext } from '../src/services/app-runner-turn.js';

vi.mock('../src/services/plan-exec-sol.js', () => ({ openSol: vi.fn() }));
vi.mock('../src/services/ark-codex-menu.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/ark-codex-menu.js')>(), verifyArkChoice: vi.fn(),
}));

const rows = [planner, worker].map((s, i) => ({ id: s.model, selectable: true,
  reasoningLevels: ['max', s.effort], displayFactor: i ? '0.6x' : '7.0x' }));
const ark = arkChoices(rows, rows.map(row => row.id));
const models = [...ark, ...planExecOption(ark)];
const combo = validateModelSelection({ model: planExecKey }, models);
const originalDir = config.session.dataDir;
const id = 'plan-exec-test';
let dir: string, cwd: string;
const write = (name: string, text: string) => writeFileSync(join(cwd, name), text);
const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd });
beforeEach(() => {
  dir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'plan-exec-'));
  cwd = join(dir, 'repo');
  mkdirSync(cwd);
  git('init', '-q');
  write('math.ts', 'a - b\n');
  git('add', 'math.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', '测试基线');
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  config.session.dataDir = originalDir;
  rmSync(dir, { recursive: true, force: true });
});

it('两款 Ark 型号与档位齐备才有唯一的固定组合，不拿同名原生型号凑数', () => {
  expect(planExecOption(ark)).toHaveLength(1);
  expect(combo).toMatchObject(worker);
  expect(planExecOption(ark.filter(m => m.model !== planner.model))).toEqual([]);
  expect(planExecOption(ark.map(m => m.model === planner.model ? { ...m, executor: 'codex-app' } : m))).toEqual([]);
  expect(planExecOption(ark.map(m => m.model === worker.model ? { ...m, supportedReasoningEfforts: [] } : m))).toEqual([]);
  for (const option of [{ effort: 'max' }, { serviceTier: 'priority' }, { routingMode: 'adaptive' }]) {
    expect(() => validateModelSelection({ model: planExecKey, ...option }, models)).toThrow();
  }
});
it('同型号同档位进出组合都独立生效，首卡和配对菜单保留组合键及两项倍率', () => {
  const plain = validateModelSelection({ model: arkKey(worker.model), effort: 'low' }, models);
  const first = writeSessionModel(dir, id, plain);
  const second = writeSessionModel(dir, id, combo);
  expect(second.revision).not.toBe(first.revision);
  expect(selectedKey(second)).toBe(planExecKey);
  const session = { sessionId: id, rootMessageId: 'root', pendingRepoSelection: { codexStart: { deadline: Date.now() + 30000 } } };
  const card = JSON.stringify(codexTopicCard({ session, larkAppId: 'cli_test' } as any, models));
  expect(card).toContain('"initial_option":"ark:plan-exec"');
  expect(card).toContain(planExecLabel + ' 7× / 0.6×');
  expect(planExecLabel).toBe('Cx Ark · 6.2s H × DS L');
  expect(selectionSummary(combo)).toBe(planExecLabel);
  expect(compactAccountModel(combo)).toBe(planExecLabel);
  expect(compactAccountModel(combo, true, models)).toBe(planExecLabel);
  expect(card).not.toMatch(/推理强度|Fast/);
  expect(writeSessionModel(dir, id, plain).revision).not.toBe(second.revision);
  expect(selectedKey(readSessionModel(dir, id)!)).toBe(arkKey(worker.model));
});
it('只识别用户正文开头的一次性命令，保留附件和引用，缺少需求不启动', () => {
  const command = (text: string) => pairedCommand({ type: 'text', body: JSON.stringify({ text }) });
  expect(command('切换到强弱协同')).toEqual({ field: 'model', value: planExecKey });
  expect(command('切换到 Cx Ark 强弱协同')).toEqual(command('切换到强弱协同'));
  expect(command('切换到强弱协同？')).toBeUndefined();
  expect(command('切换到强弱协同，修复计算')).toBeUndefined();
  expect(planExecCommand('<user_message>/plan-exec\n修复</user_message>\n附件')).toBe('<user_message>修复</user_message>\n附件');
  expect(planExecCommand('说明 /plan-exec')).toBeUndefined();
  expect(planExecCommand('/plan-exec-noop')).toBeUndefined();
  expect(planExecCommand('/plan-exec')).toBe('');
});
it('只审本次差异，已提交、工作区及新增源码可见，过滤凭据并披露截断', () => {
  write('old.ts', 'unrelated');
  const evidence = planEvidence(cwd, '修改 math.ts');
  expect(evidence.context).not.toContain('unrelated');
  write('math.ts', 'a + b\n');
  git('commit', '-qam', '修复加法');
  write('new.test.ts', 'assert(1 + 2 === 3)');
  write('credentials.json', 'never include');
  const diff = evidence.review();
  expect(diff.text).toContain('+a + b');
  expect(diff.text).toContain('assert(');
  expect(diff.text).not.toMatch(/unrelated|never include/);
  expect(diff.incomplete).toBe(true);
  expect(safePlanPath('/outside.ts')).toBe(false);
  expect(safePlanPath('../outside.ts')).toBe(false);
  write('large.ts', '大'.repeat(40000));
  expect(Buffer.byteLength(evidence.review().text)).toBeLessThanOrEqual(32770);
});

function fixture(verdict: string) {
  const ask = vi.fn().mockResolvedValueOnce('计划'.repeat(700)).mockResolvedValueOnce(verdict);
  const close = vi.fn().mockResolvedValue(true);
  vi.mocked(openSol).mockResolvedValue({ thread: 'strong', connected: true, meter: new PlanMeter(), ask, close });
  const emitMarker = vi.fn(), requestAbort = new AbortController();
  const ctx = { args: { sessionId: id, cwd }, threadId: 'weak', emitMarker, requestAbort } as unknown as SingleTurnContext;
  const run = vi.fn(async (_prompt: string, pass: PlanPass) => {
    write('math.ts', 'a + b\n');
    pass.report = '已通过两项测试';
    return { startedAtMs: 1, turnId: 'exec' };
  });
  const finals = () => emitMarker.mock.calls.filter(([name]) => name === 'final').map(([, data]) => data.content);
  return { ctx, ask, close, run, finals, requestAbort };
}
it('单次协同复用同一个 Sol，通过后只给一个最终回复且不改原有选择', async () => {
  const original = writeSessionModel(dir, id, { ...planner, executor: 'codex-app' });
  const f = fixture('<PLAN_EXECUTE_DONE/>\n通过');
  await coordinatePlan(f.ctx, '修复', original, f.run);
  expect(verifyArkChoice).toHaveBeenCalledWith(expect.objectContaining(worker));
  expect(f.run).toHaveBeenCalledOnce();
  expect(f.run.mock.calls[0][0].split('<plan>\n')[1].split('\n</plan>')[0]).toHaveLength(1200);
  expect(f.run.mock.calls[0][1].request).toMatchObject(worker);
  expect(openSol).toHaveBeenCalledOnce();
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.ask.mock.calls[1][0]).toContain('+a + b');
  expect(f.ask.mock.calls[1][0]).toContain('用户需求\n修复');
  expect(f.ask.mock.calls[1][0]).not.toContain('计划'.repeat(20));
  expect(f.ask.mock.calls[1][0]).toContain('已通过两项测试');
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.finals()).toEqual(['已通过两项测试']);
  expect(readSessionModel(dir, id)).toEqual(original);
  expect(readdirSync(cwd).sort()).toEqual(['.git', 'math.ts']);
});
it('拒绝时限定五项意见，只交还原执行线程一次，不循环复审', async () => {
  const f = fixture('a\nb\nc\nd\ne\nignored');
  const original = writeSessionModel(dir, id, combo);
  await coordinatePlan(f.ctx, '修复', original, f.run);
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(f.run.mock.calls[1][0]).not.toContain('ignored');
  expect(f.run.mock.calls[1][1].request).toBe(original);
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.finals()).toEqual([expect.stringContaining('未再次')]);
});
it('公开阶段进展独立进入终审，只读修正保持最后两行且不重复进展', async () => {
  const f = fixture('请修正加法');
  f.run.mockImplementation(async (_prompt, pass) => {
    pass.usedTools = pass.onlyReads = true;
    if (!pass.progress.length) pass.progress.push('已核对第一批。');
    pass.report = '核对完成\n结果为 42';
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '先报进度，最终只回复两行', writeSessionModel(dir, id, combo), f.run);
  const [progress, report] = f.ask.mock.calls[1][0].split('<report>');
  expect(progress).toContain('已核对第一批。');
  expect(report).not.toContain('已核对第一批。');
  expect(f.finals()).toEqual(['核对完成\n结果为 42']);
});
it('无工具问答的执行报告只有进度时由终审补齐答案，不能用规划冒充已交付', async () => {
  const f = fixture('<PLAN_EXECUTE_ANSWER/>\n42');
  f.run.mockImplementationOnce(async (_prompt, pass) => {
    pass.report = '已核对算式。';
    pass.usedTools = false;
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '只给出 27 加 15 的数字结果', writeSessionModel(dir, id, combo), f.run);
  expect(f.ask.mock.calls[1][0]).toContain('只给出 27 加 15 的数字结果');
  expect(f.run).toHaveBeenCalledOnce();
  expect(f.finals()).toEqual(['42']);
});

it('工具任务只向终审提供点名文件的读取回执，不允许改写执行结论', async () => {
  const f = fixture('<PLAN_EXECUTE_DONE/>');
  f.run.mockImplementationOnce(async (_prompt, pass) => {
    pass.usedTools = true;
    pass.confirmedReads = new Set(['math.txt', 'unrelated.txt']);
    pass.report = 'math.txt 27 + 15 = 42';
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '读取 math.txt 计算答案', writeSessionModel(dir, id, combo), f.run);
  expect(f.ask.mock.calls[1][0]).toContain('用户点名的下列文件读取成功：math.txt');
  expect(f.ask.mock.calls[1][0]).not.toMatch(/unrelated.txt|PLAN_EXECUTE_ANSWER/);
  expect(f.finals()).toEqual(['math.txt 27 + 15 = 42']);
});

it.each([true, false])('已有不可审文件不干扰纯读取，可能写入时仍提示不完整，纯读=%s', async onlyReads => {
  write('private.log', 'unrelated');
  const f = fixture('<PLAN_EXECUTE_DONE/>');
  f.run.mockImplementationOnce(async (_prompt, pass) => {
    Object.assign(pass, { usedTools: true, onlyReads, report: '原话题自测\n版本\n结果', confirmedReads: new Set(['math.ts']) });
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '核对 math.ts', writeSessionModel(dir, id, combo), f.run);
  if (onlyReads) expect(f.finals()).toEqual(['原话题自测\n版本\n结果']);
  else expect(f.finals()[0]).toContain('部分文件未审');
});

it('规划静默两分钟也不发送心跳、阶段或重复结论', async () => {
  vi.useFakeTimers();
  const f = fixture('');
  f.ask.mockReset().mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve('计划'), 120000)))
    .mockResolvedValueOnce('<PLAN_EXECUTE_DONE/>');
  const job = coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  await vi.advanceTimersByTimeAsync(120000);
  await job;
  expect(f.ctx.emitMarker.mock.calls.map(([kind]) => kind)).toEqual(['user', 'final']);
  expect(f.finals()).toEqual(['已通过两项测试']);
});

it('规划时补充和终审时追问交给原执行线程，只发最新的一个结论', async () => {
  const f = fixture('');
  const route = (text: string) => handlePlanInput(f.requestAbort.signal, text, null, vi.fn(), vi.fn(), vi.fn());
  f.ask.mockReset().mockImplementationOnce(async () => {
    expect(route('再验负数')).toBe(true);
    return '计划';
  }).mockImplementationOnce(async () => {
    expect(route('请只回复结果')).toBe(true);
    return '旧要求已过期';
  }).mockResolvedValueOnce('<PLAN_EXECUTE_DONE/>');
  f.run.mockImplementationOnce(async (_input, pass) => {
    pass.report = '旧报告';
    return { startedAtMs: 1, turnId: 'first' };
  });
  await coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  expect(f.run.mock.calls[0][0]).toContain('再验负数');
  expect(f.run.mock.calls[1][0]).toContain('请只回复结果');
  expect(f.ask.mock.calls[2][0]).toContain('再验负数');
  expect(f.finals()).toEqual(['已通过两项测试']);
  expect(route('新的要求')).toBe(false);
});

it('执行时追问使用原轮次，暂停立即中止，不把暂停当下一条任务', async () => {
  const f = fixture('不应复核');
  const abort = vi.fn(async () => f.requestAbort.abort()), steer = vi.fn(), notice = vi.fn();
  const turn = { modelRuntime: { selection: worker } } as any;
  const route = (text: string) => handlePlanInput(f.requestAbort.signal, text, turn, abort, steer, notice);
  f.run.mockImplementationOnce(async (_input, pass) => {
    expect(route('卡住了')).toBe(true);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('执行'));
    expect(route('暂停后如何恢复？')).toBe(true);
    expect(steer).toHaveBeenCalledWith('暂停后如何恢复？');
    expect(route('<user_message>暂停</user_message>')).toBe(true);
    pass.stopped = true;
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  expect(f.run).toHaveBeenCalledOnce();
  expect(abort).toHaveBeenCalledOnce();
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.finals()).toEqual([expect.stringContaining('已暂停')]);
});
it.each(['取消', '切换', '换线程', '断线'])('%s 后不重复执行或伪报通过', async cause => {
  const f = fixture('');
  f.ask.mockReset().mockResolvedValueOnce('计划').mockImplementationOnce(async () => {
    if (cause === '取消') f.requestAbort.abort();
    if (cause === '切换') writeSessionModel(dir, id, planner);
    if (cause === '换线程') Object.assign(f.ctx, { threadId: 'changed' });
    if (cause === '断线') throw new Error('offline');
    return '需要修补';
  });
  await coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  expect(f.run).toHaveBeenCalledOnce();
  expect(f.finals()).toEqual([expect.stringContaining(cause === '取消' ? '已暂停' : '未通过完整终审')]);
  expect(f.close).toHaveBeenCalledOnce();
});
it('准入失败不启动任何线程或回退账户', async () => {
  const f = fixture('');
  vi.mocked(verifyArkChoice).mockRejectedValue(new Error('seat'));
  await coordinatePlan(f.ctx, '修复', undefined, f.run);
  expect(openSol).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.finals()).toEqual([expect.stringContaining('刷新模型菜单。本次任务尚未启动')]);
});
it.each([['Sol 请求超时', '请求超时'], ['private backend trace', '未收到完成确认']])('规划失败只展示安全的原因与操作提示 %s', async (error, reason) => {
  const f = fixture('');
  f.ask.mockReset().mockRejectedValueOnce(new Error(error));
  await coordinatePlan(f.ctx, '测试', writeSessionModel(dir, id, combo), f.run);
  expect(f.run).not.toHaveBeenCalled();
  expect(f.finals()).toEqual([expect.stringContaining(reason + '。尚未开始执行，可重试')]);
  expect(f.finals()[0]).not.toContain('private backend trace');
});
