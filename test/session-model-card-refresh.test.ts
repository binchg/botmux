/** 卡片补齐必须隔离机器人、绕过正在发出的卡片，并限制单批请求数。 */
import { beforeEach, expect, it, vi } from 'vitest';
import { appendSessionLiveEvent } from '../src/core/session-live-events.js';
vi.mock('../src/services/conversation-history-store.js', () => ({ recordConversationHistory: vi.fn() }));
const f = vi.hoisted(() => ({ sessions: [] as any[], prefs: {} as any, patch: vi.fn(), needs: vi.fn(() => true), statsNeeds: vi.fn(() => false) }));
const quota = vi.hoisted(() => ({ needs: vi.fn(() => false), pending: vi.fn() }));
const plan = vi.hoisted(() => ({ needs: vi.fn(() => false) }));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/data' } } }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => ({ config: { cliId: 'codex-app', ...f.prefs } }) }));
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh' }));
const runtime = vi.hoisted(() => vi.fn((): any => ({})));
vi.mock('../src/services/session-model-store.js', () => ({ sessionModelStatus: runtime }));
vi.mock('../src/im/lark/card-builder.js', () => ({ buildStreamingCard: (...args: unknown[]) => JSON.stringify({ status: args[5] }), getCliDisplayName: () => 'Codex App' }));
vi.mock('../src/core/worker-pool.js', () => ({ listActiveSessions: () => f.sessions, scheduleCardPatch: f.patch,
  cardUsageLimit: () => undefined, writableTerminalLinkFor: () => undefined, CARD_POSTING_SENTINEL: '__posting__' }));
vi.mock('../src/core/terminal-url.js', () => ({ buildTerminalUrl: () => 'http://terminal' }));
vi.mock('../src/services/session-model-card-status.js', () => ({ sessionModelCardNeedsRefresh: f.needs }));
vi.mock('../src/services/session-card-statistics.js', () => ({ sessionCardStatisticsNeedsRefresh: f.statsNeeds }));
vi.mock('../src/services/session-card-task-context.js', () => ({ sessionCardTaskContextNeedsRefresh: () => false }));
vi.mock('../src/services/session-card-codex-quota.js', () => ({ sessionCardCodexQuotaNeedsRefresh: quota.needs, pendingCardQuota: quota.pending }));
vi.mock('../src/services/session-agent-plan.js', () => ({ sessionAgentPlanNeedsRefresh: plan.needs }));
import { refreshSessionModelCards } from '../src/services/session-model-card-refresh.js';

/** 模拟已发出的普通会话卡，不包含实际用户输入或飞书凭据。 */
const live = (id: string, extra: any = {}) => ({ larkAppId: 'selected', workerPort: 9000,
  session: { sessionId: id, status: 'active', cliId: 'codex-app', rootMessageId: 'root' },
  streamCardId: 'card-' + id, streamCardNonce: 'nonce-' + id, ...extra });
beforeEach(() => {
  f.sessions = []; f.prefs = {}; f.patch.mockClear();
  f.needs.mockReset().mockReturnValue(true); f.statsNeeds.mockReset().mockReturnValue(false);
  plan.needs.mockReset().mockReturnValue(false);
});

it('运行回执纠正假空闲和重连后的假工作状态，不修改进程退出或限流卡', () => {
  const running = { phase: 'running', turnId: 'turn' };
  for (const [alive, phase, screen, expected] of [
    [true, 'running', 'idle', 'working'], [true, 'completed', 'idle', 'idle'],
    [false, 'running', 'idle', 'idle'], [true, 'running', 'limited', 'limited'],
    [true, 'completed', 'working', 'idle'], [true, 'ready', 'working', 'idle'],
    [true, 'completed', 'starting', 'idle'], [true, 'running', 'starting', 'working'],
    [false, 'completed', 'working', 'working'], [true, 'completed', 'limited', 'limited'],
  ]) {
    f.sessions = [live('s', { lastScreenStatus: screen })];
    runtime.mockReturnValue({ runnerAlive: alive, runtime: { ...running, phase } });
    expect(refreshSessionModelCards('selected')).toBe(1);
    expect(JSON.parse(f.patch.mock.lastCall![1]).status).toBe(expected);
  }
  runtime.mockReturnValue({});
});

it.each([false, true])('结论事件只刷新该话题一次，排队时收到下一轮输入 %s', async followUp => {
  const ds = live('one', { lastScreenStatus: 'working', lastMessageAt: 500, cardPatchInFlight: true });
  f.sessions = [ds, live('two')];
  runtime.mockReturnValue({ runnerAlive: true, runtime: { phase: 'completed', updatedAt: new Date(1000).toISOString() } });
  const event = { id: 'done', kind: 'assistant_final' as const, at: 1000, content: '结论' };
  appendSessionLiveEvent(ds, event);
  appendSessionLiveEvent(ds, event);
  if (followUp) ds.lastMessageAt = 2000;
  await vi.dynamicImportSettled();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.patch).toHaveBeenCalledExactlyOnceWith(ds, JSON.stringify({ status: followUp ? 'working' : 'idle' }));
  runtime.mockReturnValue({});
});

it('刚接收的输入更新工作状态，不能使用上一轮的结束回执覆盖', () => {
  f.sessions = [live('s', { lastScreenStatus: 'working', lastMessageAt: 2000 })];
  runtime.mockReturnValue({ runnerAlive: true, runtime: { phase: 'completed', updatedAt: new Date(1000).toISOString() } });
  refreshSessionModelCards('selected', 's');
  expect(JSON.parse(f.patch.mock.lastCall![1]).status).toBe('working');
  runtime.mockReturnValue({});
});

it('模型不变时仍可补齐刚出现的真实统计', () => {
  f.sessions = [live('statistics')]; f.needs.mockReturnValue(false); f.statsNeeds.mockReturnValue(true);
  expect(refreshSessionModelCards('selected')).toBe(1);
});

it('额度出现时通过相同的串行队列补刷新卡片', () => {
  f.sessions = [live('quota')];
  f.needs.mockReturnValue(false);
  quota.needs.mockReturnValueOnce(true);
  expect(refreshSessionModelCards('selected')).toBe(1);
  expect(f.patch).toHaveBeenCalledTimes(1);
  expect(refreshSessionModelCards('selected')).toBe(0);
});

it.each(['same', 'changed', 'closed'])('定向补卡等额度就绪，只补原卡 %s', async mode => {
  const ds = live('one');
  f.sessions = [ds];
  quota.pending.mockReturnValueOnce(Promise.resolve());
  quota.needs.mockReturnValue(true);
  expect(refreshSessionModelCards('selected', 'one')).toBe(1);
  if (mode === 'changed') ds.streamCardNonce = 'changed';
  if (mode === 'closed') f.sessions = [];
  await Promise.resolve();
  quota.needs.mockReturnValue(false);
  expect(f.patch).toHaveBeenCalledTimes(mode === 'same' ? 2 : 1);
});

it('Agent Plan 目录变化复用原补刷队列', () => {
  f.sessions = [live('plan')]; f.needs.mockReturnValue(false);
  plan.needs.mockReturnValueOnce(true);
  expect(refreshSessionModelCards('selected')).toBe(1);
  expect(refreshSessionModelCards('selected')).toBe(0);
});

it('专属方舟卡只依据套餐变化补刷，手动设置只刷新被操作会话', () => {
  f.sessions = [live('one'), live('two')];
  f.prefs = { env: { ARK_AGENT_PLAN_STICK_TO_MODEL: '1', ARK_AGENT_PLAN_ROOT: '/scope',
    ARK_AGENT_PLAN_APP_ID: 'cli_scope' } };
  f.sessions.forEach(ds => { ds.larkAppId = 'cli_scope'; });
  plan.needs.mockReturnValue(false);
  expect(refreshSessionModelCards('cli_scope')).toBe(0);
  plan.needs.mockReturnValue(true);
  expect(refreshSessionModelCards('cli_scope', 'two')).toBe(1);
  expect(f.patch.mock.calls[0][0].session.sessionId).toBe('two');
});

it('每批最多补三张，未变化时不发 PATCH', () => {
  f.sessions = Array.from({ length: 5 }, (_, i) => live(String(i)));
  expect(refreshSessionModelCards('selected')).toBe(3);
  expect(f.patch).toHaveBeenCalledTimes(3);
  f.needs.mockReturnValue(false); f.patch.mockClear();
  expect(refreshSessionModelCards('selected')).toBe(0);
  expect(f.patch).not.toHaveBeenCalled();
});

it('前三张持续有数据变化时，后续卡片仍可获得刷新机会', () => {
  f.sessions = Array.from({ length: 9 }, (_, i) => live('fair-' + i));
  for (let i = 0; i < 3; i++) expect(refreshSessionModelCards('selected')).toBe(3);
  expect(new Set(f.patch.mock.calls.map(([ds]) => ds.session.sessionId)).size).toBe(9);
});

it('不触碰其它机器人、关闭会话、发卡中、在途 PATCH 或下一轮待发卡', () => {
  f.sessions = [live('other', { larkAppId: 'other' }), live('posting', { streamCardId: '__posting__' }),
    live('inflight', { cardPatchInFlight: true }), live('queued', { pendingCardJson: '{}' }),
    live('next', { streamCardPending: true }), live('closed', { session: { sessionId: 'closed', status: 'closed' } })];
  expect(refreshSessionModelCards('selected')).toBe(0);
  expect(f.patch).not.toHaveBeenCalled();
});

it('仅用户点选的当前卡可以在进度更新中排队，不跳到新卡', () => {
  f.sessions = [live('clicked', { cardPatchInFlight: true }), live('other', { pendingCardJson: '{}' })];
  expect(refreshSessionModelCards('selected', 'clicked')).toBe(1);
  expect(f.patch.mock.calls[0][0].session.sessionId).toBe('clicked');
  f.sessions[0].streamCardPending = true;
  expect(refreshSessionModelCards('selected', 'clicked')).toBe(0);
});

it('保留卡片禁用和私有模式；显式强制卡仍可补齐', () => {
  f.prefs = { disableStreamingCard: true, privateCard: true };
  f.sessions = [live('disabled')];
  expect(refreshSessionModelCards('selected')).toBe(0);
  f.sessions = [live('forced', { streamingCardForced: true })];
  expect(refreshSessionModelCards('selected')).toBe(1);
});
