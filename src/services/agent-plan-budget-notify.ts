/** 只向已解析的方舟机器人唯一管理员发送已跨线窗口的合并提醒。 */
import { getBot } from '../bot-registry.js';
import { sendUserMessage } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import { stableAgentPlanRoot } from './agent-plan-provider.js';
import { budgetMoney, claimWorkdayBudget, readWorkdayBudget, recordWorkdayBudgetNotice, workdayBudgetHits } from './agent-plan-workday-budget.js';

export async function notifyWorkdayBudgetCrossing(appId: string, now = Date.now()): Promise<void> {
  const bot = getBot(appId);
  const root = stableAgentPlanRoot({ ...bot.config.env, BOTMUX_LARK_APP_ID: appId });
  const owners = bot.resolvedAllowedUsers;
  if (!root || owners.length !== 1 || !/^ou_[a-z\d]+$/i.test(owners[0])) return;
  const snapshot = readWorkdayBudget(root, appId, now);
  if (!snapshot) return;
  const hits = workdayBudgetHits(snapshot, now).filter(hit => claimWorkdayBudget(root, hit, 'notice', now));
  if (!hits.length) return;
  const windows = hits.map(hit => `${hit.kind === 'day' ? '今日' : '本小时'} ${budgetMoney(hit.used, hit.limit)}`);
  try {
    const message = await sendUserMessage(appId, owners[0], `陈陈x · 方舟预算超限\n${windows.join(' · ')}\n并行 ${snapshot.concurrent} 个话题 · 继续监控并提示主要消耗会话收敛。\nhttps://xsfm-dev.byted.org/ark/?view=telemetry`);
    for (const hit of hits) recordWorkdayBudgetNotice(root, hit, message);
  } catch {
    for (const hit of hits) recordWorkdayBudgetNotice(root, hit);
    logger.warn(`[agent-plan-budget] scoped notification failed: ${hits.map(hit => hit.kind).join(',')}`);
  }
}
