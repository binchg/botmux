/** 原生折叠、权限边界和真实会话写入；点击不会替换正在更新的即时卡。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const f = vi.hoisted(() => ({ view: undefined as any, allowed: vi.fn(() => false) }));
vi.mock('../src/services/session-agent-plan.js', () => ({ sessionAgentPlanView: () => f.view, rememberAgentPlanCard: vi.fn() }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ canOperate: f.allowed }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => ({ config: {}, resolvedAllowedUsers: [] }), getAllBots: () => [] }));
vi.mock('../src/i18n/index.js', async original => ({ ...await original<object>(), localeForBot: () => 'zh' }));
import { config } from '../src/config.js';
import { readSessionModel, sessionModelStatus, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { buildAgentPlanElements, sessionAgentPlanCardElements } from '../src/im/lark/session-agent-plan-card.js';
import { handleAgentPlanModelAction } from '../src/im/lark/session-agent-plan-action.js';
import { checkCardActionPermission } from '../src/im/lark/card-action-permissions.js';
import { CARD_ACTION_UNHANDLED } from '../src/im/lark/card-action-context.js';
import { customizeSessionCard } from '../src/services/session-card-customization.js';
import { agentPlanModels } from '../src/services/agent-plan-models.js';
import { redactOutboundContent } from '../src/im/lark/outbound-redaction.js';

const original = config.session.dataDir;
let dir: string;
const selection = { executor: 'traex' as const, model: 'gpt-a', effort: 'xhigh', serviceTier: 'default', routingMode: 'adaptive' as const };
const ctx = (option = 'traex:deepseek'): any => ({ actionType: 'session_agent_model_set', larkAppId: 'target', operatorOpenId: 'operator',
  value: { action: 'session_agent_model_set', session_id: 'one', root_id: 'root' }, action: { option },
  ds: { larkAppId: 'target', session: { sessionId: 'one', status: 'active', cliId: 'codex-app' }, worker: { send: vi.fn() } } });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plan-card-')); config.session.dataDir = dir;
  const choices = agentPlanModels(['gpt-a', 'deepseek'].map(model => ({ model, displayName: model,
    efforts: model === 'gpt-a' ? ['xhigh'] : ['high', 'max'], quota: { state: 'unknown' } })), undefined, {}, ['gpt-a'], selection);
  f.view = { ...choices, appId: 'target', rootId: 'root', fresh: true, canAutomate: true, adaptive: true,
    currentId: 'traex:gpt-a', current: choices.rows[0], billing: ['Agent Plan $1,500/月', '已用 — · 剩余 —'],
    queue: '本轮无排队回执', catalogLabel: '目录 03:00 UTC', tokens: '当前线程 Token · 输入 100 · 输出 30',
    quotaLine: 'TraeX 内部周额度 · 剩余 100%（300/300）', cost: ['本线程参考 $1.50'],
    traexRows: choices.rows.map(row => ({ id: row.id, label: row.label, status: '本 bot 排队 0', price: '参考 $/百万 Token：入 1 / 出 2' })) };
  f.allowed.mockReset().mockReturnValue(false);
  const request = writeSessionModel(dir, 'one', selection);
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'running', revision: request.revision, selection });
});
afterEach(() => { config.session.dataDir = original; rmSync(dir, { recursive: true, force: true }); });

it('上下箭头展开候选和模型下拉，精简卡定制保留内部控件', () => {
  const elements = buildAgentPlanElements('one', f.view);
  const panel = elements.find(row => row.tag === 'collapsible_panel');
  expect(panel).toMatchObject({ expanded: false, header: { icon_position: 'right', icon_expanded_angle: -180 } });
  const card = JSON.stringify({ elements: [{ tag: 'div', text: { content: '📁 /repo' } }, ...elements,
    { tag: 'action', actions: [{ tag: 'button', multi_url: { url: 'https://host/s/one' } }] }] });
  const customized = JSON.parse(customizeSessionCard(card, { compactButtons: true, collapseActions: true }));
  const retained = customized.elements.find((row: any) => row.header?.title?.content?.startsWith('模型与额度'));
  expect(retained).toEqual(panel);
  expect(JSON.stringify(retained)).toContain('session_agent_model_set');
  expect(JSON.stringify(retained)).toContain('traex:deepseek');
});

it('方舟套餐摘要合并段落，保留额度数字、当前模型和原选项', () => {
  const view = { ...f.view, explicitFallbackOnly: true, planSource: '方舟套餐', adaptive: false,
    billing: ['方舟 Agent Plan · 两个驱动共用套餐额度'], cost: ['本线程参考 $1.50'],
    quotaLine: '已用 $2.07 · 剩余 $481.81 / $483.87 · 01/01 00:00 重置',
    queue: '上游排队人数未提供' };
  const elements = buildAgentPlanElements('one', view);
  expect(elements).toHaveLength(2);
  expect(elements[0].text.content.split('\n')).toEqual([
    view.billing[0], view.cost[0], view.quotaLine, `当前模型 · ${view.current.label} · ${view.queue}`,
    '固定当前模型 · 可手动切换或开启自动降级',
  ]);
  expect(elements[1].tag).toBe('collapsible_panel');
  expect(JSON.stringify(elements[1])).toContain('session_agent_model_set');
});

it('旧目录保留可见状态但不提供模型切换控件', () => {
  f.view.fresh = false;
  expect(JSON.stringify(buildAgentPlanElements('one', f.view))).not.toContain('select_static');
  const result = handleAgentPlanModelAction(ctx());
  expect(result.toast.type).toBe('error');
  expect(readSessionModel(dir, 'one')?.model).toBe('gpt-a');
});

it('精简卡首屏去重，模型与当前推理档分开，真实按钮载荷不被防泄露规则改写', () => {
  Object.assign(f.view, { explicitFallbackOnly: true, planSource: '方舟套餐', adaptive: false,
    quotaLine: '月已用 $2.15 · 剩余 $481.72 · 总额 $483.87 · 9天刷新', tokens: '话题 18.88M Token · 估 $0.31 · 命中 98.9%',
    tokenBreakdown: '入 18.78M · 出 99.93K', createdAt: '2026-01-01T00:00:00Z', runtimeSeconds: 120,
    queue: '上游排队人数未提供', cacheDetails: '缓存 18,560,384 Token', companyLines: ['日均 $0.10 · 月末估 $3.10'] });
  writeSessionModelRuntime(dir, { sessionId: 'one', pid: process.pid, phase: 'ready', selection });
  const elements = sessionAgentPlanCardElements(dir, 'one', 'stream-card', { workingDir: 'repo', state: sessionModelStatus(dir, 'one') });
  expect(elements[0].text.content.split('\n')).toEqual([
    '📁 repo · TraeX · gpt-a XH', f.view.quotaLine, expect.stringMatching(/^创建 .+ · 运行 2分$/), f.view.tokens,
  ]);
  const panel = elements[1];
  expect(panel).toMatchObject({ tag: 'collapsible_panel', expanded: false });
  const rendered = JSON.stringify({ elements });
  expect(redactOutboundContent(rendered)).toBe(rendered);
  const selectors = panel.elements.find((row: any) => row.tag === 'column_set').columns.map((column: any) => column.elements[0]);
  expect(selectors).toHaveLength(2);
  expect(selectors[0].options.map((option: any) => option.value)).toEqual(['traex:gpt-a', 'traex:deepseek', '@adaptive']);
  expect(selectors[1].options.map((option: any) => option.value)).toEqual(['xhigh']);
  expect(rendered.match(/月已用/g)).toHaveLength(1);
  expect(rendered.match(/出 99.93K/g)).toHaveLength(1);
  expect(rendered).toContain('入 18.78M · 出 99.93K · 缓存 18,560,384 Token');
  expect(rendered.match(/命中 98.9%/g)).toHaveLength(1);
  expect(rendered).not.toContain('上游排队人数未提供');
  expect(handleAgentPlanModelAction(ctx('traex:deepseek')).toast.type).toBe('success');
  const stale = { ...ctx('xhigh'), value: selectors[1].value };
  expect(handleAgentPlanModelAction(stale).toast.type).toBe('error');
  const refreshed = sessionAgentPlanCardElements(dir, 'one', 'stream-card', { workingDir: 'repo', state: sessionModelStatus(dir, 'one') });
  const effort = refreshed[1].elements.find((row: any) => row.tag === 'column_set').columns[1].elements[0];
  expect(effort.options.map((option: any) => option.value)).toEqual(['high', 'max']);
  expect(handleAgentPlanModelAction({ ...ctx('max'), value: effort.value }).toast.type).toBe('success');
  expect(handleAgentPlanModelAction(ctx('traex:deepseek@invalid')).toast.type).toBe('error');
  expect(readSessionModel(dir, 'one')).toMatchObject({ model: 'deepseek', effort: 'max', routingMode: 'fixed' });
});

/** 核验下拉展示与真实回传的接入点，不能把原会话的 xhigh 带到套餐模型。 */
it.each([['kimi-k3.1-pro-ap', 'Kimi K3.1 Pro'], ['glm-5.4-ap', 'GLM 5.4']])('套餐卡片选择 %s 使用 max', (model, label) => {
  const route = { executor: 'traex' as const, model, policyModel: model.replace(/-ap$/, ''), effort: 'max',
    efforts: ['low', 'medium', 'high', 'max'] };
  const options = agentPlanModels([], { routes: [route], plan: true, maxAttempts: 1, cooldownMs: 1000 },
    {}, [], undefined, Date.now(), { policyOnly: true });
  f.view.rows.push(...options.rows);
  Object.assign(f.view, { explicitFallbackOnly: true, planSource: '方舟套餐', adaptive: false });
  const elements = sessionAgentPlanCardElements(dir, 'one', 'stream-card', { workingDir: 'repo', state: sessionModelStatus(dir, 'one') });
  const selector = elements[1].elements.find((row: any) => row.tag === 'column_set').columns[0].elements[0];
  const choice = selector.options.find((item: any) => item.text.content === 'TraeX · ' + label);
  expect(choice.value).toBe('traex:' + model);
  expect(handleAgentPlanModelAction(ctx(choice.value)).toast.type).toBe('success');
  expect(readSessionModel(dir, 'one')).toMatchObject({ model, effort: 'max', executor: 'traex', routingMode: 'fixed' });
});

it('手动选新目录中的 DeepSeek 调整推理档位，下轮生效且保留其它会话', () => {
  const other = writeSessionModel(dir, 'two', selection);
  const result = handleAgentPlanModelAction(ctx());
  expect(result.toast.type).toBe('success');
  expect(result.card).toBeUndefined();
  expect(readSessionModel(dir, 'one')).toMatchObject({ executor: 'traex', model: 'deepseek', effort: 'high', routingMode: 'fixed' });
  expect(readSessionModel(dir, 'two')).toEqual(other);
  expect(handleAgentPlanModelAction(ctx('@adaptive')).toast.type).toBe('success');
  expect(readSessionModel(dir, 'one')?.routingMode).toBe('adaptive');
});

it.each(['other-bot', 'other-session', 'closed', 'exhausted', 'unknown'])('拒绝不可用与越界动作 %s', mode => {
  const context = ctx();
  if (mode === 'other-bot') context.ds.larkAppId = 'other';
  if (mode === 'other-session') context.value.session_id = 'two';
  if (mode === 'closed') context.ds.session.status = 'closed';
  if (mode === 'exhausted') f.view.rows[1].catalog.quota.state = 'exhausted';
  if (mode === 'unknown') context.action.option = 'traex:invented';
  expect(handleAgentPlanModelAction(context).toast.type).toBe('error');
  expect(readSessionModel(dir, 'one')?.model).toBe('gpt-a');
});

it('新增下拉动作必须经过现有操作者权限校验', async () => {
  const context = ctx(); context.activeSessions = new Map([['root::target', context.ds]]);
  expect(await checkCardActionPermission(context)).not.toBe(CARD_ACTION_UNHANDLED);
  expect(f.allowed).toHaveBeenCalledWith('target', undefined, 'operator');
  f.allowed.mockReturnValue(true);
  expect(await checkCardActionPermission(context)).toBe(CARD_ACTION_UNHANDLED);
});
