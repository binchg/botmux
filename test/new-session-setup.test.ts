import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { ArkProbeError, cachedArkMenu } from '../src/services/ark-menu-health.js';
import { buildNewSessionSetupCard, pendingNewSessionModelSetup } from '../src/im/lark/new-session-setup.js';
import { handleNewSessionSetupAction } from '../src/im/lark/new-session-setup-action.js';
import { readSessionModel, rememberSuccessfulRoute, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { readCodexAppModelSetup } from '../src/services/codex-app-threads.js';
import { announcePendingRepoSession } from '../src/core/session-activity.js';
import { commitRepoSelection } from '../src/im/lark/card-action-repo-selection.js';
import { rememberSessionStartPreferences, readSessionStartPreferences } from '../src/services/session-start-preferences.js';
import { getBot } from '../src/bot-registry.js';
import { listSessions } from '../src/services/session-store.js';
import { getActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { updateMessage } from '../src/im/lark/client.js';
import type { Session } from '../src/types.js';
vi.mock('../src/services/codex-app-threads.js', () => ({ readCodexAppModelSetup: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ getBot: vi.fn(() => ({ config: { cliId: 'codex-app', requireWorkingDirSelection: true, workingDirPresets: [tmpdir()] } })),
  findOncallChat: vi.fn(), effectiveDefaultWorkingDir: (cfg: { defaultWorkingDir?: string }) => cfg.defaultWorkingDir }));
vi.mock('../src/services/session-store.js', () => ({ listSessions: vi.fn(() => []), updateSession: vi.fn() }));
vi.mock('../src/core/dashboard-rows.js', () => ({ composeRowFromActive: vi.fn(() => ({})) }));
vi.mock('../src/core/worker-pool.js', () => ({ getActiveSessionsRegistry: vi.fn() }));
vi.mock('../src/core/session-activity.js', async original => {
  const actual = await original<typeof import('../src/core/session-activity.js')>();
  return { ...actual, announcePendingRepoSession: vi.fn(actual.announcePendingRepoSession) };
});
vi.mock('../src/core/session-manager.js', () => ({ getSessionWorkingDir: () => tmpdir() }));
vi.mock('../src/im/lark/card-action-repo-selection.js', () => ({ commitRepoSelection: vi.fn(async ({ ds }, path) => { ds.pendingRepo = false; ds.session.workingDir = path; }) }));
vi.mock('../src/im/lark/client.js', () => ({ deleteMessage: vi.fn(async () => {}), updateMessage: vi.fn(async () => {}) }));
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh', t: (key: string) => key }));
const models = [
  { model: 'model-a', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }], serviceTiers: [{ id: 'priority' }] },
  { model: 'model-b', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
];
let dir: string; const originalDir = config.session.dataDir;
const ds = (): any => ({ session: { sessionId: 'new-session', cliId: 'codex-app', status: 'active', ownerOpenId: 'owner' }, larkAppId: 'nene', chatId: 'chat', pendingRepo: true, pendingPrompt: 'original task', worker: null });
const context = (d: any, actionType: string, extra: any = {}): any => ({ ds: d, actionType, rootId: 'root', sKey: 'root::nene', value: {}, action: {}, larkAppId: 'nene', cardMessageId: 'old-card', operatorOpenId: 'owner', activeSessions: new Map([['root::nene', d]]), sessionReply: vi.fn(async () => 'directory-card'), lastRepoScan: new Map(), ...extra });
beforeEach(() => { vi.clearAllMocks(); dir = mkdtempSync(join(tmpdir(), 'new-session-setup-')); config.session.dataDir = dir;
  vi.mocked(readCodexAppModelSetup).mockResolvedValue({ models, defaults: { model: 'model-a', model_reasoning_effort: 'medium', service_tier: 'default' } });
});
afterEach(() => { vi.useRealTimers(); config.session.dataDir = originalDir; rmSync(dir, { recursive: true, force: true }); });
describe('原生 Codex 话题确认', () => {
  afterEach(() => { vi.mocked(getBot).mockReset(); });
  /** 首条和追问保留在同一待启动会话，使用和线上相同的目录校验与回调绑定。 */
  async function pending(automatic = false) {
    vi.useFakeTimers();
    writeFileSync(join(dir, 'session-card-customization.json'), JSON.stringify({ bots: { nene: { codexTopicWait: true } } }));
    vi.mocked(getBot).mockReturnValue({ config: { cliId: 'codex-app', requireWorkingDirSelection: true, defaultWorkingDir: dir } } as any);
    const choice = { model: 'gpt-6.2-sol', executor: 'codex-app' as const, effort: 'high', serviceTier: 'priority' };
    vi.mocked(readCodexAppModelSetup).mockResolvedValue({
      defaults: { model: 'gpt-6.3-astra', model_reasoning_effort: 'medium' },
      models: ['gpt-6.3-astra', 'gpt-6.2-sol'].map(model => ({ ...models[0], model })),
    });
    writeSessionModelRuntime(dir, { sessionId: 'last', pid: process.pid, phase: 'completed', selection: choice });
    const d = ds();
    Object.assign(d.session, { larkAppId: 'nene', rootMessageId: 'root', title: '任务', creatorOpenId: automatic ? 'owner' : undefined });
    if (!automatic) vi.mocked(listSessions).mockReturnValueOnce([{ ...d.session, sessionId: 'last' }]);
    vi.mocked(getActiveSessionsRegistry).mockReturnValue(new Map([['root::nene', d]]));
    const card = JSON.parse(await buildNewSessionSetupCard(d, [], 'root', dir));
    expect(d.session.pendingRepoSelection.codexStart.deadline).toBeUndefined();
    d.repoCardMessageId = 'old-card';
    announcePendingRepoSession(d);
    const click = (option?: string) => handleNewSessionSetupAction(context(d, option ? 'new_session_model_set' : 'new_session_quick_start',
      { action: { option }, value: { session_id: d.session.sessionId, field: 'model' } }));
    return { d, card, choice, click };
  }
  it('目录异常时可原位刷新，保持本人选择和原截止时间，旧卡不能触发重试', async () => {
    await cachedArkMenu('nene', 'test', async () => { throw new ArkProbeError('update_required'); });
    const { d, card } = await pending();
    expect(JSON.stringify(card)).toContain('需更新 Ark Connector');
    const value = card.elements.flatMap((e: any) => e.actions ?? []).find((a: any) => a.value.field === 'refresh').value;
    const before = readSessionModel(dir, d.session.sessionId);
    const deadline = d.session.pendingRepoSelection.codexStart.deadline;
    await vi.advanceTimersByTimeAsync(1000);
    const refresh = () => handleNewSessionSetupAction(context(d, 'new_session_model_set', { value }));
    const response = await refresh();
    expect(response.card.data.header.title).toEqual(card.header.title);
    expect(JSON.stringify(response.card.data)).not.toContain('刷新模型');
    expect(readSessionModel(dir, d.session.sessionId)).toEqual(before);
    expect(d.session.pendingRepoSelection.codexStart.deadline).toBe(deadline);
    expect(commitRepoSelection).not.toHaveBeenCalled();
    d.repoCardMessageId = 'different-card';
    expect((await refresh()).toast.type).toBe('error');
  });
  it('发卡后等待 30 秒，追加消息不续时，使用本人上次模型和速度', async () => {
    const { d, card, choice } = await pending();
    expect(JSON.stringify(card)).toContain('30 秒');
    expect(readSessionModel(dir, d.session.sessionId)).toMatchObject(choice);
    await vi.advanceTimersByTimeAsync(15_000);
    d.pendingFollowUps = ['追加']; announcePendingRepoSession(d);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(commitRepoSelection).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(d.pendingFollowUps).toEqual(['追加']);
    expect((await handleNewSessionSetupAction(context(d, 'new_session_quick_start'))).toast.type).toBe('error');
  });
  it('修改后立即开始，定时器不重复启动', async () => {
    const { d, click } = await pending();
    expect((await click('gpt-6.3-astra')).toast.type).toBe('success');
    expect((await click()).toast.type).toBe('success');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(readSessionModel(dir, d.session.sessionId)?.model).toBe('gpt-6.3-astra');
  });
  it('Botmux 自建会话直接使用默认', async () => {
    const { d, card } = await pending(true);
    expect(JSON.stringify(card)).toContain('快速启动');
    expect(readSessionModel(dir, d.session.sessionId)?.model).toBe('gpt-6.3-astra');
    await vi.advanceTimersByTimeAsync(1);
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(d.pendingRepo).toBe(false);
  });
  it('会话被替换后迟到的定时器不能启动旧任务', async () => {
    const { d } = await pending();
    vi.mocked(getActiveSessionsRegistry).mockReturnValue(new Map([['root::nene', { ...d }]]));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(commitRepoSelection).not.toHaveBeenCalled();
  });
  it('恢复时只等剩余时间，使用已保存的修改', async () => {
    const { d, click } = await pending();
    expect((await click('gpt-6.3-astra')).toast.type).toBe('success');
    await vi.advanceTimersByTimeAsync(12_000);
    const restored = structuredClone(d);
    vi.mocked(getActiveSessionsRegistry).mockReturnValue(new Map([['root::nene', restored]]));
    announcePendingRepoSession(restored);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(vi.mocked(commitRepoSelection).mock.calls[0][0].ds).toBe(restored);
  });
});

describe('model before working-directory session setup', () => {
  it('starts with model/effort/Fast, keeps current defaults, buffers prompt and never starts CLI', async () => {
    const d = ds(); const card = await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    expect(card).toContain('第 1/2 步'); expect(card).toContain('new_session_model_next'); expect(card).not.toContain('repo_manual_form');
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ model: 'model-a', effort: 'medium', serviceTier: 'default' });
    expect(d.pendingPrompt).toBe('original task'); expect(d.worker).toBeNull(); expect(d.session.pendingRepoSelection.modelSetupPending).toBe(true);
    expect(announcePendingRepoSession).toHaveBeenCalled();
  });
  it('saves effort and Fast, advances to directory without a CLI, starts only once after valid selection', async () => {
    const d = ds(); await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    await handleNewSessionSetupAction(context(d, 'new_session_model_set', { value: { field: 'effort' }, action: { option: 'high' } }));
    await handleNewSessionSetupAction(context(d, 'new_session_model_set', { value: { field: 'serviceTier' }, action: { option: 'priority' } }));
    const c = context(d, 'new_session_model_next'); const result = await handleNewSessionSetupAction(c);
    expect(result.toast.type).toBe('success'); expect(c.sessionReply.mock.calls[0][1]).toContain('预设目录');
    expect(c.sessionReply.mock.calls[0][1]).toContain('repo_manual_form'); expect(d.worker).toBeNull(); expect(commitRepoSelection).not.toHaveBeenCalled();
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ effort: 'high', serviceTier: 'priority' });
    expect(pendingNewSessionModelSetup(d)).toBe(false);
    const choose = context(d, 'new_session_directory_select', { action: { option: tmpdir() } });
    expect((await handleNewSessionSetupAction(choose)).toast.type).toBe('success');
    expect((await handleNewSessionSetupAction(choose)).toast.type).toBe('error'); expect(commitRepoSelection).toHaveBeenCalledTimes(1);
  });
  it('normalizes incompatible options on model change and rejects unavailable Fast', async () => {
    const d = ds(); await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    const choose = (field: string, option: string) => handleNewSessionSetupAction(context(d, 'new_session_model_set', { value: { field }, action: { option } }));
    await choose('serviceTier', 'priority'); await choose('model', 'model-b');
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ model: 'model-b', effort: 'low', serviceTier: 'default' });
    expect((await choose('serviceTier', 'priority')).toast.type).toBe('error');
  });
  it('cannot skip model confirmation, rejects missing directory and stale session', async () => {
    const d = ds(); await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    expect((await handleNewSessionSetupAction(context(d, 'new_session_directory_select', { action: { option: tmpdir() } }))).toast.type).toBe('error');
    await handleNewSessionSetupAction(context(d, 'new_session_model_next'));
    expect((await handleNewSessionSetupAction(context(d, 'new_session_directory_select', { action: { option: '/does-not-exist' } }))).toast.type).toBe('error');
    d.session.status = 'closed'; expect((await handleNewSessionSetupAction(context(d, 'new_session_model_next'))).toast.type).toBe('error');
    expect(commitRepoSelection).not.toHaveBeenCalled();
  });
  it('retains stage on delivery failure and resumes the confirmed directory stage after restoration', async () => {
    const d = ds(); await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    const c = context(d, 'new_session_model_next', { sessionReply: vi.fn(async () => { throw new Error('offline'); }) });
    expect((await handleNewSessionSetupAction(c)).toast.type).toBe('error'); expect(pendingNewSessionModelSetup(d)).toBe(true);
    await handleNewSessionSetupAction(context(d, 'new_session_model_next'));
    const restored = { ...d, session: JSON.parse(JSON.stringify(d.session)), worker: null };
    const card = await buildNewSessionSetupCard(restored, [], 'root', tmpdir());
    expect(card).toContain('第 2/2 步'); expect(card).not.toContain('new_session_model_next'); expect(commitRepoSelection).not.toHaveBeenCalled();
  });
  it('shows retry on catalog failure, keeps pending and does not silently launch', async () => {
    vi.mocked(readCodexAppModelSetup).mockRejectedValueOnce(new Error('offline'));
    const d = ds(); const card = await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    expect(card).toContain('new_session_model_retry'); expect(d.pendingRepo).toBe(true); expect(d.worker).toBeNull();
    const retry = await handleNewSessionSetupAction(context(d, 'new_session_model_retry'));
    expect(JSON.stringify(retry.card)).toContain('new_session_model_next');
  });
  it('prefills last confirmed model/effort/Fast and directory and offers an explicit one-click start', async () => {
    rememberSessionStartPreferences(dir, 'nene', { model: 'model-b', effort: 'low', serviceTier: 'default', sessionId: 'previous-session', revision: 'old-revision' } as any, tmpdir());
    expect(readSessionStartPreferences(dir, 'nene')?.selection).not.toHaveProperty('revision');
    rememberSessionStartPreferences(dir, 'other-bot', { model: 'model-a', effort: 'high', serviceTier: 'priority' }, '/unrelated');
    const d = ds(); const card = await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    expect(card).toContain('new_session_quick_start'); expect(card).toContain('确认配置并开始'); expect(card).toContain(tmpdir());
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ model: 'model-b', effort: 'low', serviceTier: 'default' });
    expect(commitRepoSelection).not.toHaveBeenCalled();
    const result = await handleNewSessionSetupAction(context(d, 'new_session_quick_start', { value: { working_dir: tmpdir() } }));
    expect(result.toast.type).toBe('success'); expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect((await handleNewSessionSetupAction(context(d, 'new_session_quick_start', { value: { working_dir: tmpdir() } }))).toast.type).toBe('error');
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(readSessionStartPreferences(dir, 'other-bot')?.workingDir).toBe('/unrelated');
  });
  it('offers custom model controls without starting, and hides an invalid last directory', async () => {
    rememberSessionStartPreferences(dir, 'nene', { model: 'model-a', effort: 'high', serviceTier: 'priority' }, '/missing/last-directory');
    const d = ds(); const card = await buildNewSessionSetupCard(d, [], 'root', tmpdir());
    expect(card).not.toContain('new_session_quick_start');
    const custom = await handleNewSessionSetupAction(context(d, 'new_session_customize'));
    expect(JSON.stringify(custom.card)).toContain('new_session_model_set'); expect(JSON.stringify(custom.card)).toContain('new_session_model_next');
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ effort: 'high', serviceTier: 'priority' });
    expect(commitRepoSelection).not.toHaveBeenCalled();
  });
  it('ignores unavailable remembered models and uses current configured defaults', async () => {
    rememberSessionStartPreferences(dir, 'nene', { model: 'removed-model', effort: 'high', serviceTier: 'priority' }, tmpdir());
    await buildNewSessionSetupCard(ds(), [], 'root', tmpdir());
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ model: 'model-a', effort: 'medium', serviceTier: 'default' });
  });
  it('does not gate another bot that has not enabled explicit new-session choices', async () => {
    vi.mocked(getBot).mockReturnValueOnce({ config: { cliId: 'codex-app' } } as any);
    const d = ds(); expect(pendingNewSessionModelSetup(d)).toBe(false);
  });
});

describe('套餐新话题的模型按钮和一分钟时限', () => {
  function plan() {
    const appId = 'cli_plan';
    const file = join(dir, 'routes.json');
    const codexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const routes = [{ executor: 'deepseek-harness', model: 'flash', policyModel: 'flash', effort: 'max', efforts: ['low', 'high', 'max'] },
      { executor: 'agent-plan-codex', model: 'sol', policyModel: 'sol', effort: 'xhigh', efforts: codexEfforts },
      { executor: 'agent-plan-codex', model: 'astra', policyModel: 'astra', effort: 'high', efforts: codexEfforts }];
    writeFileSync(file, JSON.stringify({ version: 1, modelOrder: ['flash', 'sol', 'astra'], strictModelOrder: true, routes }));
    vi.mocked(getBot).mockReturnValue({ config: { cliId: 'codex-app', requireWorkingDirSelection: true, defaultWorkingDir: dir,
      env: { ARK_AGENT_PLAN_ROOT: dir, ARK_AGENT_PLAN_APP_ID: appId, ARK_AGENT_PLAN_STICK_TO_MODEL: '1', MIXED_MODEL_ROUTES_FILE: file } } } as any);
    const d = ds(); d.larkAppId = appId; d.session.larkAppId = appId; d.session.rootMessageId = 'root';
    const activeSessions = new Map([['root::cli_plan', d]]);
    vi.mocked(getActiveSessionsRegistry).mockReturnValue(activeSessions);
    const click = (option?: string, route?: string) => handleNewSessionSetupAction(context(d, 'new_session_quick_start', {
      action: { option }, value: { route_id: route }, activeSessions, larkAppId: appId, sKey: 'root::cli_plan',
    }));
    const used = (sessionId: string, model: string) => {
      writeSessionModelRuntime(dir, { sessionId, pid: process.pid, phase: 'completed', threadId: `thread-${sessionId}`,
        selection: { executor: 'agent-plan-codex', model, effort: 'xhigh' } });
      rememberSuccessfulRoute(dir, sessionId);
    };
    return { d, activeSessions, click, used, appId };
  }

  it.each(['', 'astra', 'removed'])('新话题优先使用已指定的可用默认项，其他情况沿用本人最近成功模型：%s', async preferred => {
    vi.useFakeTimers();
    const { d, click, used, appId } = plan();
    if (preferred) getBot(appId).config.env!.ARK_AGENT_PLAN_DEFAULT_MODEL = preferred;
    const history = (sessionId: string, ownerOpenId: string, larkAppId = appId) => ({ sessionId, ownerOpenId, larkAppId, status: 'closed' }) as Session;
    vi.mocked(listSessions).mockReturnValueOnce([history('a', 'owner'), history('b', 'owner'), history('c', 'other'), history('e', 'owner', 'cli_other')]);
    used('a', 'sol'); await vi.advanceTimersByTimeAsync(5);
    used('b', 'astra'); await vi.advanceTimersByTimeAsync(5);
    used('a', 'sol'); await vi.advanceTimersByTimeAsync(5);
    used('c', 'astra'); used('e', 'astra');
    writeSessionModel(dir, 'a', { executor: 'agent-plan-codex', model: 'astra', effort: 'xhigh', routingMode: 'fixed' });
    expect(await buildNewSessionSetupCard(d, [], 'root', dir)).toContain(preferred === 'astra' ? '套餐默认 · astra' : '最近使用 · sol');
    expect(readCodexAppModelSetup).not.toHaveBeenCalled();
    expect(d.session.pendingRepoSelection.planStart.deadline).toBeUndefined();
    const [result] = await Promise.all([click(), click('agent-plan-codex:astra')]);
    expect(result.card.data.header.title.content).toBe('已确认模型并开始');
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ executor: 'agent-plan-codex', model: preferred === 'astra' ? 'astra' : 'sol', routingMode: 'fixed' });
  });

  it('卡片送达后等满一分钟，恢复挂起的会话后也只按默认模型启动一次', async () => {
    vi.useFakeTimers();
    const { d, activeSessions } = plan();
    expect(await buildNewSessionSetupCard(d, [], 'root', dir)).toContain('套餐默认 · flash');
    d.repoCardMessageId = 'posted-card';
    announcePendingRepoSession(d);
    expect(d.session.pendingRepoSelection.planStart.deadline - Date.now()).toBe(60_000);
    await vi.dynamicImportSettled();
    const restored = { ...d, session: structuredClone(d.session) };
    activeSessions.set('root::cli_plan', restored);
    const { announceSessionRow } = await import('../src/core/session-activity.js');
    announceSessionRow(restored);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(commitRepoSelection).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(commitRepoSelection).toHaveBeenCalledWith(expect.objectContaining({ ds: restored }), dir, dir, { suppressConfirmReply: true });
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ executor: 'deepseek-harness', model: 'flash', effort: 'max', routingMode: 'fixed' });
    expect(updateMessage).toHaveBeenCalledWith('cli_plan', 'posted-card', expect.stringContaining('已按默认模型开始'));
  });

  it('送达后可手动改选套餐模型，已启动的卡片超时不会重发首轮', async () => {
    vi.useFakeTimers();
    const { d, click } = plan();
    const card = JSON.parse(await buildNewSessionSetupCard(d, [], 'root', dir));
    const groups = card.elements.flatMap((row: any) => row.actions ?? []).filter((action: any) => action.tag === 'select_static');
    expect(groups.map((group: any) => group.options.length)).toEqual([3, 6, 6]);
    d.repoCardMessageId = 'posted-card';
    announcePendingRepoSession(d);
    await vi.dynamicImportSettled();
    expect((await click('ultra', 'deepseek-harness:flash')).toast.type).toBe('error');
    expect((await click('ultra', 'agent-plan-codex:astra')).toast.type).toBe('success');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readSessionModel(dir, 'new-session')).toMatchObject({ model: 'astra', effort: 'ultra', routingMode: 'fixed' });
    expect(commitRepoSelection).toHaveBeenCalledTimes(1);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('旧版完成回执也能用于推荐，显式 /repo 不会在默认目录自动开跑', async () => {
    const { d, appId } = plan();
    d.session.title = '/repo other-worktree';
    vi.mocked(listSessions).mockReturnValueOnce([{ sessionId: 'legacy', ownerOpenId: 'owner', larkAppId: appId, status: 'closed' } as Session]);
    writeSessionModelRuntime(dir, { sessionId: 'legacy', pid: process.pid, phase: 'completed', threadId: 'legacy-thread',
      selection: { executor: 'agent-plan-codex', model: 'sol', effort: 'xhigh' } });
    const card = await buildNewSessionSetupCard(d, [], 'root', dir);
    expect(card).toContain('最近使用 · sol');
    expect(card).toContain('确认模型并选择目录');
    d.repoCardMessageId = 'posted-card';
    announcePendingRepoSession(d);
    expect(d.session.pendingRepoSelection.planStart.deadline).toBeUndefined();
    expect(commitRepoSelection).not.toHaveBeenCalled();
  });
});
