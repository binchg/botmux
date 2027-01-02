import { config } from '../../config.js';
import { sessionModelStatus } from '../../services/session-model-store.js';
import type { AvailableSessionModel } from '../../services/session-model-selection.js';
import type { Locale } from '../../i18n/index.js';
import { getSession } from '../../services/session-store.js';
import { modelSwitchPhase, sessionModelCardStatus } from '../../services/session-model-card-status.js';
import { sessionCardStatistics } from '../../services/session-card-statistics.js';
import { sessionCardTaskLocation } from '../../services/session-card-task-context.js';
import { sessionCardCodexQuota } from '../../services/session-card-codex-quota.js';
import { sessionCardCodexFactor } from '../../services/session-card-codex-quota.js';
import { sessionAgentPlanCardElements } from './session-agent-plan-card.js';
import { getBot } from '../../bot-registry.js';
import { stableAgentPlanRoot, executorLabel } from '../../services/agent-plan-provider.js';
import { instantCodexMenu } from './codex-more-menu.js';
import { accountOption, compactAccountModel, dualCardEnv } from '../../services/company-traex.js';

const text = (content: string) => ({ tag: 'div', text: { tag: 'lark_md', content } });
const safe = (value?: string) => value?.replace(/[^\w.:-]/g, '') || '未知';

/** 倍率紧跟模型或档位，放在状态说明之前。 */
function withFactor(label: string, factor?: string): string {
  if (!factor) return label;
  const markers = [' · 已就绪', ' · 候选，待请求', ' · 请求已接受', ' · 运行中', ' · 排队', ' · 已完成', ' · 已停止', ' · 上次', ' · 待回执'];
  const marker = markers.find(item => label.includes(item));
  return marker ? label.replace(marker, ` · ${factor}${marker}`) : `${label} · ${factor}`;
}

export function compactCodexModel(value: { executor?: string; model?: string; effort?: string; serviceTier?: string }): string {
  const model = safe(value.model).replace(/^gpt-/i, '');
  const effort = value.effort
    ? ` ${safe(value.effort).replace('medium', 'M').replace('ultra', 'U').replace('xhigh', 'XH').replace('high', 'H').replace('low', 'L')}`
    : '';
  if (value.executor === 'traex') return model + effort;
  const fast = value.serviceTier === 'priority' ? '√' : value.serviceTier === 'default' ? '×' : '?';
  return `${model}${effort} F${fast}`;
}

/** 按目录、额度、时长和统计排布摘要，窄屏保留完整文字。 */
export function codexSessionCardRows(workingDir: string, model: string, statistics: string[], quota?: string, locale?: Locale, compact = false) {
  // 首次计量可能晚于首卡。首卡只显示已有信息，后续由原卡补齐。
  const measured = locale !== 'en' && !compact && statistics[1] === '— — — —'
    ? [statistics[0].replace(/ 运行—$/, '')] : statistics;
  const rows = [`📁 ${workingDir} · ${model}`, ...(quota ? [quota] : []), ...measured];
  if (compact) return [{ tag: 'div', text: { tag: 'plain_text', content: rows.map(line => line === '— — — —'
    ? '上下文 — · 用量 — · 缓存 — · 工具 —' : line).join('\n') } }];
  return rows.map((content, index) => ({ tag: 'div', text: {
    tag: 'plain_text', content,
    ...(locale !== 'en' && statistics.length && index === rows.length - 1 ? { text_size: 'notation' } : {}),
  } }));
}

function compactPlanCard(appId?: string): boolean {
  if (!appId) return false;
  try { return !!stableAgentPlanRoot({ ...getBot(appId).config.env, BOTMUX_LARK_APP_ID: appId }); }
  catch { return false; }
}

/** 实际回执与待生效配置分别展示；即时卡中的模型信息按窗口限频。 */
export function sessionModelCardElements(sessionId: string, cliId?: string, locale?: Locale, snapshotKey?: string, settings = false): any[] {
  if (cliId !== 'codex-app') return cliId === 'traex'
    ? sessionAgentPlanCardElements(config.session.dataDir, sessionId, snapshotKey) : [];
  const en = locale === 'en';
  try {
    const state = sessionModelStatus(config.session.dataDir, sessionId);
    const current = state.runtime?.selection;
    const session = getSession(sessionId);
    const workingDir = sessionCardTaskLocation(config.session.dataDir, sessionId, state, snapshotKey)
      ?? session?.workingDir ?? (en ? 'Unknown directory' : '目录未知');
    const compact = compactPlanCard(session?.larkAppId);
    const plan = sessionAgentPlanCardElements(config.session.dataDir, sessionId, snapshotKey, compact ? { workingDir, state } : undefined);
    if (compact && plan.length) return plan;
    const dual = !!dualCardEnv(session?.larkAppId);
    const label = (value: NonNullable<typeof current>) => dual ? compactAccountModel(value)
      : `${executorLabel(value.executor)} · ${compactCodexModel(value)}`;
    const quota = snapshotKey ? sessionCardCodexQuota(config.session.dataDir, sessionId, locale ?? 'zh', snapshotKey) : undefined;
    const factor = sessionCardCodexFactor(config.session.dataDir, sessionId);
    const rawStatus = sessionModelCardStatus(config.session.dataDir, sessionId, state, snapshotKey)
      ?? (current ? `${state.runnerAlive ? '' : (en ? 'last ' : '上次 ')}${label(current)}`
        : (en ? 'awaiting receipt' : '待回执'));
    const status = withFactor(rawStatus, factor);
    const change = modelSwitchPhase(state);
    const phase = change === 'applying' ? (en ? ' applying' : ' 切换中')
      : change === 'waiting' ? (en ? ' waiting for safe switch' : ' 等待安全接续') : (en ? ' next' : ' 待生效');
    const pending = state.desired && state.desired.revision !== state.runtime?.revision
      ? ` → ${label(state.desired)}${phase}` : '';
    const lines = sessionCardStatistics(config.session.dataDir, sessionId, state, locale, snapshotKey);
    const summary = codexSessionCardRows(workingDir, status + pending, lines, quota, locale, compact);
    return [...(settings ? summary : instantCodexMenu(summary, session, locale)), ...plan];
  } catch { return [text(en ? 'Model status unavailable' : '模型状态暂不可用')]; }
}

export function sessionModelButton(sessionId: string, actionBase: Record<string, string>, cliId?: string): any[] {
  if (cliId !== 'codex-app') return [];
  return [{ tag: 'button', type: 'default', text: { tag: 'plain_text', content: '⚙️ 本会话模型 / 推理 / Fast' },
    value: { ...actionBase, session_id: sessionId, action: 'session_model_open' } }];
}

export function buildSessionModelCard(sessionId: string, rootId: string, models: AvailableSessionModel[], locale?: Locale): string {
  const state = sessionModelStatus(config.session.dataDir, sessionId);
  const selection = state.desired ?? state.runtime?.selection;
  const selected = models.find(m => !!m.planExec === !!selection?.planExec && (!m.executor || m.executor === selection?.executor)
    && ((m.configName ?? m.model) === selection?.model || m.model === selection?.model));
  const modelKey = (model: AvailableSessionModel) => model.executor && model.id ? model.id : model.configName ?? model.model;
  const base = { session_id: sessionId, root_id: rootId, cli_id: 'codex-app', action: 'session_model_set' };
  const select = (field: string, choices: string[], current?: string) => ({ tag: 'select_static',
    placeholder: { tag: 'plain_text', content: field === 'model' ? '模型' : field === 'effort' ? '推理强度' : 'Fast' },
    ...(current && choices.includes(current) ? { initial_option: current } : {}),
    options: choices.map(value => ({ text: { tag: 'plain_text', content: field === 'serviceTier' ? (value === 'priority' ? 'Fast ON' : 'Fast OFF')
      : field === 'model' ? accountOption(models, value) : value }, value })),
    value: { ...base, field } });
  const elements = [text(`仅修改本会话（${sessionId.slice(0, 8)}）。选择后自动保存，下一轮生效。`),
    ...sessionModelCardElements(sessionId, 'codex-app', locale, undefined, true),
    { tag: 'action', actions: [select('model', [...new Set(models.map(modelKey))], selected ? modelKey(selected) : selection?.model)] }];
  if (selected && !selected.planExec) elements.push({ tag: 'action', actions: [
    select('effort', selected.supportedReasoningEfforts.map(e => e.reasoningEffort), selection?.effort),
    ...(selected.companyRoute ? [] : [select('serviceTier', ['default', ...(selected.serviceTiers?.some(t => t.id === 'priority') ? ['priority'] : [])], selection?.serviceTier)]),
  ] });
  return JSON.stringify({ config: { wide_screen_mode: true }, header: { template: 'blue',
    title: { tag: 'plain_text', content: '⚙️ 本会话模型配置' } }, elements });
}
