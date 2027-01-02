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
import { planEvidence, safePlanPath } from '../src/services/plan-exec-evidence.js';
import { coordinatePlan, type PlanPass } from '../src/services/plan-exec-run.js';
import { openSol } from '../src/services/plan-exec-sol.js';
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
  expect(planExecLabel).toBe('Cx Ark · 6.2s H × DS1214 L');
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
  let onSolProgress: ((text: string) => void) | undefined;
  vi.mocked(openSol).mockImplementation(async (_args, _signal, onProgress) => {
    onSolProgress = onProgress;
    return { thread: 'strong', ask, close };
  });
  const emitMarker = vi.fn(), requestAbort = new AbortController();
  const ctx = { args: { sessionId: id, cwd }, threadId: 'weak', emitMarker, requestAbort } as unknown as SingleTurnContext;
  const run = vi.fn(async (_prompt: string, pass: PlanPass) => {
    write('math.ts', 'a + b\n');
    pass.report = '已通过两项测试';
    return { startedAtMs: 1, turnId: 'exec' };
  });
  const finals = () => emitMarker.mock.calls.filter(([name]) => name === 'final').map(([, data]) => data.content);
  return { ctx, ask, close, run, finals, requestAbort, solProgress: (text: string) => onSolProgress?.(text) };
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
  expect(f.ask.mock.calls[1][0]).toContain('已通过两项测试');
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.finals()).toEqual(['已通过两项测试\n\nSol 终审通过。']);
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
it('两个模型各自输出公开进展，过滤不安全内容且不改变最终结论', async () => {
  const f = fixture('');
  f.ask.mockReset().mockImplementationOnce(async () => {
    f.solProgress('正在只读检查入口。');
    f.solProgress('包含 `code` 和 token=secret 的进展');
    return '计划';
  }).mockResolvedValueOnce('<PLAN_EXECUTE_DONE/>\n通过');
  const original = writeSessionModel(dir, id, combo);
  await coordinatePlan(f.ctx, '修复', original, f.run);
  const progress = f.ctx.emitMarker.mock.calls.filter(([kind]) => kind === 'progress').map(([, data]) => data.content as string);
  expect(progress).toContain('Cx Ark · Sol High · 正在只读检查入口。');
  expect(progress.some(content => content.includes('code'))).toBe(false);
  expect(progress.some(content => content.includes('token=secret'))).toBe(false);
  expect(progress.some(content => content.includes('1/3 · Sol High 只读规划'))).toBe(true);
  expect(progress.some(content => content.includes('Sol High 只读规划完成，交给 DeepSeek 1214 Low 执行'))).toBe(true);
  expect(progress.some(content => content.includes('2/3 · DeepSeek 1214 Low 执行与验证'))).toBe(true);
  expect(progress.some(content => content.includes('Sol High 终审通过'))).toBe(true);
  expect(f.run.mock.calls[0][0]).toContain('用 commentary');
  expect(f.finals()).toEqual(['已通过两项测试\n\nSol 终审通过。']);
});
it('Sol 与 DeepSeek 的公开进展都先于最终结论送达', async () => {
  const f = fixture('');
  f.ask.mockReset().mockImplementationOnce(async () => {
    f.solProgress('正在只读检查入口。');
    return '计划';
  }).mockResolvedValueOnce('<PLAN_EXECUTE_DONE/>\n通过');
  f.run.mockImplementationOnce(async (_prompt, pass) => {
    pass.onProgress?.();
    f.ctx.emitMarker('progress', { content: 'Cx Ark · DeepSeek 1214 Low · 正在修改 math.ts。',
      turnId: 'exec', startedAtMs: 1, updatedAtMs: Date.now(), complete: true });
    write('math.ts', 'a + b\n');
    pass.report = '已通过两项测试';
    return { startedAtMs: 1, turnId: 'exec' };
  });
  await coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  const calls = f.ctx.emitMarker.mock.calls;
  const solAt = calls.findIndex(([kind, data]) => kind === 'progress' && String(data.content).includes('Sol High · 正在只读检查入口'));
  const workerAt = calls.findIndex(([kind, data]) => kind === 'progress' && String(data.content).includes('DeepSeek 1214 Low · 正在修改 math.ts'));
  const finalAt = calls.findIndex(([kind]) => kind === 'final');
  expect(solAt).toBeGreaterThan(-1);
  expect(workerAt).toBeGreaterThan(-1);
  expect(finalAt).toBeGreaterThan(solAt);
  expect(finalAt).toBeGreaterThan(workerAt);
  expect(f.finals()).toEqual(['已通过两项测试\n\nSol 终审通过。']);
});
it('模型长时间静默时每 30 秒发送已确认状态，不编造步骤', async () => {
  vi.useFakeTimers();
  const f = fixture('');
  let releasePlan: (value: string) => void = () => {};
  const planGate = new Promise<string>(resolve => { releasePlan = resolve; });
  f.ask.mockReset().mockReturnValueOnce(planGate).mockResolvedValueOnce('<PLAN_EXECUTE_DONE/>\n通过');
  const pending = coordinatePlan(f.ctx, '修复', writeSessionModel(dir, id, combo), f.run);
  await vi.advanceTimersByTimeAsync(30_000);
  const beats = () => f.ctx.emitMarker.mock.calls.filter(([kind, data]) => kind === 'progress'
    && String(data.content).includes('只读规划尚无新进展'));
  expect(beats().map(([, data]) => data.content)).toContain('Cx Ark · Sol High · 只读规划尚无新进展，等待模型返回（约 1 分钟）。');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(beats()).toHaveLength(2);
  releasePlan('计划');
  await pending;
  expect(f.finals()).toEqual(['已通过两项测试\n\nSol 终审通过。']);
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
  expect(f.finals()).toEqual([expect.stringContaining('未通过完整终审')]);
  expect(f.close).toHaveBeenCalledOnce();
});
it('准入失败不启动任何线程或回退账户', async () => {
  const f = fixture('');
  vi.mocked(verifyArkChoice).mockRejectedValue(new Error('seat'));
  await coordinatePlan(f.ctx, '修复', undefined, f.run);
  expect(openSol).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.finals()).toEqual([expect.stringContaining('未自动切换套餐')]);
});
