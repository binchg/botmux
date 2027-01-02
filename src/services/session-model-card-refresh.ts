/** 定向补齐即时卡模型信息，沿用原有串行 PATCH 队列，不能复活或替换旧话题卡。 */
import { config } from '../config.js';
import { getBot } from '../bot-registry.js';
import { localeForBot } from '../i18n/index.js';
import { buildStreamingCard, getCliDisplayName } from '../im/lark/card-builder.js';
import { listActiveSessions, scheduleCardPatch, cardUsageLimit, writableTerminalLinkFor, CARD_POSTING_SENTINEL } from '../core/worker-pool.js';
import { sessionAnchorId } from '../core/types.js';
import { buildTerminalUrl } from '../core/terminal-url.js';
import { sessionModelCardNeedsRefresh } from './session-model-card-status.js';
import { cardModelCatalog } from './codex-card-models.js';
import { logger } from '../utils/logger.js';
import { sessionCardStatisticsNeedsRefresh } from './session-card-statistics.js';
import { sessionCardTaskContextNeedsRefresh } from './session-card-task-context.js';
import { pendingCardQuota, prewarmSessionCardCodexQuota, sessionCardCodexQuotaNeedsRefresh } from './session-card-codex-quota.js';
import { sessionAgentPlanNeedsRefresh } from './session-agent-plan.js';
import { stableAgentPlanRoot } from './agent-plan-provider.js';
import { notifyWorkdayBudgetCrossing } from './agent-plan-budget-notify.js';
import { sessionModelStatus } from './session-model-store.js';
import { checkArkSession } from './ark-session-recovery.js';

const started = new Set<string>();
const positions = new Map<string, number>();

/** 每十五秒最多补三张变化的卡；无变化、已关闭、私有卡或在途 PATCH 均不发送。 */
export function refreshSessionModelCards(appId: string, sessionId?: string): number {
  let count = 0;
  const sessions = sessionId ? listActiveSessions().filter(ds => ds.session.sessionId === sessionId) : listActiveSessions();
  const start = sessionId ? 0 : (positions.get(appId) ?? 0) % Math.max(1, sessions.length);
  // 目录按分钟变化时轮转扫描，避免排在前面的三张卡永久挤占后续会话的刷新机会。
  for (let offset = 0; offset < sessions.length; offset++) {
    if (count >= 3) break;
    const index = (start + offset) % sessions.length, ds = sessions[index];
    if (!sessionId) positions.set(appId, (index + 1) % sessions.length);
    const bot = getBot(appId).config;
    const cli = ds.session.cliId ?? bot.cliId;
    const internalPlan = cli === 'traex' && bot.env?.ARK_AGENT_PLAN_BYTECLOUD_APP_ID === appId;
    if (ds.larkAppId !== appId || ds.session.status !== 'active' || ds.adoptedFrom
      || (cli !== 'codex-app' && !internalPlan) || !ds.streamCardId
      || ds.streamCardId === CARD_POSTING_SENTINEL || ds.streamCardPending
      // 点击操作排入原有串行队列，避免正好与进度更新重叠时下拉框不出现。
      || (!sessionId && (ds.cardPatchInFlight || ds.pendingCardJson))
      || !(ds.workerPort ?? ds.session.webPort)
      || (!ds.streamingCardForced && (bot.disableStreamingCard || bot.privateCard || (ds.chatId && bot.noCardChats?.includes(ds.chatId))))) continue;
    const key = ds.streamCardNonce || sessionAnchorId(ds);
    const locale = localeForBot(appId);
    const planChanged = sessionAgentPlanNeedsRefresh(config.session.dataDir, ds.session.sessionId, key);
    const planOnly = internalPlan || !!stableAgentPlanRoot({ ...bot.env, BOTMUX_LARK_APP_ID: appId });
    if (planOnly && !planChanged) continue;
    if (!sessionId && !planOnly && !sessionModelCardNeedsRefresh(config.session.dataDir, ds.session.sessionId, key)
      && !sessionCardStatisticsNeedsRefresh(config.session.dataDir, ds.session.sessionId, locale, key)
      && !sessionCardTaskContextNeedsRefresh(config.session.dataDir, ds.session.sessionId, key)
      && !sessionCardCodexQuotaNeedsRefresh(config.session.dataDir, ds.session.sessionId, locale, key)
      && !planChanged) continue;
    // 重连静默终端可能遗留上一轮状态。只用存活运行器的回执校正工作和空闲，不覆盖限流等状态。
    let status = ds.lastScreenStatus ?? 'idle';
    if (cli === 'codex-app' && (status === 'idle' || status === 'working' || status === 'starting')) {
      const state = sessionModelStatus(config.session.dataDir, ds.session.sessionId);
      if (state.runnerAlive && state.runtime?.phase === 'running' && state.runtime.turnId) status = 'working';
      // 本轮输入已交给执行器，旧回执不能把规划中的任务切回等待输入。
      const submitted = status === 'working' && ds.lastMessageAt > Date.parse(state.runtime?.updatedAt ?? '');
      if (!submitted && state.runnerAlive && (state.runtime?.phase === 'completed' || state.runtime?.phase === 'ready')) status = 'idle';
    }
    const card = buildStreamingCard(ds.session.sessionId, sessionAnchorId(ds), buildTerminalUrl(ds),
      ds.currentTurnTitle || ds.session.title || getCliDisplayName(cli), ds.lastScreenContent ?? '',
      status, cli, ds.displayMode ?? 'hidden', ds.streamCardNonce,
      ds.currentImageKey, false, false, locale, cardUsageLimit(ds), writableTerminalLinkFor(ds));
    scheduleCardPatch(ds, card);
    // 定向补卡首次读取额度时先显示已有数据。窗口返回后仅补同一张卡，避免再等一轮全局扫描。
    if (sessionId && cli === 'codex-app') {
      const cardId = ds.streamCardId;
      void pendingCardQuota(appId)?.then(() => {
        if (cardId !== ds.streamCardId || key !== (ds.streamCardNonce || sessionAnchorId(ds))
          || !listActiveSessions().includes(ds) || ds.session.status !== 'active') return;
        if (sessionCardCodexQuotaNeedsRefresh(config.session.dataDir, sessionId, locale, key)) {
          refreshSessionModelCards(appId, sessionId);
        }
      }).catch(error => logger.debug(`Quota card refresh deferred: ${error}`));
    }
    count++;
  }
  return count;
}

/** 保存设置后立即排队补刷该会话，推理档菜单随新选模型更新。 */
export function requestSessionModelCardRefresh(appId: string, sessionId: string): void {
  setImmediate(() => {
    try { refreshSessionModelCards(appId, sessionId); }
    catch (error) { logger.debug(`Model card refresh deferred: ${error}`); }
  }).unref();
}

/** daemon 启动后延迟刷新，不阻塞首张卡或启动链路。 */
export function startSessionModelCardRefresh(appId: string): void {
  if (started.has(appId)) return;
  started.add(appId);
  setImmediate(() => {
    try { cardModelCatalog(appId); }
    catch (error) { logger.debug(`Codex menu prewarm deferred: ${error}`); }
    try { prewarmSessionCardCodexQuota(config.session.dataDir, appId); }
    catch (error) { logger.debug(`Quota prewarm deferred: ${error}`); }
  }).unref();
  setInterval(() => {
    try { refreshSessionModelCards(appId); }
    catch (error) { logger.debug(`Model card refresh deferred: ${error}`); }
    for (const ds of listActiveSessions()) {
      try { checkArkSession(config.session.dataDir, appId, ds); }
      catch (error) { logger.debug(`Ark session check deferred: ${error}`); }
    }
    void notifyWorkdayBudgetCrossing(appId).catch(() => logger.debug('Workday budget snapshot unavailable'));
  }, 15_000).unref();
}
