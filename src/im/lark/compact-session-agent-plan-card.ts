/** 方舟会话首屏保留当前模型、实测用量和月余，选模与低频数据归到一个折叠区。 */
import { seatModelFor } from '../../services/bytecloud-agent-plan.js';
import type { SessionAgentPlanView } from '../../services/session-agent-plan.js';
import type { sessionModelStatus } from '../../services/session-model-store.js';

export interface PlanCardHeader { workingDir: string; state: ReturnType<typeof sessionModelStatus> }

const plain = (content: string) => ({ tag: 'plain_text', content });
const text = (content: string) => ({ tag: 'div', text: plain(content) });
const shortName = (model: string) => ({
  'deepseek-v4.1-flash-1214': 'Flash', 'gpt-6.2-sol': 'Sol', 'gpt-6.2-astra': 'Astra',
} as Record<string, string>)[model] ?? model;

function runningTime(state: PlanCardHeader['state']): string | undefined {
  const runtime = state.runtime;
  const started = runtime ? Date.parse(runtime.updatedAt) : NaN;
  if (runtime?.phase !== 'running' || !state.runnerAlive || !Number.isFinite(started)) return;
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  return `运行 ${seconds >= 60 ? Math.floor(seconds / 60) + '分' : seconds + '秒'}`;
}

export function buildCompactAgentPlanCard(id: string, view: SessionAgentPlanView, header: PlanCardHeader): any[] {
  const { state, workingDir } = header;
  const current = view.current && state.runtime?.selection;
  const desired = state.desired?.revision !== state.runtime?.revision ? state.desired : undefined;
  const model = current ? `${shortName(current.model)} ${current.effort}` : '模型待回执';
  const pending = desired ? `${shortName(desired.model)} ${desired.effort} 待生效` : undefined;
  const mode = view.adaptive ? '自动降级开' : undefined;
  const count = view.rows.reduce((sum, row) => sum + (row.botQueued ?? 0), 0);
  const activity = [runningTime(state), view.tokens, count > 0 ? `本地排队 ${count}` : undefined].filter(Boolean).join(' · ');
  const first = [`📁 ${workingDir}`, model, pending, mode].filter(Boolean).join(' · ');
  const summary = text([first, activity, view.quotaLine].filter(Boolean).join('\n'));

  const order = 'modelOrder' in view ? view.modelOrder : undefined;
  const rank = (name: string) => {
    const index = order?.indexOf(name) ?? -1;
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const rows = [...view.rows].sort((a, b) => rank(a.model.model) - rank(b.model.model));
  const rates = rows.map(row => {
    const name = shortName(row.model.model);
    const factor = seatModelFor(view.factors, row.model.model)?.factor;
    return [name, factor, row.blocked ? '冷却' : undefined].filter(Boolean).join(' ');
  });
  const details = [rates.join(' › '), 'tokenDetails' in view ? view.tokenDetails : undefined,
    ...(view.companyLines ?? []), ...view.cost, view.speed].filter(Boolean);
  const elements: any[] = details.length ? [text(details.join('\n'))] : [];
  if (view.fresh && view.rootId && view.canSwitch !== false) {
    const choices = rows.filter(row => row.catalog?.quota.state !== 'exhausted' && !row.blocked);
    const options = choices.flatMap(row => row.model.supportedReasoningEfforts.map(({ reasoningEffort: effort }) => ({
      text: plain(`${shortName(row.model.model)} ${effort}${effort === row.model.defaultReasoningEffort ? ' · 默认' : ''}`),
      value: `${row.id}@${effort}`,
    })));
    if (view.adaptive) options.push({ text: plain('关闭自动降级'), value: '@sticky' });
    else if (view.canAutomate) options.push({ text: plain('开启自动降级'), value: '@adaptive' });
    if (options.length) elements.push({ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [{
      tag: 'select_static', placeholder: plain('模型 / 推理档 · 下轮生效'), options,
      value: { action: 'session_agent_model_set', root_id: view.rootId, session_id: id, cli_id: 'codex-app' },
    }] }] });
  }
  return elements.length ? [summary, { tag: 'collapsible_panel', expanded: false,
    header: { title: plain('模型设置 / 用量'), icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right', icon_expanded_angle: -180 }, elements }] : [summary];
}
