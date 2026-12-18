/** 即时卡的 Agent Plan 面板；飞书原生上下箭头展开，保留精简卡的终端入口。 */
import { agentPlanModelStatus } from '../../services/agent-plan-models.js';
import { rememberAgentPlanCard, sessionAgentPlanView, type SessionAgentPlanView } from '../../services/session-agent-plan.js';

const text = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });

/** 前五档显示真实来源；手动候选明确标记，不能冒充自动降级档位。 */
export function buildAgentPlanElements(id: string, view: SessionAgentPlanView): any[] {
  const details: any[] = [text(view.tokens), text(`${view.catalogLabel} · 排队以请求回执为准`)];
  details.push(...view.rows.slice(0, 5).map((row, index) => text(`${index + 1}. ${row.label}${row.id === view.currentId ? '（当前）' : row.automatic ? '（自动候选）' : '（仅手动）'}\n${agentPlanModelStatus(row)}`)));
  if (view.fresh && view.rootId) {
    const choices = view.rows.filter(row => row.catalog?.quota.state !== 'exhausted' && !row.blocked);
    const options = [
      ...(view.canAutomate ? [{ text: { tag: 'plain_text', content: '自动选模 / 有界降级' }, value: '@adaptive' }] : []),
      ...choices.map(row => ({ text: { tag: 'plain_text', content: row.label }, value: row.id })),
    ];
    const selected = view.adaptive ? '@adaptive' : view.currentId;
    if (options.length) details.push({ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [
      { tag: 'select_static', placeholder: { tag: 'plain_text', content: '切换本会话模型（下一轮生效）' },
      ...(options.some(option => option.value === selected) ? { initial_option: selected } : {}), options,
      value: { action: 'session_agent_model_set', root_id: view.rootId, session_id: id, cli_id: 'codex-app' } },
    ] }] });
  }
  details.push(text('选择模型后固定使用；选择自动选模可恢复降级。仅本会话下一轮生效。'));
  return [...view.billing.map(text), text(`当前模型 · ${agentPlanModelStatus(view.current)} · ${view.queue}`),
    text(view.next ? `下一降级参考：${view.next.label}\n${agentPlanModelStatus(view.next)}${view.adaptive ? '' : ' · 固定模式暂不自动降级'}` : '下一降级参考：暂无可用候选'),
    { tag: 'collapsible_panel', expanded: false,
      header: { title: { tag: 'plain_text', content: `模型与额度 · 前 ${Math.min(5, view.rows.length)} 档 / 切换模型` },
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }, icon_position: 'right', icon_expanded_angle: -180 },
      elements: details }];
}

/** 仅在已有即时卡上追加面板，故障不阻止原有正文和模型信息投递。 */
export function sessionAgentPlanCardElements(dir: string, id: string, card?: string): any[] {
  if (!card) return [];
  try {
    const view = sessionAgentPlanView(dir, id);
    rememberAgentPlanCard(dir, id, card, view);
    return view ? buildAgentPlanElements(id, view) : [];
  } catch { return []; }
}
