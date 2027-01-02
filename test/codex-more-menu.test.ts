/** 雪球双卡回归。用隔离会话和模拟目录验证菜单、权限、保存与回复正文。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { cardModelCatalog } from '../src/services/codex-card-models.js';
import { customizeSessionCard } from '../src/services/session-card-customization.js';
import { formatSessionModelReplyParts } from '../src/services/session-model-reply-budget.js';
import { readSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { buildMarkdownCard, buildTitledMarkdownCard } from '../src/im/lark/md-card.js';
import { privateCardContent } from '../src/im/lark/outbound-privacy.js';
import { rememberCodexReply } from '../src/im/lark/codex-reply-menu.js';
import { handleSessionModelAction } from '../src/im/lark/session-model-card-action.js';
import { checkCardActionPermission } from '../src/im/lark/card-action-permissions.js';
import { CARD_ACTION_UNHANDLED } from '../src/im/lark/card-action-context.js';
import { sessionModelCardNeedsRefresh } from '../src/services/session-model-card-status.js';

const f = vi.hoisted(() => ({
  session: { sessionId: 'session-a', rootMessageId: 'root', larkAppId: 'snow', cliId: 'codex-app',
    status: 'active', chatId: 'chat', workingDir: '/work', scope: 'thread', ownerOpenId: 'ou_owner' },
  refresh: vi.fn(), canOperate: vi.fn(),
  botConfig: { cliId: 'codex-app' } as { cliId: string; env?: Record<string, string>; chatGrants?: Record<string, string[]> },
  models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'].map(model => ({
    model, defaultReasoningEffort: 'medium', serviceTiers: [{ id: 'priority' }],
    supportedReasoningEfforts: ['medium', 'xhigh', ...(model === 'gpt-6.3-astra' ? ['persistent'] : [])]
      .map(reasoningEffort => ({ reasoningEffort })),
  })),
}));
vi.mock('../src/services/session-store.js', () => ({ getSession: () => f.session }));
vi.mock('../src/services/traex-model-catalog.js', async original => ({
  ...await original<typeof import('../src/services/traex-model-catalog.js')>(),
  fetchTraexCatalog: async () => ['deepseek-v4.1-flash-1214', 'gpt-6.2-sol', 'kimi-k3.1-pro-ap', 'glm-5.4-ap'].map(model =>
    ({ model, internalQuotaApplies: false, efforts: ['high', 'xhigh', 'max'] })),
}));
vi.mock('../src/services/codex-app-threads.js', () => ({
  readCodexAppModelSetup: async () => ({ models: f.models, defaults: { model: 'gpt-6.3-astra' } }),
  listCodexAppModels: async () => f.models,
}));
vi.mock('../src/services/session-model-card-refresh.js', () => ({ requestSessionModelCardRefresh: f.refresh }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ canOperate: f.canOperate }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({ config: f.botConfig }),
}));

const original = config.session.dataDir;
const prefs = { codexModelMenu: true, collapseActions: true, compactButtons: true, modelInCard: true };
const selection = { executor: 'codex-app' as const, model: 'gpt-6.3-astra', effort: 'xhigh', serviceTier: 'default', hookTrust: 'review' as const };

beforeEach(async () => {
  vi.stubEnv('MIXED_MODEL_ROUTES_FILE', undefined);
  vi.stubEnv('BOTMUX_BOT_INDEX', '2');
  f.botConfig = { cliId: 'codex-app' };
  f.refresh.mockClear();
  const dir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'codex-more-'));
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { snow: prefs } }));
  writeSessionModelRuntime(dir, { sessionId: 'session-a', pid: process.pid, phase: 'running', selection });
  await cardModelCatalog('snow')?.pending;
});
afterEach(() => {
  rmSync(config.session.dataDir, { recursive: true, force: true });
  config.session.dataDir = original;
  vi.unstubAllEnvs();
});

/** 贯穿真实的正文格式化、卡片构建和脱敏步骤，回调参数由实际卡片读取。 */
function finalCard() {
  const parts = formatSessionModelReplyParts(config.session.dataDir, 'session-a', '**原回复**', true);
  return privateCardContent(buildMarkdownCard(parts.text, 'recipient', 'brand', 'zh', [], parts.footerModel));
}

function instantCard() {
  const raw = buildStreamingCard('session-a', 'root', 'https://terminal/s/session-a', '任务', '', 'idle',
    'codex-app', 'hidden', 'nonce');
  return JSON.parse(privateCardContent(customizeSessionCard(raw, prefs)));
}

async function instantField(field: string) {
  const menu = instantCard().elements.at(-1).columns[1].elements[0];
  expect((await handleSessionModelAction(callback(menu, field))).toast.type).toBe('info');
  const control = instantCard().elements.at(-2).columns[0].elements[0];
  expect(control).toMatchObject({ tag: 'select_static', value: { field } });
  return control;
}

function callback(select: any, option: string) {
  const value = select.value ?? select.behaviors[0].value;
  return { actionType: value.action, value, action: { option, value }, rootId: value.root_id,
    larkAppId: 'snow', cardMessageId: 'msg-a', ds: { larkAppId: 'snow', chatId: 'chat', session: { ...f.session }, scope: f.session.scope } } as any;
}

it('双账户即时卡和最终卡均能显式换回个人模型，公司模型不显示 Fast', async () => {
  f.botConfig.env = { TRAEX_COMPANY_MENU_APP_ID: 'snow' };
  await cardModelCatalog('snow')?.pending;
  writeSessionModelRuntime(config.session.dataDir, { sessionId: 'session-a', pid: process.pid, phase: 'running', turnId: 'cx',
    selection: { ...selection, serviceTier: 'priority' } });
  expect(JSON.stringify(instantCard())).toContain('Cx · 6.3a XH F√');
  expect(finalCard()).toContain('brand · Cx 6.3a XH F√· <at id=recipient></at>');
  expect(finalCard()).not.toContain('发送给');
  writeSessionModelRuntime(config.session.dataDir, { sessionId: 'session-a', pid: process.pid, phase: 'ready', selection });
  const model = await instantField('model');
  expect(model.placeholder.content).toBe('模型');
  expect(model.options.map((o: any) => o.text.content)).toEqual([
    'Cx 6.3a', 'Cx 6.2s', 'Tx Ark DeepSeek V4.1 Flash', 'Tx Ark 6.2s', 'Tx Ark Kimi K3.1 Pro', 'Tx Ark GLM 5.4',
  ]);
  expect((await handleSessionModelAction(callback(model, 'traex:gpt-6.2-sol'))).toast.type).toBe('success');
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ executor: 'traex', model: 'gpt-6.2-sol', effort: 'max' });
  const identityParts = (text: string) => formatSessionModelReplyParts(config.session.dataDir, 'session-a', text, true);
  expect(identityParts('上轮').footerModel).not.toHaveProperty('label');
  writeSessionModelRuntime(config.session.dataDir, { sessionId: 'session-a', pid: process.pid, phase: 'completed', turnId: 'old',
    selection: { executor: 'codex-app', model: 'gpt-6.2-sol', effort: 'xhigh', serviceTier: 'priority' } });
  expect(identityParts('上轮').footerModel).toMatchObject({ label: 'Cx 6.2s XH F√' });
  expect(identityParts('> **TraeX · GPT-6.2-Sol · max**\n\n本轮').footerModel).toMatchObject({ label: 'Tx Ark 6.2s Max' });
  expect(formatSessionModelReplyParts(config.session.dataDir, 'session-a',
    '> **TraeX · GPT-6.2-Sol · xhigh · 排队中**\n\n进度').text).toBe('> **Tx Ark · 6.2s XH · 排队中**\n\n进度');
  const levels = await instantField('effort');
  expect(levels.options.map((o: any) => o.value)).toEqual(['xhigh', 'max']);
  expect((await handleSessionModelAction(callback(levels, 'xhigh'))).toast.type).toBe('success');
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ executor: 'traex', effort: 'xhigh' });
  expect((await handleSessionModelAction(callback(model, 'gpt-6.2-sol'))).toast.type).toBe('success');
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ executor: 'codex-app', model: 'gpt-6.2-sol' });
  const result = await handleSessionModelAction(callback(model, 'glm-5.4-ap'));
  expect(result.toast.type).toBe('success');
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ executor: 'traex', effort: 'max', serviceTier: 'default' });
  expect(JSON.stringify(instantCard().elements.at(-1))).not.toContain('serviceTier');
  const parts = formatSessionModelReplyParts(config.session.dataDir, 'session-a', '> **TraeX · glm-5.4-ap · max**\n\n答复', true);
  expect(parts.text).toBe('答复');
  expect(parts.footerModel).toEqual({ sessionId: 'session-a', label: 'Tx Ark GLM 5.4 Max', compact: true });
  const glm = readSessionModel(config.session.dataDir, 'session-a')!;
  writeSessionModelRuntime(config.session.dataDir, { sessionId: 'session-a', pid: process.pid, phase: 'running',
    selection: glm, revision: glm.revision, turnId: 'tx' });
  expect(JSON.stringify(instantCard())).toContain('Tx Ark · GLM 5.4 Max');
  expect(JSON.stringify(instantCard())).not.toMatch(/ F[×√?]|Fast/);
  const back = callback(await instantField('model'), 'gpt-6.3-astra');
  back.value.surface = 'codex_final';
  expect((await handleSessionModelAction(back)).toast.type).toBe('success');
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ executor: 'codex-app', effort: 'xhigh' });
});

it('即时卡不显示收件人，末行右侧保留原生菜单、原链接及模型选择', async () => {
  const card = instantCard();
  const footer = card.elements.at(-1);
  expect(JSON.stringify(card)).not.toMatch(/发送给|Sent to|<at\b|ou_owner/);
  expect(footer).toMatchObject({ tag: 'column_set', flex_mode: 'none' });
  expect(footer.columns[0].elements[0].text.content).toBeTruthy();
  const menu = footer.columns[1].elements[0];
  expect(menu.tag).toBe('overflow');
  expect(menu.options.slice(0, 3).map((opt: any) => opt.value)).toEqual(['model', 'effort', 'serviceTier']);
  expect(JSON.stringify(menu)).toContain('https://terminal/s/session-a');
  const model = await instantField('model'), effort = await instantField('effort'), fast = await instantField('serviceTier');
  expect(model.options.map((o: any) => o.value)).toEqual(f.models.slice(0, 3).map(m => m.model));
  expect([model, effort, fast].map(o => o.initial_option)).toEqual(['gpt-6.3-astra', 'xhigh', 'default']);
  expect(fast.options.map((o: any) => o.value)).toEqual(['default', 'priority']);
  expect(JSON.stringify(effort)).toContain('persistent');
  expect(JSON.parse(customizeSessionCard(JSON.stringify(card), prefs))).toEqual(card);
});

it('最终卡发送给和原生省略号同行，原位选择后恢复正文和页脚，兼容选项及权限保留', async () => {
  const raw = finalCard(), original = JSON.parse(raw).body.elements;
  rememberCodexReply('snow', 'msg-a', raw);
  const footer = original.at(-1);
  expect(footer).toMatchObject({ tag: 'column_set', flex_mode: 'none' });
  expect(footer.columns[0].elements[0].content).toContain('recipient');
  const menu = footer.columns[1].elements[0];
  expect(menu.tag).toBe('overflow');
  expect(menu.options.map((o: any) => o.value)).toEqual(['model', 'effort', 'serviceTier']);
  expect(raw).not.toContain('collapsible_panel');
  const choose = async (field: string) => {
    const panel = await handleSessionModelAction(callback(menu, field));
    const rows = panel.card.data.body.elements;
    expect(rows.at(-1)).toEqual(footer);
    expect(rows.at(-2)).toMatchObject({ tag: 'select_static' });
    return rows.at(-2);
  };
  for (const [field, option] of [['serviceTier', 'priority'], ['effort', 'persistent'], ['model', 'gpt-6.2-sol']]) {
    const control = await choose(field);
    expect(control.behaviors[0].value.field).toBe(field);
    const result = await handleSessionModelAction(callback(control, option));
    expect(result.toast.type).toBe('success');
    const updated = result.card.data.body.elements;
    expect(updated).toEqual(original);
  }
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ ...selection,
    model: 'gpt-6.2-sol', effort: 'medium', serviceTier: 'priority' });
  expect(f.refresh).toHaveBeenCalledWith('snow', 'session-a');
  const effort = await choose('effort');
  expect(JSON.stringify(effort)).not.toContain('persistent');
  expect((await handleSessionModelAction(callback(effort, 'persistent'))).toast.type).toBe('error');
});

it('即时卡变更只刷新本会话，Fast 单项变化可触发回执补刷', async () => {
  const fast = await instantField('serviceTier');
  const result = await handleSessionModelAction(callback(fast, 'priority'));
  expect(result.card).toBeUndefined();
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ ...selection, serviceTier: 'priority' });
  expect(sessionModelCardNeedsRefresh(config.session.dataDir, 'session-a', 'nonce', Date.now() + 60_000)).toBe(true);
  expect(readSessionModel(config.session.dataDir, 'other')).toBeUndefined();
});

it('原有权限门禁拦截旁观者，错误机器人、旧根消息、错会话和目录外模型均不能写入', async () => {
  const model = await instantField('model');
  const ctx = callback(model, 'gpt-6.2-astra');
  f.canOperate.mockReturnValue(false);
  const denied = await checkCardActionPermission({ ...ctx, activeSessions: new Map([['root::snow', ctx.ds]]), operatorOpenId: 'observer' });
  expect(denied.toast.type).toBe('warning');
  expect(f.canOperate).toHaveBeenCalledWith('snow', 'chat', 'observer');
  for (const change of [{ larkAppId: 'other' }, { rootId: 'old' }, { value: { ...ctx.value, session_id: 'other' } },
    { action: { option: 'gpt-6.1-sol' } }, { ds: { ...ctx.ds, adoptedFrom: {} } }]) {
    expect((await handleSessionModelAction({ ...ctx, ...change })).toast.type).toBe('error');
  }
  expect(readSessionModel(config.session.dataDir, 'session-a')).toBeUndefined();
});

it('保留群授权的话题所有者可从两种卡选模，授权失效、错话题及管理操作仍被拦截', async () => {
  f.canOperate.mockReturnValue(false);
  f.botConfig.chatGrants = { chat: ['ou_owner', 'ou_other'] };
  const menu = instantCard().elements.at(-1).columns[1].elements[0];
  const control = await instantField('model');
  for (const surface of ['codex_instant', 'codex_final']) {
    for (const ctx of [callback(menu, 'model'), callback(control, 'gpt-6.2-sol')]) {
      const value = { ...ctx.value, surface };
      const owned = { ...ctx, value, activeSessions: new Map([['root::snow', ctx.ds]]), operatorOpenId: 'ou_owner' };
      expect(await checkCardActionPermission(owned)).toBe(CARD_ACTION_UNHANDLED);
      expect((await checkCardActionPermission({ ...owned, operatorOpenId: 'ou_other' })).toast.type).toBe('warning');
      expect((await checkCardActionPermission({ ...owned, value: { ...value, root_id: 'other' } })).toast.type).toBe('warning');
      expect(await checkCardActionPermission({ ...owned, value: { ...value, action: 'restart' } })).toBeUndefined();
      expect(await checkCardActionPermission({ ...owned, value: { ...value, surface: undefined } })).toBeUndefined();
    }
  }
  const ctx = callback(control, 'gpt-6.2-sol');
  delete f.botConfig.chatGrants;
  expect((await checkCardActionPermission({ ...ctx, activeSessions: new Map([['root::snow', ctx.ds]]),
    operatorOpenId: 'ou_owner' })).toast.type).toBe('warning');
});

it('无菜单配置的机器人、普通进度和独立命令行保留原样', () => {
  expect(buildTitledMarkdownCard({ title: '进度', md: '进展' })).not.toContain('codex_final');
  expect(formatSessionModelReplyParts(config.session.dataDir, 'session-a', '文本', true, null)).toEqual({ text: '文本' });
  writeFileSync(join(config.session.dataDir, 'session-card-customization.json'), '{}');
  expect(finalCard()).not.toContain('codex_final');
  expect(JSON.stringify(instantCard())).not.toContain('codex_instant');
});

it('方舟套餐机器人最终回复复用右下角菜单，可切换手动候选并保留默认推理档', async () => {
  const dir = config.session.dataDir, routes = join(dir, 'routes.json');
  writeFileSync(routes, JSON.stringify({ version: 1, strictModelOrder: true,
    modelOrder: ['deepseek-v4.1-flash-1214', 'gpt-6.2-sol'], executorOrder: ['traex'],
    maxAttempts: 3, cooldownMs: 120000, routes: [
      { executor: 'traex', model: 'deepseek-v4.1-flash-1214', policyModel: 'deepseek-v4.1-flash-1214',
        displayName: 'DeepSeek-V4.1-Flash-1214', effort: 'max', automatic: true, efforts: ['low', 'high', 'max'] },
      { executor: 'traex', model: 'doubao-seed-code-ultrafast', policyModel: 'doubao-seed-code-ultrafast',
        displayName: 'Seed-Code-UltraFast', effort: 'max', automatic: false, efforts: ['max'] },
    ] }));
  vi.stubEnv('ARK_AGENT_PLAN_ROOT', dir);
  vi.stubEnv('ARK_AGENT_PLAN_APP_ID', 'cli_snow');
  vi.stubEnv('BOTMUX_LARK_APP_ID', undefined);
  f.botConfig = { cliId: 'codex-app', env: { ARK_AGENT_PLAN_ROOT: dir, ARK_AGENT_PLAN_APP_ID: 'cli_snow',
    ARK_AGENT_PLAN_STICK_TO_MODEL: '1', MIXED_MODEL_ROUTES_FILE: routes } };
  writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { snow: prefs } }));
  const plan = { executor: 'traex' as const, model: 'deepseek-v4.1-flash-1214', effort: 'max',
    serviceTier: 'default', routingMode: 'fixed' as const };
  writeSessionModelRuntime(dir, { sessionId: 'session-a', pid: process.pid, phase: 'running', selection: plan,
    mixed: { displayName: 'DeepSeek-V4.1-Flash-1214' } });
  const parts = formatSessionModelReplyParts(dir, 'session-a',
    '> **TraeX · DeepSeek-V4.1-Flash-1214 · max**\n\n**原回复**', true);
  expect(parts).toEqual({ text: '**原回复**', footerModel: { sessionId: 'session-a', label: 'TraeX-Flash-max' } });
  const raw = privateCardContent(buildMarkdownCard(parts.text, 'recipient', 'brand', 'zh', [], parts.footerModel));
  rememberCodexReply('snow', 'msg-plan', raw);
  const original = JSON.parse(raw).body.elements, footer = original.at(-1);
  expect(footer.columns[0].elements[0].content).toContain('TraeX-Flash-max');
  const menu = footer.columns[1].elements[0];
  expect(menu.options.map((o: any) => o.value)).toEqual(['model', 'effort', 'serviceTier']);
  const planCallback = (select: any, option: string) => {
    const value = select.value ?? select.behaviors[0].value;
    return { actionType: value.action, value, action: { option, value }, rootId: value.root_id,
      larkAppId: 'snow', cardMessageId: 'msg-plan', ds: { larkAppId: 'snow', chatId: 'chat',
        session: { ...f.session }, scope: f.session.scope } } as any;
  };
  const modelPanel = await handleSessionModelAction(planCallback(menu, 'model'));
  const modelControl = modelPanel.card.data.body.elements.at(-2);
  expect(modelControl.options.map((o: any) => o.value))
    .toEqual(['traex:deepseek-v4.1-flash-1214', 'traex:doubao-seed-code-ultrafast']);
  expect(modelControl.initial_option).toBe('traex:deepseek-v4.1-flash-1214');
  const saved = await handleSessionModelAction(planCallback(modelControl, 'traex:doubao-seed-code-ultrafast'));
  expect(saved.toast.type).toBe('success');
  expect(readSessionModel(dir, 'session-a')).toMatchObject({ executor: 'traex', model: 'doubao-seed-code-ultrafast',
    effort: 'max', serviceTier: 'default', routingMode: 'fixed' });
  const effortPanel = await handleSessionModelAction(planCallback(menu, 'effort'));
  const effort = effortPanel.card.data.body.elements.at(-2);
  expect(effort.options.map((o: any) => o.value)).toEqual(['max']);
  expect(effort.initial_option).toBe('max');
});
