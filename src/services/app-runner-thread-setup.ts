/** 运行器启动与恢复时绑定原线程，按 app-server 实际返回值确认固定配置。 */
import { isMissingThreadRolloutError, resumeStoredAppThread } from './app-runner-thread-resume.js';
import { agentPlanShell, isAgentPlanRouteExecutor } from './agent-plan-provider.js';
import { dualAccount, runnerInstructions } from './company-traex.js';
import { prefixCodexAppThreadTitle } from './codex-app-thread-title.js';
import { writeLine } from './app-runner-protocol.js';
import type { Args, JsonObject } from './app-runner-types.js';
import type { ModelExecutor } from './model-executor.js';
import type { ModelSelection, SessionModelRequest } from './session-model-store.js';

export interface StartupBinding {
  request: SessionModelRequest;
  selection?: ModelSelection;
  revision?: string;
}

/** 仅接管同一执行器的固定选择，混合路由、跨执行器迁移与权限变更仍交给原有流程。 */
export function codexStartupBinding(request: SessionModelRequest | undefined, executor: ModelExecutor,
  mixed: boolean, trust: 'always' | 'review'): StartupBinding | undefined {
  const company = (executor === 'traex' || executor === 'agent-plan-codex') && request?.executor === executor && dualAccount()
    && request.routingMode === 'fixed' && request.serviceTier === 'default';
  if (!request || mixed || (!company && executor !== 'codex-app') || (request.executor ?? executor) !== executor
    || request.routingMode === 'adaptive' || (request.hookTrust && request.hookTrust !== trust)
    || !request.model || !request.effort || !['default', 'priority'].includes(request.serviceTier ?? '')) return;
  return { request };
}

interface ThreadOptions {
  args: Args;
  threadId?: string;
  model?: string;
  modelProvider?: string;
  executor: ModelExecutor;
  hookTrust: 'always' | 'review';
  plan: boolean;
  instructions: string;
  allowEmptyThreadRecovery: boolean;
  binding?: StartupBinding;
  request: (method: string, params: JsonObject) => Promise<JsonObject>;
}

/** 缺字段、上游改档或模型不符时保留待生效状态，绝不用本地期望值伪造成功回执。 */
function confirmBinding(binding: StartupBinding, result: JsonObject, trust: 'always' | 'review'): void {
  const { model, reasoningEffort: effort, serviceTier } = result;
  const wanted = binding.request;
  const executor = wanted.executor ?? 'codex-app';
  // TraeX 没有速度档位，部分版本不返回 serviceTier。两端都必须收到原生型号和推理强度。
  const tier = executor === 'traex' || executor === 'agent-plan-codex' ? serviceTier ?? 'default' : serviceTier;
  if (typeof model !== 'string' || !model || !effort || !tier) return;
  const name = executor === 'traex' ? model.toLowerCase() : model;
  binding.selection = { executor, model: name, effort, serviceTier: tier, hookTrust: trust };
  if (name === wanted.model && effort === wanted.effort && tier === wanted.serviceTier) {
    binding.revision = wanted.revision;
    binding.selection.routingMode = wanted.routingMode;
    if (wanted.planExec) binding.selection.planExec = true;
  }
}

/** 使用相同参数启动或恢复；仅允许 TraeX 无历史的空线程在首次输入时补建。 */
export async function openRunnerThread(options: ThreadOptions): Promise<string> {
  const { args, executor, request, binding, hookTrust, threadId } = options;
  const wanted = binding?.request;
  const shell = executor === 'agent-plan-codex' || isAgentPlanRouteExecutor(executor) && options.plan ? agentPlanShell : { inherit: 'all' };
  const params = {
    cwd: args.cwd, model: wanted?.model ?? options.model, modelProvider: options.modelProvider,
    ...(wanted?.planExec ? { allowProviderModelFallback: false } : {}),
    approvalPolicy: 'never', sandbox: 'danger-full-access', developerInstructions: runnerInstructions(options.instructions, executor),
    persistExtendedHistory: true,
    ...(wanted && executor === 'codex-app' ? { serviceTier: wanted.serviceTier } : {}),
    config: { shell_environment_policy: shell, bypass_hook_trust: hookTrust === 'always',
      ...(wanted ? { model_reasoning_effort: wanted.effort } : {}),
      ...(wanted && executor === 'codex-app' ? { service_tier: wanted.serviceTier } : {}) },
  };
  let result: JsonObject | undefined;
  if (threadId) {
    try {
      result = await resumeStoredAppThread(request, threadId, { ...params, excludeTurns: true });
    } catch (error) {
      if (executor !== 'traex' || !options.allowEmptyThreadRecovery || !isMissingThreadRolloutError(error)) throw error;
      writeLine(`[codex-app] TraeX 线程 ${threadId} 尚无历史，创建新线程继续。`);
    }
  }
  const resumed = !!result;
  result ??= await request('thread/start', { ...params, serviceName: 'botmux', ephemeral: false, experimentalRawEvents: false });
  const id = result.thread?.id;
  if (typeof id !== 'string' || !id) throw new Error('app-server 未返回有效线程 ID');
  if (wanted?.planExec && (result.modelProvider !== 'ark-agent-plan' || result.model !== wanted.model)) throw new Error('协同执行模型未确认');
  if (binding) confirmBinding(binding, result, hookTrust);
  const title = args.title?.trim() || (resumed ? '' : args.sessionId.slice(0, 8));
  if (title) {
    try {
      await request('thread/name/set', { threadId: id, name: prefixCodexAppThreadTitle(title, args.botName) });
    } catch { /* 标题同步失败不影响已确认的线程身份。 */ }
  }
  return id;
}
