/** 从原生记录走到即时卡和话题补报，飞书投递和工作进程使用内存替身。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkArkSession, predatesArkRecovery } from '../src/services/ark-session-recovery.js';
import { sessionCardStatistics } from '../src/services/session-card-statistics.js';
import { sessionModelStatus, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { readCodexSessionStatistics } from '../src/services/codex-session-statistics.js';

const f = vi.hoisted(() => ({ path: '', reply: vi.fn(async () => 'sent') }));
vi.mock('../src/services/session-store.js', () => ({ getSession: () => ({ larkAppId: 'app' }) }));
vi.mock('../src/services/ark-codex-menu.js', () => ({ arkHome: () => '/test' }));
vi.mock('../src/services/codex-transcript.js', () => ({ findCodexRolloutBySessionId: () => f.path }));
vi.mock('../src/services/company-traex.js', () => ({ dualCardEnv: () => ({ BOTMUX_LARK_APP_ID: 'app' }) }));
vi.mock('../src/services/session-agent-plan.js', () => ({ pricesFor: () => undefined }));
vi.mock('../src/im/lark/client.js', () => ({ replyMessage: f.reply }));
vi.mock('../src/im/lark/md-card.js', () => ({ buildTitledMarkdownCard: ({ md }: any) => md }));
vi.mock('../src/i18n/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/i18n/index.js')>(), localeForBot: () => 'zh',
}));

let ds: any, dir: string, now: number;
const send = vi.fn();
function add(type: string, payload: object, at: number) {
  appendFileSync(f.path, JSON.stringify({ type, payload, timestamp: new Date(at).toISOString() }) + '\n');
}
const check = (at = now, legacy = true) => checkArkSession(dir, 'app', ds, at, () => legacy);
const render = () => sessionCardStatistics(dir, 's', sessionModelStatus(dir, 's'), 'zh', 'key', now);
beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'ds-gap-'));
  f.path = join(dir, 'rollout');
  now = Date.now();
  ds = { session: { sessionId: 's', larkAppId: 'app', status: 'active', cliId: 'codex-app', rootMessageId: 'root' },
    scope: 'thread', larkAppId: 'app', lastMessageAt: now - 600000, streamCardId: 'card', streamCardNonce: 'key', worker: { send } };
  const selection = { model: 'deepseek-v4', executor: 'agent-plan-codex' as const, effort: 'low' };
  const req = writeSessionModel(dir, 's', selection);
  writeSessionModelRuntime(dir, { sessionId: 's', pid: process.pid, phase: 'running', revision: req.revision,
    selection, threadId: 'native', turnId: 'turn' });
  writeFileSync(f.path, '');
  add('event_msg', { type: 'task_started', turn_id: 'turn' }, now - 600000);
  add('response_item', { type: 'message', role: 'assistant', phase: 'commentary' }, now - 500000);
  for (let i = 1; i <= 8; i++) {
    add('response_item', { type: 'function_call', call_id: i }, now - 300000 + i);
    add('response_item', { type: 'function_call_output', call_id: i, output: '不可泄漏' }, now - 300000 + i);
  }
  add('response_item', { type: 'function_call_output', call_id: 1 }, now - 120000);
  add('response_item', { type: 'message', role: 'assistant', phase: 'final_answer' }, now - 80000);
  add('response_item', { type: 'function_call', call_id: 'next' }, now - 65000);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('重复回包和压缩摘要不计进度，真实结果只补报一次，不重发原任务', () => {
  expect(render()[0]).toContain('等工具返回65秒');
  check();
  check(now + 15000);
  expect(send).not.toHaveBeenCalled();
  expect(f.reply).toHaveBeenCalledOnce();
  expect(f.reply).toHaveBeenCalledWith('app', 'root', expect.stringContaining('8 次工具返回'), 'interactive', true,
    expect.any(String), expect.objectContaining({ kind: 'progress' }));
  expect(JSON.stringify(f.reply.mock.calls)).not.toContain('不可泄漏');
  add('response_item', { type: 'message', role: 'assistant', phase: 'commentary' }, now);
  expect(readCodexSessionStatistics(f.path, now, true)?.activity).toMatchObject({ returned: 0, pending: 1 });
  add('event_msg', { type: 'task_complete', turn_id: 'turn' }, now);
  expect(readCodexSessionStatistics(f.path, now, true)?.activity).toBeUndefined();
});

it.each(['静默', '新输入', '新回复', '私有请求', '旧卡', '跨机器人', '已关闭'])('%s不发送兜底卡', reason => {
  render();
  if (reason === '静默') ds.lastUserPrompt = '请静默等待';
  if (reason === '新输入') ds.lastMessageAt = now - 200;
  if (reason === '新回复') ds.liveEvents = [{ kind: 'assistant_progress', at: now - 200 }];
  if (reason === '私有请求') ds.pendingWaitPromises = new Map([['q', {}]]);
  if (reason === '旧卡') ds.streamCardNonce = 'new';
  if (reason === '跨机器人') ds.session.larkAppId = 'else';
  if (reason === '已关闭') ds.session.status = 'closed';
  check();
  expect(f.reply).not.toHaveBeenCalled();
});

it.each([true, false])('只在旧版稳定完成后排队一次，旧版本 %s', legacy => {
  render();
  check(now, legacy);
  const r = sessionModelStatus(dir, 's').runtime!;
  writeSessionModelRuntime(dir, { ...r, phase: 'completed' });
  check(now + 500);
  expect(send).not.toHaveBeenCalled();
  check(now + 20000);
  check(now + 40000);
  expect(send).toHaveBeenCalledTimes(legacy ? 1 : 0);
  if (legacy) expect(send).toHaveBeenCalledWith({ type: 'reload_app_runner_when_idle' });
});
it('进程必须来自本机器人且版本早于方舟恢复首版', () => {
  const root = '/tmp/target-releases/app/';
  const read = (version: string) => (path: string) => path.startsWith('/proc/')
    ? 'node\0' + root + 'a'.repeat(40) + '/dist/codex-app-runner.js\0' : JSON.stringify({ version });
  expect(predatesArkRecovery('app', 1, root, read('0.0.234'))).toBe(true);
  expect(predatesArkRecovery('app', 1, root, read('0.0.251'))).toBe(false);
  expect(predatesArkRecovery('other', 1, root, read('0.0.234'))).toBe(false);
});
