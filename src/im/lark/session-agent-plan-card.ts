/** 即时卡的 Agent Plan 面板；飞书原生上下箭头展开，保留精简卡的终端入口。 */
import { seatModelFor } from '../../services/bytecloud-agent-plan.js';
import { agentPlanModelStatus } from '../../services/agent-plan-models.js';
import { rememberAgentPlanCard, sessionAgentPlanView, type SessionAgentPlanView } from '../../services/session-agent-plan.js';
import { buildCompactAgentPlanCard, type PlanCardHeader } from './compact-session-agent-plan-card.js';

const text = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });

/** 展开列出全部 TraeX 模型与单价；切换仍使用现有通道限制和自动降级规则。 */
export function buildAgentPlanElements(id: string, view: SessionAgentPlanView): any[] {
  const stable = 'explicitFallbackOnly' in view && view.explicitFallbackOnly;
  const details: any[] = [text(view.tokens), text(view.planSource ? view.catalogLabel : `${view.catalogLabel} · 队列为全局数据，本 bot 排队仅统计本机器人请求`)];
  if (view.speed) details.push(text(view.speed));
  if (view.companyLines) details.push(...view.companyLines.map(text));
  if (view.priority) details.push(...view.priority.map(text));
  details.push(...view.traexRows.map((row, index) => text(`${index + 1}. ${row.label}${row.current ? '（当前）' : ''}${row.restricted ? '（受管网关限定）' : ''}\n${row.status}${row.factor ? ` · 方舟倍率 ${row.factor}` : ''}\n${row.price}`)));
  if (view.planSource) details.push(...view.rows.map(row => {
    const factor = seatModelFor(view.factors, row.model.model)?.factor;
    return text(`${row.label}\n${row.blocked ? '暂时冷却' : '可尝试'}${factor ? ` · 方舟倍率 ${factor}` : ''} · 上游队列未知 · 本地排队 ${row.botQueued ?? 0}`);
  }));
  if (view.fresh && view.rootId && view.canSwitch !== false) {
    const choices = view.rows.filter(row => row.catalog?.quota.state !== 'exhausted' && !row.blocked);
    const options = [
      ...(stable ? [{ text: { tag: 'plain_text', content: '保持当前模型' }, value: '@sticky' }] : []),
      ...(view.canAutomate ? [{ text: { tag: 'plain_text', content: stable ? '开启本会话自动降级' : '自动选模 / 有界降级' }, value: '@adaptive' }] : []),
      ...choices.map(row => ({ text: { tag: 'plain_text', content: `${row.label}${row.catalog?.loadPercent === undefined ? '' : ` · 负载${row.catalog.loadPercent}%`}` }, value: row.id })),
    ];
    const selected = view.adaptive ? '@adaptive' : stable ? '@sticky' : view.currentId;
    if (options.length) details.push({ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [
      { tag: 'select_static', placeholder: { tag: 'plain_text', content: '切换本会话模型（下一轮生效）' },
      ...(options.some(option => option.value === selected) ? { initial_option: selected } : {}), options,
      value: { action: 'session_agent_model_set', root_id: view.rootId, session_id: id, cli_id: 'codex-app' } },
    ] }] });
    if (stable) for (const row of choices) {
      const levels = row.model.supportedReasoningEfforts;
      if (levels.length < 2) continue;
      details.push({ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [{
        tag: 'select_static', placeholder: { tag: 'plain_text', content: `${row.model.displayName ?? row.model.model} · 推理档位` },
        options: levels.map(({ reasoningEffort: effort }) => ({ text: { tag: 'plain_text', content: effort === row.model.defaultReasoningEffort ? `${effort}（默认）` : effort }, value: effort })),
        value: { action: 'session_agent_model_set', root_id: view.rootId, session_id: id, cli_id: 'codex-app', route_id: row.id },
      }] }] });
    }
  }
  if (view.canSwitch !== false) details.push(text('模型设置在本会话下一轮生效。'));
  const summary = [...view.billing, ...view.cost, view.quotaLine,
    `当前模型 · ${view.planSource ? view.current?.label ?? '等待首轮回执' : agentPlanModelStatus(view.current)} · ${view.queue}`,
    stable && !view.adaptive ? '固定当前模型 · 可手动切换或开启自动降级'
      : view.next ? `下一降级参考：${view.next.label}\n${agentPlanModelStatus(view.next)}${view.adaptive ? '' : ' · 固定模式暂不自动降级'}` : '下一降级参考：暂无可用候选'];
  return [...(stable && view.planSource ? [text(summary.join('\n'))] : summary.map(text)),
    { tag: 'collapsible_panel', expanded: false,
      header: { title: { tag: 'plain_text', content: `模型与额度 · 全部 ${view.planSource ? view.rows.length : view.traexRows.length} 个 ${view.planSource ?? 'TraeX'} / 切换模型` },
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }, icon_position: 'right', icon_expanded_angle: -180 },
      elements: details }];
}

/** 仅在已有即时卡上追加面板，故障不阻止原有正文和模型信息投递。 */
export function sessionAgentPlanCardElements(dir: string, id: string, card?: string, header?: PlanCardHeader): any[] {
  if (!card) return [];
  try {
    const view = sessionAgentPlanView(dir, id);
    rememberAgentPlanCard(dir, id, card, view);
    if (header && view && 'explicitFallbackOnly' in view && view.explicitFallbackOnly) return buildCompactAgentPlanCard(id, view, header);
    return view ? buildAgentPlanElements(id, view) : [];
  } catch { return []; }
}
