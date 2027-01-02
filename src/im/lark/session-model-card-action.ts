import { CARD_ACTION_UNHANDLED, type SessionCardContext } from './card-action-context.js';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { cardModelCatalog, codexMenuSession, menuModels } from '../../services/codex-card-models.js';
import { refreshedCodexReply } from './codex-reply-menu.js';
import { showInstantField } from './codex-more-menu.js';
import { requestLiveModelSwitch } from '../../services/session-live-model-switch.js';
import { sessionAnchorId } from '../../core/types.js';
import { readSessionModel, readSessionModelRuntime, sessionModelStatus, writeSessionModel } from '../../services/session-model-store.js';
import { validateModelSelection } from '../../services/session-model-selection.js';
import { buildSessionModelCard } from './session-model-card.js';
import { localeForBot } from '../../i18n/index.js';
import { executorModels } from '../../services/model-executor.js';
import { dualAccount, optionKey } from '../../services/company-traex.js';
import { arkMenuNotice } from '../../services/ark-menu-health.js';
import { mixedModels, readMixedPolicy } from '../../services/mixed-model-policy.js';
import { handleAgentPlanModelAction } from './session-agent-plan-action.js';
import { requestSessionModelCardRefresh } from '../../services/session-model-card-refresh.js';

/** 复用操作权限门禁与会话选择校验，原位菜单不允许用独立配置卡替换回复正文。 */
export async function handleSessionModelAction(context: SessionCardContext): Promise<any> {
  const { actionType, ds, value, action, sessionReply, rootId } = context;
  if (actionType === 'session_agent_model_set') {
    const response = handleAgentPlanModelAction(context);
    if (ds && response.toast.type === 'success') requestSessionModelCardRefresh(ds.larkAppId, ds.session.sessionId);
    return response;
  }
  if (!['session_model_open', 'session_model_set'].includes(actionType)) return CARD_ACTION_UNHANDLED;
  const error = (content: string) => ({ toast: { type: 'error', content } });
  if (!ds || ds.session.status !== 'active' || ds.session.cliId !== 'codex-app' || ds.adoptedFrom || ds.initConfig?.adoptMode) return error('当前会话不支持此配置或已关闭');
  const id = ds.session.sessionId, dir = config.session.dataDir;
  try {
    const inline = value.surface === 'codex_final' || value.surface === 'codex_instant';
    const bound = () => context.larkAppId === ds.larkAppId && ds.session.larkAppId === ds.larkAppId
      && value.session_id === id && ds.session.sessionId === id && rootId === sessionAnchorId(ds)
      && !ds.adoptedFrom && !ds.initConfig?.adoptMode && codexMenuSession(ds.session);
    if (inline && !bound()) return error('此卡片已失效，请使用当前会话卡');
    const previous = readSessionModel(dir, id) ?? readSessionModelRuntime(dir, id)?.selection;
    let botEnv: Record<string, string | undefined> = {};
    try { botEnv = getBot(ds.larkAppId).config.env ?? {}; } catch { /* 测试或跨进程场景下机器人可能未注册 */ }
    const env = { ...process.env, ...botEnv, ...ds.initConfig?.env };
    const mixed = readMixedPolicy(env);
    if (!mixed) env.BOTMUX_LARK_APP_ID = ds.larkAppId;
    const dual = dualAccount(env);
    if (inline && !mixed && !dual && previous?.executor && previous.executor !== 'codex-app') return error('当前会话已切换执行器');
    const available = mixed ? mixedModels(mixed) : await executorModels(previous?.executor ?? 'codex-app',
      ds.session.workingDir, ds.initConfig?.cliPathOverride ?? ds.session.cliPathOverride ?? (dual ? getBot(ds.larkAppId).config.cliPathOverride : undefined), env);
    const models = inline && !mixed ? menuModels(available) : available;
    if (ds.session.status !== 'active' || inline && !bound()) return error('会话已关闭或已切换');
    if (inline && !models.length) return error(mixed ? '当前没有可用的套餐模型' : '当前没有可用的 Codex 6.3 或 6.2 模型');
    if (actionType === 'session_model_open' && inline && action?.option !== undefined) {
      if (typeof action.option !== 'string' || !['model', 'effort', 'serviceTier'].includes(action.option)) return error('无效的菜单选项');
      if (value.surface === 'codex_instant') {
        if (ds.streamCardId && ds.streamCardId !== context.cardMessageId) return error('请使用当前会话卡');
        showInstantField(id, action.option);
        requestSessionModelCardRefresh(ds.larkAppId, id);
        return { toast: { type: 'info', content: '请在卡片中选择' } };
      }
      const card = refreshedCodexReply(ds.session, context.cardMessageId, models, localeForBot(ds.larkAppId), action.option);
      if (card) return { card };
    }
    if (actionType === 'session_model_set') {
      if (!['model', 'effort', 'serviceTier'].includes(value.field) || typeof action?.option !== 'string') return error('无效的会话配置');
      const option = action.option;
      const latest = readSessionModel(dir, id) ?? readSessionModelRuntime(dir, id)?.selection
        ?? (inline ? cardModelCatalog(ds.larkAppId)?.defaults : undefined);
      if (inline && !mixed && !dual && latest?.executor && latest.executor !== 'codex-app') return error('当前会话已切换执行器');
      const patch: Record<string, string> = { [value.field]: option };
      if (inline && !mixed && !dual) patch.executor = 'codex-app';
      if (value.field === 'model') {
        const target = models.find(m => (mixed ? m.id : optionKey(m)) === option);
        if (!target) return error((option.startsWith('ark:') && arkMenuNotice(ds.larkAppId)) || '该模型当前不可用');
        if (dual && target.executor) patch.executor = target.executor;
        patch.effort = !target.companyRoute && (!dual || latest?.executor === target.executor)
          && target.supportedReasoningEfforts.some(e => e.reasoningEffort === latest?.effort) ? latest!.effort : target.defaultReasoningEffort;
        patch.serviceTier = latest?.serviceTier === 'priority' && target.serviceTiers?.some(t => t.id === 'priority') ? 'priority' : 'default';
      }
      const saved = writeSessionModel(dir, id, validateModelSelection(patch, models, latest));
      const switching = requestLiveModelSwitch(dir, ds, saved);
      const notice = switching ? '已保存，正在切换当前任务' : sessionModelStatus(dir, id).runtime?.revision === saved.revision
        ? '本会话已应用' : '仅本会话已保存，下一轮生效';
      if (sessionModelStatus(dir, id).status === 'pending_runner_reload' && ds.worker && !ds.worker.killed) ds.worker.send({ type: 'reload_app_runner_when_idle' });
      if (inline) {
        showInstantField(id);
        requestSessionModelCardRefresh(ds.larkAppId, id);
        const card = value.surface === 'codex_final'
          ? refreshedCodexReply(ds.session, context.cardMessageId, models, localeForBot(ds.larkAppId)) : undefined;
        return { toast: { type: 'success', content: notice }, ...(card ? { card } : {}) };
      }
      return { toast: { type: 'success', content: notice },
        card: { type: 'raw', data: JSON.parse(buildSessionModelCard(id, rootId, models, localeForBot(ds.larkAppId))) } };
    }
    await sessionReply(rootId, buildSessionModelCard(id, rootId, models, localeForBot(ds.larkAppId)), 'interactive');
    return { toast: { type: 'success', content: '已打开本会话配置' } };
  } catch { return error('读取或保存会话模型失败，请稍后重试'); }
}
