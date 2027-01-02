import { isAgentPlanExecutor, stableAgentPlanRoot } from './agent-plan-provider.js';
import { dualAccount, shortModelName } from './company-traex.js';
import { planExecCommand } from './plan-exec-mode.js';
import type { ModelExecutor } from './model-executor.js';
import { normalizeModelAlias, parseSessionModelIntent } from './session-model-intent.js';
import { validateModelSelection, type AvailableSessionModel } from './session-model-selection.js';
import { readSessionModel, readSessionModelRuntime, writeSessionModel, type ModelSelection } from './session-model-store.js';

/** 在普通消息入队前完成选模，保持连续输入顺序，避免业务请求先用旧模型执行。 */
export interface ModelInputOptions {
  dataDir: string;
  sessionId: string;
  defaults: () => ModelSelection;
  models: (executor: ModelExecutor) => Promise<AvailableSessionModel[]>;
  deliver: (content: string, changed: boolean) => void;
  notice: (content: string, terminal?: boolean) => void;
}

/** 本会话自然语言模型指令入口；无匹配消息保持原样透传。 */
export class SessionModelInput {
  private chain: Promise<void> = Promise.resolve();
  private generation = 0;
  constructor(private readonly options: ModelInputOptions) {}

  /** 取消使尚在能力探测中的指令失效，不在取消后重新发起任务。 */
  cancel(): void { this.generation++; }

  /** 串行解析，消息处理失败只影响该条，不丢弃后续正常消息。 */
  receive(content: string): void {
    const generation = this.generation;
    this.chain = this.chain.then(async () => {
      if (generation !== this.generation) return;
      const stablePlan = !!stableAgentPlanRoot();
      const dual = dualAccount();
      if (dual && planExecCommand(content) !== undefined) { this.options.deliver(content, false); return; }
      const intent = parseSessionModelIntent(content, stablePlan, dual);
      if (!intent) { this.options.deliver(content, false); return; }
      const { dataDir, sessionId } = this.options;
      const before = readSessionModel(dataDir, sessionId);
      const previous = before ?? readSessionModelRuntime(dataDir, sessionId)?.selection ?? this.options.defaults();
      if (dual && previous.planExec && !intent.model) throw new Error('强弱协同使用固定档位，请先切换到单模型。');
      const executor = intent.executor ?? previous.executor ?? this.options.defaults().executor ?? 'codex-app';
      const models = await this.options.models(executor);
      if (generation !== this.generation) return;
      if (readSessionModel(dataDir, sessionId)?.revision !== before?.revision) throw new Error('配置已并发更新，请重新发送本条指令。');
      const wanted = intent.model ? normalizeModelAlias(intent.model) : normalizeModelAlias(previous.model);
      const selected = models.find(model => (!model.executor || (dual ? model.executor === executor : !intent.executor || model.executor === intent.executor))
        && [model.configName, model.model, model.id, model.displayName].some(name => name
          && normalizeModelAlias(name) === normalizeModelAlias(wanted)))
        ?? (intent.routingMode === 'adaptive' ? models.find(model => model.planRoute || isAgentPlanExecutor(model.executor)) : undefined);
      if (!selected) throw new Error(`当前执行器不支持模型 ${intent.model ?? previous.model}`);
      const changedPlanModel = (stablePlan || dual) && intent.model && (selected.model !== previous.model
        || selected.executor !== previous.executor || !!selected.planExec !== !!previous.planExec);
      const effort = intent.effort ?? (!changedPlanModel && selected.supportedReasoningEfforts.some(level => level.reasoningEffort === previous.effort)
        ? previous.effort : selected.defaultReasoningEffort);
      const selection = validateModelSelection({ ...intent, model: selected.id ?? selected.configName ?? selected.model,
        routingMode: intent.routingMode ?? previous.routingMode ?? (executor === 'traex' ? 'adaptive' : 'fixed'), executor: selected.executor ?? executor, effort }, models, previous, intent.routingMode === 'adaptive');
      const request = writeSessionModel(dataDir, sessionId, selection);
      // 单行纯开关只更新本地策略，下一条任务才消耗模型用量。
      const userText = /<user_message>\s*([\s\S]*?)\s*<\/user_message>/u.exec(content)?.[1] ?? content;
      if (stablePlan && intent.routingMode && !intent.model && !userText.trim().includes('\n')) {
        this.options.notice(selection.explicitAutoFallback
          ? '本会话已开启自动降级，后续任务遇到上游拒绝准入时可按套餐顺序切换。'
          : `本会话将继续使用 ${selection.model}，已关闭自动降级。`, true);
        return;
      }
      const runtime = readSessionModelRuntime(dataDir, sessionId);
      const changed = runtime?.revision !== request.revision;
      if (dual) this.options.notice(`已选 ${shortModelName(selection.model, selection.executor)} · ${selection.effort}`);
      else this.options.notice(`已接收本会话设置：${selection.model} · ${selection.effort} · ${selection.serviceTier === 'priority' ? 'fast' : '标准速度（非 fast）'}；自动应用并接续，无需再次发送“继续”。`);
      this.options.deliver(content, changed);
    }).catch(error => { if (generation === this.generation) this.options.notice(`模型设置未应用：${error.message}`, true); });
  }
}
