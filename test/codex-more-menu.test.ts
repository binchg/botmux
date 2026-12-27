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
import { sessionModelCardNeedsRefresh } from '../src/services/session-model-card-status.js';

const f = vi.hoisted(() => ({
  session: { sessionId: 'session-a', rootMessageId: 'root', larkAppId: 'snow', cliId: 'codex-app',
    status: 'active', chatId: 'chat', workingDir: '/work', scope: 'thread' },
  refresh: vi.fn(), canOperate: vi.fn(),
  models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'].map(model => ({
    model, defaultReasoningEffort: 'medium', serviceTiers: [{ id: 'priority' }],
    supportedReasoningEfforts: ['medium', 'xhigh', ...(model === 'gpt-6.3-astra' ? ['persistent'] : [])]
      .map(reasoningEffort => ({ reasoningEffort })),
  })),
}));
vi.mock('../src/services/session-store.js', () => ({ getSession: () => f.session }));
vi.mock('../src/services/codex-app-threads.js', () => ({
  readCodexAppModelSetup: async () => ({ models: f.models, defaults: { model: 'gpt-6.3-astra' } }),
  listCodexAppModels: async () => f.models,
}));
vi.mock('../src/services/session-model-card-refresh.js', () => ({ requestSessionModelCardRefresh: f.refresh }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ canOperate: f.canOperate }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({ config: { cliId: 'codex-app' } }),
}));

const original = config.session.dataDir;
const prefs = { codexModelMenu: true, collapseActions: true, compactButtons: true, modelInCard: true };
const selection = { executor: 'codex-app' as const, model: 'gpt-6.3-astra', effort: 'xhigh', serviceTier: 'default', hookTrust: 'review' as const };

beforeEach(async () => {
  vi.stubEnv('MIXED_MODEL_ROUTES_FILE', undefined);
  vi.stubEnv('BOTMUX_BOT_INDEX', '2');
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

function controls(menu: any) {
  return menu.elements.flatMap((r: any) => r.columns?.flatMap((c: any) => c.elements) ?? [])
    .filter((item: any) => item.tag === 'select_static');
}

function callback(select: any, option: string) {
  const value = select.value ?? select.behaviors[0].value;
  return { actionType: value.action, value, action: { option, value }, rootId: value.root_id,
    larkAppId: 'snow', cardMessageId: 'msg-a', ds: { larkAppId: 'snow', chatId: 'chat', session: { ...f.session }, scope: f.session.scope } } as any;
}

it('即时卡只保留一个右下角更多，原链接可用，推理和 Fast 依据模型目录显示', () => {
  const card = instantCard();
  expect(card.elements.filter((r: any) => r.tag === 'collapsible_panel')).toHaveLength(1);
  const menu = card.elements.at(-1);
  expect(menu).toMatchObject({ expanded: false, header: { title: { content: '更多', text_align: 'right' } } });
  expect(JSON.stringify(menu)).toContain('https://terminal/s/session-a');
  const [model, effort, fast] = controls(menu);
  expect(model.options.map((o: any) => o.value)).toEqual(f.models.slice(0, 3).map(m => m.model));
  expect([model, effort, fast].map(o => o.initial_option)).toEqual(['gpt-6.3-astra', 'xhigh', 'default']);
  expect(fast.options.map((o: any) => o.value)).toEqual(['default', 'priority']);
  expect(JSON.stringify(effort)).toContain('persistent');
  expect(JSON.parse(customizeSessionCard(JSON.stringify(card), prefs))).toEqual(card);
});

it('最终卡回调只更新原菜单，保留回复正文、页脚、兼容选项和权限设置', async () => {
  const raw = finalCard(), original = JSON.parse(raw).body.elements;
  rememberCodexReply('snow', 'msg-a', raw);
  const [model, effort, fast] = controls(original.at(-1));
  expect(model.behaviors[0].type).toBe('callback');
  expect(model.value).toBeUndefined();
  for (const [control, option] of [[fast, 'priority'], [effort, 'persistent'], [model, 'gpt-6.2-sol']]) {
    const result = await handleSessionModelAction(callback(control, option));
    expect(result.toast.type).toBe('success');
    const updated = result.card.data.body.elements;
    expect(updated.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(updated.at(-1).expanded).toBe(true);
    if (control === model) expect(JSON.stringify(updated.at(-1))).not.toContain('persistent');
  }
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ ...selection,
    model: 'gpt-6.2-sol', effort: 'medium', serviceTier: 'priority' });
  expect(f.refresh).toHaveBeenCalledWith('snow', 'session-a');
  expect((await handleSessionModelAction(callback(effort, 'persistent'))).toast.type).toBe('error');
});

it('即时卡变更只刷新本会话，Fast 单项变化可触发回执补刷', async () => {
  const [, , fast] = controls(instantCard().elements.at(-1));
  const result = await handleSessionModelAction(callback(fast, 'priority'));
  expect(result.card).toBeUndefined();
  expect(readSessionModel(config.session.dataDir, 'session-a')).toMatchObject({ ...selection, serviceTier: 'priority' });
  expect(sessionModelCardNeedsRefresh(config.session.dataDir, 'session-a', 'nonce', Date.now() + 60_000)).toBe(true);
  expect(readSessionModel(config.session.dataDir, 'other')).toBeUndefined();
});

it('原有权限门禁拦截旁观者，错误机器人、旧根消息、错会话和目录外模型均不能写入', async () => {
  const [model] = controls(JSON.parse(finalCard()).body.elements.at(-1));
  const ctx = callback(model, 'gpt-6.2-astra');
  f.canOperate.mockReturnValue(false);
  const denied = await checkCardActionPermission({ ...ctx, activeSessions: new Map([['root::snow', ctx.ds]]), operatorOpenId: 'observer' });
  expect(denied).toBeUndefined();
  expect(f.canOperate).toHaveBeenCalledWith('snow', 'chat', 'observer');
  for (const change of [{ larkAppId: 'other' }, { rootId: 'old' }, { value: { ...ctx.value, session_id: 'other' } },
    { action: { option: 'gpt-6.1-sol' } }, { ds: { ...ctx.ds, adoptedFrom: {} } }]) {
    expect((await handleSessionModelAction({ ...ctx, ...change })).toast.type).toBe('error');
  }
  expect(readSessionModel(config.session.dataDir, 'session-a')).toBeUndefined();
});

it('无菜单配置的机器人、普通进度和独立命令行保留原样', () => {
  expect(buildTitledMarkdownCard({ title: '进度', md: '进展' })).not.toContain('codex_final');
  expect(formatSessionModelReplyParts(config.session.dataDir, 'session-a', '文本', true, null)).toEqual({ text: '文本' });
  writeFileSync(join(config.session.dataDir, 'session-card-customization.json'), '{}');
  expect(finalCard()).not.toContain('codex_final');
  expect(JSON.stringify(instantCard())).not.toContain('codex_instant');
});
