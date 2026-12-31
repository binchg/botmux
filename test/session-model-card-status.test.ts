/** 验证实际模型补齐、三十秒节流、仅负载变化不刷新及机器人隔离。 */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionModelCardStatus, sessionModelCardNeedsRefresh } from '../src/services/session-model-card-status.js';
import { sessionModelStatus, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
import { sessionModelCardElements } from '../src/im/lark/session-model-card.js';
import { config } from '../src/config.js';

vi.mock('../src/services/session-store.js', () => ({ getSession: () => ({ larkAppId: 'selected', workingDir: '/workspace' }) }));
const dirs: string[] = [], original = config.session.dataDir;
afterEach(() => { config.session.dataDir = original; dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })); });
const setup = () => {
  const d = mkdtempSync(join(tmpdir(), 'model-card-status-')); dirs.push(d);
  writeFileSync(join(d, 'session-card-customization.json'), JSON.stringify({ bots: { selected: { modelInCard: true } } }));
  config.session.dataDir = d; return d;
};
const runtime = (dir: string, model = 'gpt-6.1-sol', load = 109) => writeSessionModelRuntime(dir, {
  sessionId: 's', pid: process.pid, phase: 'running', selection: { executor: 'traex', model, effort: 'xhigh' },
  routing: { executor: 'traex', effort: 'xhigh', loadPercent: load },
});

it('首卡不等待回执，稍后补齐到文件夹行；同卡负载波动不触发刷新', () => {
  const d = setup();
  sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 0);
  runtime(d);
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 10_000)).toBe(false);
  expect(sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 10_000)).toBe('待回执');
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 15_000)).toBe(true);
  expect(sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 15_000)).toContain('负载 109%');
  runtime(d, 'gpt-6.1-sol', 111);
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 90_000)).toBe(false);
  expect(sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 90_000)).toContain('负载 109%');
  expect(JSON.stringify(sessionModelCardElements('s', 'codex-app', 'zh', 'new-card'))).toContain('TraeX · GPT-6.1-Sol · xhigh · 负载 111%');
});

it('同卡手动选择立即显示待生效，真实回执回来后立即换型号，TraeX 不出现 Fast', () => {
  const d = setup(), read = () => sessionModelStatus(d, 's');
  runtime(d);
  sessionModelCardStatus(d, 's', read(), 'card', 0);
  const selection = { model: 'gpt-6.2-sol', effort: 'max', executor: 'traex' as const, routingMode: 'fixed' as const };
  const desired = writeSessionModel(d, 's', selection);
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 10)).toBe(true);
  expect(sessionModelCardStatus(d, 's', read(), 'card', 10)).toContain('6.1-Sol');
  const card = () => JSON.stringify(sessionModelCardElements('s', 'codex-app', 'zh', 'card'));
  expect(card()).toContain('待生效');
  expect(card()).not.toMatch(/ F[?×√]/);
  writeSessionModelRuntime(d, { sessionId: 's', pid: process.pid, phase: 'running', revision: desired.revision, selection });
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 20)).toBe(true);
  expect(sessionModelCardStatus(d, 's', read(), 'card', 20)).toContain('TraeX · GPT-6.2-Sol · max');
  expect(card()).not.toMatch(/6\.1-Sol|待生效/);
});

it('旧版长任务显示等待接续，原轮更新时刷新，收到 Ultra 回执才移除箭头', () => {
  const d = setup();
  writeFileSync(join(d, 'session-card-customization.json'), '{"bots":{"selected":{"modelInCard":true,"codexModelMenu":true}}}');
  const selection = { model: 'gpt-6.3-astra', effort: 'max', executor: 'codex-app' as const, serviceTier: 'priority' };
  const running = { sessionId: 's', pid: process.pid, phase: 'running' as const, threadId: 't', turnId: 'a', selection };
  const desired = writeSessionModel(d, 's', { ...selection, effort: 'ultra' });
  writeSessionModelRuntime(d, running);
  const card = () => JSON.stringify(sessionModelCardElements('s', 'codex-app', 'zh'));
  expect(card()).toContain('6.3-astra max F√ → Codex · 6.3-astra U F√ 等待安全接续');
  sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 0);
  writeSessionModelRuntime(d, { ...running, liveSettings: true, liveUpdate: { revision: desired.revision, status: 'updating' } });
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 15_000)).toBe(true);
  expect(card()).toContain('U F√ 切换中');
  writeSessionModelRuntime(d, { ...running, selection: desired, revision: desired.revision });
  expect(card()).toContain('6.3-astra U F√');
  expect(card()).not.toContain('→ Codex');
});

it('模型切换至少间隔三十秒，未定制的机器人不触发刷新', () => {
  const d = setup(); runtime(d);
  sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 0);
  runtime(d, 'gpt-6-astra');
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 29_999)).toBe(false);
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 30_000)).toBe(true);
  expect(sessionModelCardStatus(d, 's', sessionModelStatus(d, 's'), 'card', 30_000)).toContain('GPT-6-Astra');
  writeFileSync(join(d, 'session-card-customization.json'), '{"bots":{}}');
  expect(sessionModelCardNeedsRefresh(d, 's', 'card', 90_000)).toBe(false);
});
