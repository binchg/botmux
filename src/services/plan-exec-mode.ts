/** 组合只有一个菜单键。上游始终接收实际模型、档位和固定的方舟执行器。 */
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';

export const planExecKey = 'ark:plan-exec';
export const planExecLabel = 'Cx Ark · 6.2s H × DS1214 L';
export const plannerLabel = 'Sol High';
export const workerLabel = 'DeepSeek 1214 Low';
const pinned = { executor: 'agent-plan-codex', routingMode: 'fixed', serviceTier: 'default' } as const;
export const planner: ModelSelection = { ...pinned, model: 'gpt-6.2-sol', effort: 'high' };
export const worker: ModelSelection = { ...pinned, model: 'deepseek-v4.1-flash-1214', effort: 'low', planExec: true };

export function planExecOption(ark: AvailableSessionModel[]): AvailableSessionModel[] {
  const match = (s: ModelSelection) => ark.find(row => row.executor === s.executor && row.companyRoute
    && !row.planExec && row.model === s.model && row.supportedReasoningEfforts.some(e => e.reasoningEffort === s.effort));
  const strong = match(planner), weak = match(worker);
  if (!strong || !weak) return [];
  const planFactor = strong.planFactor && weak.planFactor ? strong.planFactor + ' / ' + weak.planFactor : undefined;
  return [{ id: planExecKey, executor: worker.executor, model: worker.model, companyRoute: true, planExec: true,
    displayName: planExecLabel, planFactor, defaultReasoningEffort: worker.effort,
    supportedReasoningEfforts: [{ reasoningEffort: worker.effort }], serviceTiers: [{ id: 'default' }] }];
}

/** 仅解析当前用户正文第一行，保留消息附件和原始上下文，单轮命令不写会话默认值。 */
export function planExecCommand(content: string): string | undefined {
  const raw = /<user_message>\s*([\s\S]*?)\s*<\/user_message>/u.exec(content)?.[1] ?? content;
  if (!/^\s*\/plan-exec(?:\s|$)/u.test(raw)) return;
  const task = raw.replace(/^\s*\/plan-exec\s*/u, '').trim();
  return task ? content.replace(raw, () => task) : '';
}
