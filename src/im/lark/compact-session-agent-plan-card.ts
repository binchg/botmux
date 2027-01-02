/** 方舟会话首屏保留当前模型、实测用量和月余，选模与低频数据归到一个折叠区。 */
import { seatModelFor } from '../../services/bytecloud-agent-plan.js';
import { formatStatisticsDuration } from '../../services/codex-session-statistics.js';
import type { SessionAgentPlanView } from '../../services/session-agent-plan.js';
import { agentPlanRouteKey } from '../../services/agent-plan-models.js';
import { executorLabel } from '../../services/agent-plan-provider.js';
import type { ModelSelection, sessionModelStatus } from '../../services/session-model-store.js';

export interface PlanCardHeader { workingDir: string; state: ReturnType<typeof sessionModelStatus> }

const plain = (content: string) => ({ tag: 'plain_text', content });
const text = (content: string) => ({ tag: 'div', text: plain(content) });
const shortName = (model: string) => ({
  'deepseek-v4.1-flash-1214': '4.1 Flash', 'gpt-6.2-sol': '6.2 Sol', 'gpt-6.2-astra': '6.2 Astra', 'gpt-6.2-astra-ap': '6.2 Astra',
  'doubao-seed-code-ultrafast': 'Seed UltraFast',
  'kimi-k3.1-pro-ap': 'Kimi K3.1 Pro', 'glm-5.4-ap': 'GLM 5.4',
} as Record<string, string>)[model] ?? model;
const effortName = new Map([['low', 'L'], ['medium', 'M'], ['high', 'H'], ['xhigh', 'XH'], ['max', 'MAX']]);
/** 模型名前显式标注执行器，区分 TraeX 与原生 Codex / DeepSeek Harness 驱动。 */
const modelName = (model: ModelSelection) => [executorLabel(model.executor),
  [/^gpt-\d/i.test(model.model) ? model.model.slice(4).replace(/-ap$/i, '') : shortName(model.model),
    effortName.get(model.effort) ?? model.effort, model.serviceTier === 'priority' ? 'F✓' : undefined].filter(Boolean).join(' ')]
  .filter(Boolean).join(' · ');

const optionFor = (label: string, value: string) => ({ text: plain(label), value });
const selectionColumn = (placeholder: string, options: ReturnType<typeof optionFor>[], value: object, initial?: string) => ({
  tag: 'column', width: 'weighted', weight: 1, elements: [{
    tag: 'select_static', placeholder: plain(placeholder), options, value,
    ...(initial && options.some(row => row.value === initial) ? { initial_option: initial } : {}),
  }],
});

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
  const currentFactor = current ? seatModelFor(view.factors, current.model)?.factor : undefined;
  const model = current ? [modelName(current), currentFactor].filter(Boolean).join(' · ')
    : pending ? undefined : '模型待回执';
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
  const guard = 'usageGuard' in view && view.usageGuard ? {
    steered: '用量异常 · 已提醒当前模型收敛', 'next-user-turn': '用量异常 · 下次追问时附上收敛提醒',
    acknowledged: '用量异常 · 收敛提醒已送达', unavailable: '用量异常 · 同轮提醒未送达',
  }[view.usageGuard.result] : undefined;
  const workday = 'workdayBudget' in view ? view.workdayBudget : undefined;
  const details = [rates.join(' › '), breakdown, workday, ...(view.companyLines ?? []), ...view.cost, view.speed, guard].filter(Boolean);
  const elements: any[] = details.length ? [text(details.join('\n'))] : [];
  if (view.fresh && view.rootId && view.canSwitch !== false) {
    const choices = rows.filter(row => row.catalog?.quota.state !== 'exhausted' && !row.blocked);
    const selected = view.adaptive ? current : state.desired ?? current;
    const active = selected ? choices.find(row => row.id === agentPlanRouteKey(selected)) : choices[0];
    const base = { action: 'session_agent_model_set', root_id: view.rootId, session_id: id, cli_id: 'codex-app' };
    const models = choices.map(row => optionFor(`${executorLabel(row.model.executor)} · ${shortName(row.model.model)}`, row.id));
    if (view.adaptive) models.push(optionFor('关闭自动降级', '@sticky'));
    else if (view.canAutomate) models.push(optionFor('开启自动降级', '@adaptive'));
    const columns = models.length ? [selectionColumn('模型 · 下轮生效', models, base, active?.id)] : [];
    if (active) {
      const levels = active.model.supportedReasoningEfforts.map(({ reasoningEffort: effort }) =>
        optionFor(effort === active.model.defaultReasoningEffort ? `${effort} · 默认` : effort, effort));
      if (levels.length) columns.push(selectionColumn('推理档', levels,
        { ...base, route_id: active.id, bound_effort: '1' }, selected?.effort ?? active.model.defaultReasoningEffort));
    }
    if (columns.length) elements.push({ tag: 'column_set', columns });
  }
  return elements.length ? [summary, { tag: 'collapsible_panel', expanded: false,
    header: { title: plain('倍率 / 设置'), icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right', icon_expanded_angle: -180 }, elements }] : [summary];
}
