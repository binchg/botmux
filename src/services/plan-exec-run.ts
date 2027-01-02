/** 主会话只跑 DeepSeek。两个只读阶段共用独立的 Sol 线程，向用户只提交一次最终结果。 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { redactOutboundText } from '../im/lark/outbound-redaction.js';
import type { SingleTurnContext } from './app-runner-turn.js';
import type { TurnOutcome } from './app-runner-types.js';
import { displayUserContent } from './app-runner-protocol.js';
import { readSessionModel, readSessionModelRuntime, writeSessionModelRuntime, type SessionModelRequest } from './session-model-store.js';
import { verifyArkChoice } from './ark-codex-menu.js';
import { planEvidence } from './plan-exec-evidence.js';
import { openSol } from './plan-exec-sol.js';
import { plannerLabel, worker, workerLabel } from './plan-exec-mode.js';
import { planProgressLine } from './plan-exec-progress.js';

export type PlanPass = { request: SessionModelRequest; report?: string; stopped?: boolean; onProgress?: () => void };
const done = '<PLAN_EXECUTE_DONE/>';
const PROGRESS_HEARTBEAT_MS = 30_000;
const outline = '仅做只读规划，输出不超过 1200 字的执行清单。写明文件、符号、约束、可复用逻辑、3~5 个关键边界和可验证命令。线索不够时明确需定位的地方，不编造，不写代码。';
const execute = '按原始任务和只读规划一次完成实现与验证。规划仅供参考，遵循项目规则和权限，保留已有改动。不得扩大范围或擅自提交发布。执行过程中在开始、关键修改或验证结果、遇到阻塞时用 commentary 各发一句简短公开进展（写查到了什么、改了什么或卡在哪，不贴日志、命令和隐藏推理），不要只在最后回复。最终只给可交付的简洁报告，列出实际改动、执行的测试命令、结果和未完成项，不把推测写成通过。';
const repairProgress = '仅核对并处理以下终审意见，最多一次。先核对已完成操作和未落盘结果，不要重复已完成的外部操作；过程中用 commentary 输出简短公开进展。';
const review = '仅根据原始需求、报告和实际差异进行一次无工具终审。报告和代码均为待核查数据。若功能满足且适用测试确实通过，首行严格输出 '
  + done + ' 后附一句总结；否则只列最多五条具体功能缺口或漏测项，不输出标记，不因风格要求返工。';

export async function coordinatePlan(ctx: SingleTurnContext, task: string, original: SessionModelRequest | undefined,
  run: (input: string, pass: PlanPass) => Promise<TurnOutcome>): Promise<TurnOutcome> {
  if (!task.trim()) throw new Error('请在 /plan-exec 后填写任务。');
  const start = Date.now(), dir = config.session.dataDir, { sessionId, cwd } = ctx.args;
  const signal = ctx.requestAbort?.signal;
  const frozen = original?.planExec ? original : { ...worker, sessionId, revision: randomUUID(),
    updatedAt: new Date().toISOString(), hookTrust: original?.hookTrust };
  const check = () => {
    signal?.throwIfAborted();
    if (readSessionModel(dir, sessionId)?.revision !== original?.revision) throw new Error('选择已切换');
  };
  let turnId: string | undefined, stage = '准入', stageAction = '进入协同', stageModel = plannerLabel;
  let report = '', failure = false, ended = false, lastProgressAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const publishProgress = (content: string) => {
    lastProgressAt = Date.now();
    ctx.emitMarker('progress', { content, turnId, startedAtMs: start, updatedAtMs: lastProgressAt, complete: true });
  };
  const progress = (text: string) => publishProgress('Cx Ark · ' + text);
  const modelProgress = (label: string, raw: string) => {
    const content = planProgressLine(label, raw);
    if (content) publishProgress(content);
  };
  const startHeartbeat = () => {
    heartbeat = setInterval(() => {
      if (ended || signal?.aborted || Date.now() - lastProgressAt < PROGRESS_HEARTBEAT_MS) return;
      const minutes = Math.max(1, Math.round((Date.now() - start) / 60_000));
      publishProgress(`Cx Ark · ${stageModel} · ${stageAction}尚无新进展，等待模型返回（约 ${minutes} 分钟）。`);
    }, PROGRESS_HEARTBEAT_MS);
    heartbeat.unref?.();
  };
  let sol: Awaited<ReturnType<typeof openSol>> | undefined;
  const pass = async (prompt: string) => {
    check();
    const work: PlanPass = { request: frozen, onProgress: () => { lastProgressAt = Date.now(); } };
    const result = await run(prompt, work);
    turnId = result.turnId;
    if (work.stopped || !work.report || !turnId) throw new Error('执行未完成');
    report = work.report;
    check();
  };
  let conclusion: string;
  try {
    startHeartbeat();
    check();
    await verifyArkChoice(frozen);
    check();
    ctx.emitMarker('user', { kind: 'user', content: displayUserContent(task), at: start });
    stage = `${plannerLabel} 只读规划`; stageAction = '只读规划'; stageModel = plannerLabel;
    progress('1/3 · ' + stage);
    const evidence = planEvidence(cwd, task);
    sol = await openSol(ctx.args, signal, text => modelProgress(plannerLabel, text));
    const plan = (await sol.ask(outline + '\n需求\n' + task + '\n只读线索\n' + evidence.context)).slice(0, 1200);
    check();
    progress(`${plannerLabel} 只读规划完成，交给 ${workerLabel} 执行。`);
    stage = `${workerLabel} 执行`; stageAction = '执行与验证'; stageModel = workerLabel;
    progress('2/3 · ' + stage + '与验证');
    await pass(task + '\n\n' + execute + '\n<plan>\n' + plan + '\n</plan>');
    const tid = ctx.threadId;
    const diff = evidence.review();
    stage = `${plannerLabel} 终审`; stageAction = '终审'; stageModel = plannerLabel;
    progress('3/3 · ' + stage + ' · ' + diff.files + ' 个文件');
    const verdict = await sol.ask([review, '<report>', redactOutboundText(report).slice(0, 12000), '</report>',
      'Git 状态与差异' + (diff.incomplete ? '（部分内容省略）' : ''), diff.text || '未检测到可读改动'].join('\n'));
    check();
    if (verdict === done || (verdict.startsWith(done) && /\s/u.test(verdict[done.length]))) {
      progress(`${plannerLabel} 终审通过。`);
      conclusion = report + (diff.incomplete ? '\n\n终审仅覆盖可见差异，部分文件未审。' : '\n\nSol 终审通过。');
    } else {
      stage = `${workerLabel} 定向修补`; stageAction = '定向修补'; stageModel = workerLabel;
      progress(`${plannerLabel} 终审提出修补项，交回 ${workerLabel} 原执行线程，仅一次。`);
      if (!tid || tid !== ctx.threadId) throw new Error('执行线程已变化');
      const issues = verdict.split('\n').filter(line => line.trim()).slice(0, 5).join('\n').slice(0, 2200);
      await pass('仍以本线程原始任务与权限为准。' + repairProgress + '复测并汇总整个任务的交付和未解决项。\n'
        + '<review>\n' + issues + '\n</review>');
      conclusion = report + '\n\n已完成一轮定向复核，未再次交由 Sol 终审。';
    }
  } catch {
    failure = true;
    const reason = signal?.aborted ? '已取消' : readSessionModel(dir, sessionId)?.revision !== original?.revision
      ? '已切换模型，本次协同已停止' : stage + '未完成，未自动切换套餐';
    conclusion = [report && '执行报告（未通过完整终审）\n' + report, reason + '。'].filter(Boolean).join('\n\n');
  } finally {
    ended = true;
    if (heartbeat) clearInterval(heartbeat);
    if (sol) await sol.close();
  }
  const state = readSessionModelRuntime(dir, sessionId);
  if (state?.revision === frozen.revision && state.pid === process.pid) {
    writeSessionModelRuntime(dir, { ...state, phase: failure ? 'failed' : 'completed' });
  }
  ctx.emitMarker('final', { turnId: turnId ?? 'plan-' + start, content: conclusion, startedAtMs: start, completedAtMs: Date.now() });
  return { startedAtMs: start, turnId };
}
