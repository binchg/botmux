/** 执行器切换事务：目标初始化成功才替换进程，并保留最近可见消息与 Hook 策略。 */
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { invalidateGlobalConfigCache, readGlobalConfig } from '../global-config.js';
import { verifyArkChoice } from './ark-codex-menu.js';
import { checkAccountChoice, dualAccount, runnerInstructions } from './company-traex.js';
import type { AppServerClient } from './app-runner-client.js';
import type { Args } from './app-runner-types.js';
import { executorHandoff } from './session-executor-handoff.js';
import { localExecutorHandoff } from './executor-handoff-tail.js';
import { agentPlanShell, isAgentPlanExecutor, isAgentPlanRouteExecutor, stableAgentPlanRoot } from './agent-plan-provider.js';
import { compactPlanHandoff, planReturnThread, rememberPlanThread, savePlanHandoff } from './agent-plan-context.js';
import { createModelAppClient, type ModelExecutor } from './model-executor.js';
import { writeSessionExecutor, type SessionModelRequest } from './session-model-store.js';

export interface ExecutorSnapshot {
  client: AppServerClient; executor: ModelExecutor; hookTrust: 'always' | 'review';
  threadId?: string; handoff: string; defaults?: Record<string, any>;
}
/** 初始化和读取旧历史均有期限；失败关闭候选，旧线程和已保存选择保持可回读。 */
export async function switchAppExecutor(options: {
  args: Args; dataDir: string; current: ExecutorSnapshot; requested?: SessionModelRequest;
  instructions: () => string; activate: (state: ExecutorSnapshot) => void;
}): Promise<void> {
  const { current, requested, args } = options;
  const split = dualAccount();
  checkAccountChoice(requested);
  const target = requested?.executor ?? current.executor;
  if (split && target === 'agent-plan-codex') {
    if (!requested || requested.executor !== target) throw new Error('ark_selection_required');
    await verifyArkChoice(requested);
  }
  invalidateGlobalConfigCache();
  const hookTrust = readGlobalConfig().hookTrust ?? requested?.hookTrust ?? current.hookTrust;
  if (target === current.executor && hookTrust === current.hookTrust && current.client.connected) return;
  const changing = target !== current.executor;
  const stableRoot = changing && isAgentPlanRouteExecutor(current.executor) && isAgentPlanRouteExecutor(target) ? stableAgentPlanRoot() : undefined;
  const bounded = async <T,>(promise: Promise<T>, stage: string, timeout = 15000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`executor_switch_timeout:${stage}`)), timeout);
    })]); } finally { if (timer) clearTimeout(timer); }
  };
  // 个人和公司账户只保存各自的线程索引，不读取另一端的聊天内容。
  const threadRoot = split ? join(options.dataDir, 'account-threads', process.env.BOTMUX_LARK_APP_ID!) : stableRoot;
  if (split && threadRoot) mkdirSync(threadRoot, { recursive: true, mode: 0o700 });
  let handoff = split ? '' : current.handoff;
  if (changing && current.threadId && !split) {
    const recent = localExecutorHandoff(current.executor, current.threadId, options.dataDir, args.sessionId);
    if (recent) handoff = recent;
    else if (!handoff) {
      try {
        const previous = await bounded(current.client.request('thread/read', { threadId: current.threadId, includeTurns: true }), 'old_thread_read', 5000);
        handoff = executorHandoff(previous?.thread);
      } catch (error) {
        if (!stableRoot) throw error;
      }
    }
  }
  const memo = stableRoot ? compactPlanHandoff(handoff) : undefined;
  if (memo) handoff = memo.text;
  const candidate = createModelAppClient(target, args.cwd, args.codexBin, args.traexBin);
  try {
    await bounded(candidate.initialize(), 'initialize');
    const response = await bounded(candidate.request('config/read', { cwd: args.cwd }), 'config_read');
    const defaults = response?.config ?? {};
    if (target === 'agent-plan-codex' && defaults.model_provider !== 'ark-agent-plan') throw new Error('agent_plan_provider_mismatch');
    const model = requested?.model ?? defaults.model;
    const resumeId = changing ? planReturnThread(threadRoot, args.sessionId, target, args.cwd) : current.threadId;
    const started = await bounded(candidate.request(resumeId ? 'thread/resume' : 'thread/start', {
      ...(resumeId ? { threadId: resumeId } : {}), cwd: args.cwd, model, modelProvider: defaults.model_provider,
      ...(requested?.planExec ? { allowProviderModelFallback: false } : {}),
      approvalPolicy: 'never', sandbox: 'danger-full-access',
      config: { shell_environment_policy: target === 'agent-plan-codex' || isAgentPlanRouteExecutor(target) && stableAgentPlanRoot() ? agentPlanShell : { inherit: 'all' }, bypass_hook_trust: hookTrust === 'always' },
      ...(split && target === 'agent-plan-codex' ? {} : { serviceTier: requested?.serviceTier ?? 'default' }),
      developerInstructions: runnerInstructions(options.instructions(), target), ephemeral: false,
    }), resumeId ? 'thread_resume' : 'thread_start');
    if (resumeId && started.thread?.id !== resumeId) throw new Error('executor_thread_mismatch');
    if (requested?.planExec && (started.modelProvider !== 'ark-agent-plan' || started.model !== model)) throw new Error('executor_plan_mismatch');
    if (!started.thread?.id || (started.model && model && started.model !== model)) throw new Error('executor_model_mismatch');
    const threadId = String(started.thread.id);
    writeSessionExecutor(options.dataDir, { sessionId: args.sessionId, executor: target, threadId, handoff, hookTrust });
    if (threadRoot && (memo || split)) {
      rememberPlanThread(threadRoot, args.sessionId, current.executor, args.cwd, current.threadId);
      rememberPlanThread(threadRoot, args.sessionId, target, args.cwd, threadId);
    }
    if (stableRoot && memo) {
      savePlanHandoff(stableRoot, args.sessionId, current.executor, current.threadId, memo.messages);
    }
    options.activate({ client: candidate, executor: target, hookTrust, threadId, handoff, defaults });
    current.client.close();
  } catch (error) { candidate.close(); throw error; }
}
