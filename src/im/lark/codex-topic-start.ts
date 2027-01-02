/** 原生 Codex 新话题确认卡。只在已开启等待且目录有效时启用，确认和超时共用一次启动。 */
import { config } from '../../config.js';
import { effectiveDefaultWorkingDir, findOncallChat, getBot, loadBotConfigs } from '../../bot-registry.js';
import { peerTopicSource } from '../../services/topic-pair-events.js';
import { sessionAnchorId, sessionKey, type DaemonSession } from '../../core/types.js';
import { validateWorkingDir } from '../../core/working-dir.js';
import { getActiveSessionsRegistry } from '../../core/worker-pool.js';
import { listSessions } from '../../services/session-store.js';
import { readSessionCardCustomization } from '../../services/session-card-customization.js';
import { readSessionModel, readSessionModelRuntime, writeSessionModel, type ModelSelection } from '../../services/session-model-store.js';
import { validateModelSelection, type AvailableSessionModel } from '../../services/session-model-selection.js';
import { menuModels } from '../../services/codex-card-models.js';
import { arkMenuNotice } from '../../services/ark-menu-health.js';
import { accountOption, optionKey, selectionSummary } from '../../services/company-traex.js';
import { planExecKey } from '../../services/plan-exec-mode.js';
import { commitRepoSelection } from './card-action-repo-selection.js';
import { updateMessage } from './client.js';
import { logger } from '../../utils/logger.js';

const timers = new WeakMap<DaemonSession, ReturnType<typeof setTimeout>>();
const plain = (content: string) => ({ tag: 'plain_text', content });
const dir = () => config.session.dataDir;

/** 只沿用同机器人、同发起人最近已使用的会话，不跨人复制目录、执行器或信任权限。 */
function lastSelection(ds: DaemonSession): ModelSelection | undefined {
  const owner = ds.session.ownerOpenId ?? ds.ownerOpenId;
  if (!owner) return;
  const sessions = listSessions().filter(s => s.sessionId !== ds.session.sessionId && s.larkAppId === ds.larkAppId
    && s.ownerOpenId === owner && s.cliId === 'codex-app' && !s.adoptedFrom && !s.pendingRepoSelection && !s.agentTeam)
    .sort((a, b) => (b.lastMessageAt ?? b.createdAt ?? '').localeCompare(a.lastMessageAt ?? a.createdAt ?? ''));
  for (const s of sessions) {
    const runtime = readSessionModelRuntime(dir(), s.sessionId);
    if (!runtime?.selection || runtime.mixed || runtime.phase === 'failed') continue;
    const last = readSessionModel(dir(), s.sessionId) ?? runtime.selection;
    if ((last.executor ?? 'codex-app') === 'codex-app') return last;
  }
}

/** 目录沿用既有绑定或机器人默认值，显式仓库命令不走定时启动。 */
export function prepareCodexTopic(ds: DaemonSession, available: AvailableSessionModel[], defaults: {
  model?: string; model_reasoning_effort?: string; service_tier?: string;
}): boolean {
  const state = ds.session.pendingRepoSelection;
  const bot = getBot(ds.larkAppId).config;
  if (!state || !bot.requireWorkingDirSelection || !readSessionCardCustomization(dir(), ds.larkAppId).codexTopicWait
      || ds.session.agentTeam || ds.adoptedFrom || ds.initConfig?.adoptMode || /^\/repo(?:\s|$)/i.test(ds.session.title)) return false;
  if (state.codexStart) return true;
  const path = ds.workingDir ?? findOncallChat(ds.larkAppId, ds.chatId)?.workingDir ?? effectiveDefaultWorkingDir(bot);
  const folder = path && validateWorkingDir(path);
  if (!folder || !folder.ok) return false;
  const models = menuModels(available);
  const explicit = readSessionModel(dir(), ds.session.sessionId);
  // 配对群两端统一沿用 TraeX 专用入口的默认套餐。在主端校验实际目录，缺席位时保留选择页。
  const peer = !explicit && peerTopicSource(ds.larkAppId, ds.chatId, sessionAnchorId(ds));
  if (peer) {
    const origin = loadBotConfigs().find(b => b.larkAppId === peer);
    if (!origin) throw new Error('pair_source_unavailable');
    if (origin.env?.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1') {
      const name = origin.env.ARK_AGENT_PLAN_DEFAULT_MODEL ?? origin.model;
      const entry = models.find(m => m.companyRoute && m.executor === 'traex' && (m.configName ?? m.model) === name);
      if (!entry) throw new Error('pair_model_unavailable');
      const selection = validateModelSelection({ executor: 'traex', model: optionKey(entry),
        effort: entry.defaultReasoningEffort, serviceTier: 'default' }, models);
      writeSessionModel(dir(), ds.session.sessionId, selection);
      state.codexStart = { workingDir: folder.resolvedPath, quick: false, recent: false };
      return true;
    }
  }
  // 机器人和控制台自建会话直接用显式配置或机器人默认值，不沿用个人最近的选项。
  const s = ds.session;
  const quick = s.quoteTargetSenderIsBot === true || (!!s.creatorOpenId && !s.quoteTargetId && !ds.pendingSender && !ds.pendingRawInput);
  const last = explicit || quick ? undefined : lastSelection(ds);
  const candidates = explicit ? [explicit] : [last, { model: defaults.model, effort: defaults.model_reasoning_effort,
    serviceTier: defaults.service_tier ?? 'default' }];
  for (const candidate of candidates) {
    if (!candidate?.model) continue;
    let selection: ModelSelection;
    try {
      selection = validateModelSelection({ executor: explicit?.executor ?? 'codex-app', model: explicit?.planExec ? planExecKey : candidate.model, effort: candidate.effort,
        serviceTier: candidate.serviceTier ?? 'default', hookTrust: explicit?.hookTrust }, models);
    } catch { continue; }
    writeSessionModel(dir(), ds.session.sessionId, selection);
    state.codexStart = { workingDir: folder.resolvedPath, quick, recent: candidate === last };
    return true;
  }
  return false;
}

/** 卡片先展示可选项，选择只更新当前待启动会话，不延长原截止时间。 */
export function codexTopicCard(ds: DaemonSession, models: AvailableSessionModel[]) {
  const setup = ds.session.pendingRepoSelection!.codexStart!;
  const choice = readSessionModel(dir(), ds.session.sessionId)!;
  const choices = menuModels(models);
  const model = choices.find(m => !!m.planExec === !!choice.planExec && (m.configName ?? m.model) === choice.model
    && (!m.executor || m.executor === (choice.executor ?? 'codex-app')));
  if (!model) throw new Error('当前模型已不可用');
  const dual = choices.some(row => row.companyRoute);
  const label = (value: string) => dual ? accountOption(choices, value) : value.replace(/^gpt-/, 'Codex ');
  const base = { session_id: ds.session.sessionId, root_id: sessionAnchorId(ds), cli_id: 'codex-app' };
  const select = (field: string, options: string[], initial: string) => ({
    tag: 'select_static', initial_option: initial,
    placeholder: plain(dual ? (field === 'model' ? '模型' : field === 'effort' ? '推理强度' : 'Fast') : field),
    options: options.map(value => ({ value, text: plain(field === 'serviceTier' ? (value === 'priority' ? 'Fast ON' : 'Fast OFF')
      : field === 'model' ? label(value) : '推理 ' + value) })),
    value: { ...base, action: 'new_session_model_set', field },
  });
  const tiers = model.serviceTiers?.some(t => t.id === 'priority') ? ['default', 'priority'] : ['default'];
  const title = setup.quick ? '新会话 · 快速启动' : dual ? '新话题 · 选择模型' : '新话题 · 选择 Codex 模型';
  const remaining = setup.deadline ? Math.max(0, Math.ceil((setup.deadline - Date.now()) / 1000)) : 30;
  const issue = arkMenuNotice(ds.larkAppId);
  const hint = setup.quick ? 'Botmux 创建，直接使用默认配置' :
    `${remaining} 秒内可调整，超时按所选配置启动。初始值${setup.recent ? '沿用上次设置' : '使用机器人默认设置'}。`;
  return { config: { wide_screen_mode: true }, header: { template: 'blue', title: plain(title) }, elements: [
    { tag: 'div', text: plain(issue ? hint + '\n' + issue : hint) },
    { tag: 'action', actions: [select('model', [...new Set(choices.map(optionKey))], optionKey(model))] },
    ...(model.planExec ? [] : [{ tag: 'action', actions: [select('effort', model.supportedReasoningEfforts.map(e => e.reasoningEffort), choice.effort)] }]),
    ...(model.companyRoute ? [] : [{ tag: 'action', actions: [select('serviceTier', tiers, choice.serviceTier ?? 'default')] }]),
    { tag: 'action', actions: [{ tag: 'button', type: 'primary', text: plain('立即开始'),
      value: { ...base, action: 'new_session_quick_start' } },
      ...(issue ? [{ tag: 'button', type: 'default', text: plain('刷新模型'),
        value: { ...base, action: 'new_session_model_set', field: 'refresh' } }] : [])] },
  ] };
}

/** 用原始会话、原始消息和截止时间认领，避免重启、迟到回调和超时重复消费首条消息。 */
export async function startCodexTopic(ds: DaemonSession, active: Map<string, DaemonSession>, automatic = false) {
  const state = ds.session.pendingRepoSelection, setup = state?.codexStart;
  const rootId = sessionAnchorId(ds);
  if (!state || !setup?.deadline || state.modelConfirmed || !ds.pendingRepo || ds.worker || ds.session.status !== 'active'
      || !ds.repoCardMessageId || state.cardMessageId !== ds.repoCardMessageId
      || active.get(sessionKey(rootId, ds.larkAppId)) !== ds) return;
  const folder = validateWorkingDir(setup.workingDir);
  const selection = readSessionModel(dir(), ds.session.sessionId);
  if (!folder.ok || !selection) throw new Error('模型或目录已失效');
  state.modelConfirmed = true;
  state.modelSetupPending = false;
  clearTimeout(timers.get(ds));
  timers.delete(ds);
  await commitRepoSelection({ ds, rootId, larkAppId: ds.larkAppId, activeSessions: active, sessionReply: async () => '' },
    folder.resolvedPath, folder.resolvedPath, { suppressConfirmReply: true });
  if (active.get(sessionKey(rootId, ds.larkAppId)) !== ds || ds.session.status !== 'active') return;
  const title = setup.quick ? '已快速启动' : automatic ? '已按所选配置启动' : '已确认并启动';
  return { config: { wide_screen_mode: true }, header: { template: 'green', title: plain(title) },
    elements: [{ tag: 'div', text: plain(selectionSummary(selection)) }] };
}

/** 只在首卡发送成功后计时，重启按已保存的绝对时间恢复，补充消息不会重置计时。 */
export function armCodexTopic(ds: DaemonSession): void {
  const setup = ds.session.pendingRepoSelection?.codexStart;
  const message = ds.repoCardMessageId;
  const sessionId = ds.session.sessionId;
  if (!setup?.deadline || !message || timers.has(ds) || !ds.pendingRepo || ds.worker) return;
  const timer = setTimeout(async () => {
    timers.delete(ds);
    const active = getActiveSessionsRegistry();
    if (!active || ds.session.sessionId !== sessionId || ds.repoCardMessageId !== message || ds.session.pendingRepoSelection?.codexStart !== setup) return;
    try {
      const receipt = await startCodexTopic(ds, active, true);
      if (receipt) await updateMessage(ds.larkAppId, message, JSON.stringify(receipt));
    } catch (error) {
      logger.warn(`[codex-topic] ${ds.session.sessionId}: ${(error as Error).message}`);
      if (!ds.pendingRepo || active.get(sessionKey(sessionAnchorId(ds), ds.larkAppId)) !== ds) return;
      const retry = { action: 'new_session_model_retry', root_id: sessionAnchorId(ds), session_id: ds.session.sessionId, cli_id: 'codex-app' };
      await updateMessage(ds.larkAppId, message, JSON.stringify({ elements: [
        { tag: 'div', text: plain('配置已失效，请重新确认。') },
        { tag: 'action', actions: [{ tag: 'button', type: 'primary', text: plain('重试'), value: retry }] },
      ] })).catch(() => {});
    }
  }, Math.max(0, setup.deadline - Date.now()));
  timer.unref();
  timers.set(ds, timer);
}
