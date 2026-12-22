/** 展开面板的模型切换复用会话设置；只改期望配置，不中断正在执行的回合。 */
import type { SessionCardContext } from './card-action-context.js';
import { config } from '../../config.js';
import { readSessionModel, readSessionModelRuntime, sessionModelStatus, writeSessionModel } from '../../services/session-model-store.js';
import { validateModelSelection } from '../../services/session-model-selection.js';
import { sessionAgentPlanView } from '../../services/session-agent-plan.js';
import { agentPlanRouteKey } from '../../services/agent-plan-models.js';

/** 上层先做操作权限校验；此处再校验机器人、会话和最新目录，旧按钮不能越界。 */
export function handleAgentPlanModelAction(context: SessionCardContext): any {
  const { ds, value, action } = context;
  const error = (content: string) => ({ toast: { type: 'error', content } });
  if (!ds || ds.session.status !== 'active' || ds.session.cliId !== 'codex-app' || ds.adoptedFrom
    || ds.initConfig?.adoptMode || value.session_id !== ds.session.sessionId) return error('当前会话不可切换');
  const dir = config.session.dataDir, id = ds.session.sessionId;
  try {
    const view = sessionAgentPlanView(dir, id), option = action?.option;
    if (!view || view.appId !== ds.larkAppId) return error('本机器人未开启此面板');
    const stable = 'explicitFallbackOnly' in view && view.explicitFallbackOnly;
    const defaultModel = stable ? view.rows[0]?.model : undefined;
    const runtime = readSessionModelRuntime(dir, id)?.selection;
    const previous = readSessionModel(dir, id) ?? runtime
      ?? (defaultModel && { model: defaultModel.model, executor: defaultModel.executor, effort: defaultModel.defaultReasoningEffort });
    if (!previous || typeof option !== 'string') return error('无效的模型选择');
    if (option === '@adaptive') {
      if (!view.canAutomate) return error('未配置自动选模');
      writeSessionModel(dir, id, { ...previous, routingMode: 'adaptive', ...(stable ? { explicitAutoFallback: true } : {}) });
    } else if (option === '@sticky' && stable) {
      writeSessionModel(dir, id, validateModelSelection({ routingMode: 'fixed' }, view.rows.map(row => row.model), previous));
    } else {
      if (!view.fresh) return error('目录刷新中，请稍后重试');
      const [routeId, combinedEffort, extra] = stable ? option.split('@') : [option];
      if (combinedEffort !== undefined && (!combinedEffort || extra !== undefined)) return error('无效的模型档位');
      const oldRoute = stable && typeof value.route_id === 'string' ? value.route_id : undefined;
      if (stable && value.bound_effort === '1' && oldRoute !== agentPlanRouteKey((view.adaptive && runtime) || previous)) {
        return error('模型已切换，请在更新后的菜单里选择推理档');
      }
      const row = view.rows.find(row => row.id === (oldRoute ?? routeId));
      if (!row || row.blocked || row.catalog?.quota.state === 'exhausted') return error('该模型当前不可用');
      const model = row.model;
      const preferred = stable || !model.supportedReasoningEfforts.some(e => e.reasoningEffort === previous.effort)
        ? model.defaultReasoningEffort : previous.effort;
      const effort = combinedEffort ?? (oldRoute ? option : preferred);
      writeSessionModel(dir, id, validateModelSelection({ model: row.id, effort, serviceTier: 'default', routingMode: 'fixed' }, view.rows.map(row => row.model), previous));
    }
    if (sessionModelStatus(dir, id).status === 'pending_runner_reload' && ds.worker && !ds.worker.killed) {
      try { ds.worker.send({ type: 'reload_app_runner_when_idle' }); } catch { /* 配置已保存，后续仍可按待重载状态恢复。 */ }
    }
    return { toast: { type: 'success', content: '仅本会话已保存，下一轮生效' } };
  } catch { return error('读取或保存失败，请稍后重试'); }
}
