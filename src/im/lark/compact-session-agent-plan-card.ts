/** 方舟会话首屏保留当前模型、实测用量和月余，选模与低频数据归到一个折叠区。 */
import { seatModelFor } from '../../services/bytecloud-agent-plan.js';
import { formatStatisticsDuration } from '../../services/codex-session-statistics.js';
import type { SessionAgentPlanView } from '../../services/session-agent-plan.js';
import type { ModelSelection, sessionModelStatus } from '../../services/session-model-store.js';

export interface PlanCardHeader { workingDir: string; state: ReturnType<typeof sessionModelStatus> }

const plain = (content: string) => ({ tag: 'plain_text', content });
const text = (content: string) => ({ tag: 'div', text: plain(content) });
const shortName = (model: string) => ({
  'deepseek-v4.1-flash-1214': 'Flash', 'gpt-6.2-sol': 'Sol', 'gpt-6.2-astra': 'Astra',
} as Record<string, string>)[model] ?? model;
const effortName = new Map([['low', 'L'], ['medium', 'M'], ['high', 'H'], ['xhigh', 'XH'], ['max', 'MAX']]);
const modelName = (model: ModelSelection) => [/^gpt-\d/.test(model.model) ? model.model.slice(4) : shortName(model.model),
  effortName.get(model.effort) ?? model.effort, model.serviceTier === 'priority' ? 'F✓' : undefined].filter(Boolean).join(' ');

function runningTime(state: PlanCardHeader['state']): string | undefined {
  const runtime = state.runtime;
  const started = runtime ? Date.parse(runtime.updatedAt) : NaN;
  const live = runtime?.phase === 'running' && state.runnerAlive && Number.isFinite(started);
  const duration = live ? Date.now() - started : runtime?.metrics?.elapsedMs;
  if (duration === undefined || duration < 0) return;
  return `${live ? '运行' : '上轮'} ${duration >= 60_000 ? formatStatisticsDuration(duration) : Math.floor(duration / 1000) + '秒'}`;
}

export function buildCompactAgentPlanCard(id: string, view: SessionAgentPlanView, header: PlanCardHeader): any[] {
  const { state, workingDir } = header;
  const current = view.current && state.runtime?.selection;
  const desired = state.desired && state.desired.revision !== state.runtime?.revision ? state.desired : undefined;
  const pending = desired && (!current || desired.model !== current.model || desired.effort !== current.effort
    || (desired.serviceTier ?? 'default') !== (current.serviceTier ?? 'default')) ? `${modelName(desired)} 待生效` : undefined;
  const model = current ? modelName(current) : pending ? undefined : '模型待回执';
  const mode = view.adaptive ? '自动降级开' : undefined;
  const count = view.rows.reduce((sum, row) => sum + (row.botQueued ?? 0), 0);
  const created = 'createdAt' in view && view.createdAt ? Date.parse(view.createdAt) : NaN;
  const seconds = 'runtimeSeconds' in view ? view.runtimeSeconds : undefined;
  const duration = seconds === undefined ? runningTime(state) : `运行 ${seconds >= 60 ? formatStatisticsDuration(seconds * 1000) : seconds + '秒'}`;
  const first = [`📁 ${workingDir}`, model, pending, mode].filter(Boolean).join(' · ');
  const time = [Number.isFinite(created) ? `创建 ${formatStatisticsDuration(Date.now() - created)}` : undefined,
    duration, count > 0 ? `排队 ${count}` : undefined].filter(Boolean).join(' · ');
  const usage = [view.tokens, 'context' in view ? view.context : undefined].filter(Boolean).join(' · ');
  const summary = text([first, view.quotaLine, time, usage].filter(Boolean).join('\n'));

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
  const cache = 'cacheDetails' in view ? view.cacheDetails : undefined;
  const breakdown = ['tokenBreakdown' in view ? view.tokenBreakdown : undefined, cache]
    .filter(Boolean).join(' · ');
  const details = [rates.join(' › '), breakdown, ...(view.companyLines ?? []), ...view.cost, view.speed].filter(Boolean);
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
    header: { title: plain('倍率 / 设置'), icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right', icon_expanded_angle: -180 }, elements }] : [summary];
}
