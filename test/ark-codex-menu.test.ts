/** 回归同名模型的三种执行器、冷启动菜单与档位隔离。单测不连接实际席位。 */
import { expect, it, vi } from 'vitest';
import { arkMenuIssue, arkMenuNotice, cachedArkMenu, connectorFailure, refreshArkMenu } from '../src/services/ark-menu-health.js';
import { savePairedCard, togglePairedMenu } from '../src/im/lark/topic-pair-menu.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { arkChoices, arkKey, arkMenu, arkMenuLaunch, visibleArkModel } from '../src/services/ark-codex-menu.js';
import { accountOption, compactAccountModel, optionKey, selectionSummary, traexPlanChoices } from '../src/services/company-traex.js';
import { validateModelSelection, type AvailableSessionModel } from '../src/services/session-model-selection.js';
import { parseSessionModelIntent } from '../src/services/session-model-intent.js';
import { pairedCommand } from '../src/im/lark/topic-pair-switch.js';
import { pairedControls, selectedKey } from '../src/im/lark/topic-pair-menu.js';
import { TopicPairStore } from '../src/services/topic-pair-store.js';

const sol = 'gpt-6.2-sol', ds = 'deepseek-v4.1-flash-1214', lite = 'doubao-seed-2.1-lite';
const rows = [ds, sol, lite, 'glm-5.4', 'kimi-k3.1-pro'].map(id => ({ id, selectable: true,
  reasoningLevels: id === lite ? ['high', 'minimal'] : ['max', 'high', 'xhigh'] }));
const ark = arkChoices(rows, rows.map(r => r.id));
const levels = [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }];
const models: AvailableSessionModel[] = [...ark,
  { model: sol, id: sol, executor: 'codex-app', supportedReasoningEfforts: levels, defaultReasoningEffort: 'xhigh', serviceTiers: [{ id: 'priority' }] },
  { model: sol, id: 'traex:' + sol, executor: 'traex', companyRoute: true, supportedReasoningEfforts: levels, defaultReasoningEffort: 'max' },
  { model: ds, executor: 'traex', companyRoute: true, supportedReasoningEfforts: levels, defaultReasoningEffort: 'max' }];
const selected = validateModelSelection({ model: arkKey(sol), serviceTier: 'default' }, models);

it('菜单和回复倍率按执行器及实际型号展示，同名 Codex 无倍率，选择值不含倍率', () => {
  const live = arkChoices([{ ...rows[1], displayFactor: '7.0x' }, { ...rows[0], displayFactor: '0.6×' },
    { ...rows[2], displayFactor: '1x~2x' }], [sol, ds, lite]);
  const tx = traexPlanChoices(models.slice(ark.length), { [sol]: { factor: '8×' } }, live);
  const menu = [...live, ...tx];
  expect(accountOption(menu, sol)).toBe('Cx 6.2s');
  expect(accountOption(menu, arkKey(sol))).toBe('Cx Ark 6.2s 7×');
  expect(accountOption(menu, 'traex:' + sol)).toBe('Tx 6.2s 8×');
  expect(accountOption(menu, ds)).toContain('0.6×');
  expect(accountOption(menu, arkKey(lite))).not.toContain('×');
  expect(compactAccountModel(selected, true, menu)).toBe('Cx Ark 6.2s Max 7×');
  const arkDeepSeek = validateModelSelection({ model: arkKey(ds), effort: 'max' }, models);
  expect(compactAccountModel(arkDeepSeek, true, menu)).toBe('Cx Ark DS4.1 Max');
  expect(compactAccountModel({ ...selected, executor: 'traex' }, true, menu)).toBe('Tx 6.2s Max 8×');
  expect(compactAccountModel({ ...selected, executor: 'traex', model: 'GPT-6.2-Sol' }, true, menu)).toBe('Tx 6.2s Max 8×');
  expect(compactAccountModel({ ...selected, executor: 'codex-app' }, true, menu)).not.toContain('7×');
  expect(validateModelSelection({ model: arkKey(sol) }, menu)).toEqual(selected);
  expect(traexPlanChoices(tx.slice(0, 1), undefined, live)[0].planFactor).toBeUndefined();
});

it('Ark 只展示白名单与实时可选目录的交集，Lite 没有 Max，未绑定的机器不能启动', async () => {
  expect(ark[0].id).toBe(arkKey(sol));
  expect(ark.find(r => r.model === lite)?.defaultReasoningEffort).toBe('high');
  expect(arkChoices([{ ...rows[0], retiring: true }, { ...rows[1], selectable: false }, rows[2]], [sol, ds])).toEqual([]);
  expect(await arkMenu({})).toEqual([]);
  expect(() => arkMenuLaunch({ BOTMUX_LARK_APP_ID: 'cli_x', TRAEX_COMPANY_MENU_APP_ID: 'cli_y' })).toThrow();
});

it('同名 Sol 和 DeepSeek 独立选择和调档，不能隐式转至另一个套餐或沿用 Fast', () => {
  expect(selected).toMatchObject({ executor: 'agent-plan-codex', model: sol, effort: 'max', routingMode: 'fixed' });
  expect(selectedKey(selected)).toBe(arkKey(sol));
  expect(validateModelSelection({ effort: 'xhigh' }, models, selected).executor).toBe('agent-plan-codex');
  expect(validateModelSelection({ model: sol }, models, selected).executor).toBe('codex-app');
  expect(validateModelSelection({ model: 'traex:' + sol }, models, selected).executor).toBe('traex');
  expect(validateModelSelection({ model: ds }, models, selected).executor).toBe('traex');
  expect(validateModelSelection({ model: arkKey(ds) }, models, selected).executor).toBe('agent-plan-codex');
  expect(() => validateModelSelection({ effort: 'xhigh' }, models.slice(ark.length), selected)).toThrow();
  expect(() => validateModelSelection({ serviceTier: 'priority' }, models, selected)).toThrow();
  expect(() => validateModelSelection({ routingMode: 'adaptive' }, models, selected)).toThrow();
  expect(compactAccountModel(selected)).toBe('Cx Ark · 6.2s Max');
  expect(selectionSummary(selected)).toBe('Cx Ark 6.2s · max');
});

it('精简选项不影响原始目录和历史会话校验', () => {
  const extra = ['ark-code-latest', 'doubao-seed-2.2-turbo', 'doubao-seed-evolving', 'coze-2.2-turbo', lite];
  const keep = [sol, ds, 'gpt-6.2-astra', 'glm-5.4', 'kimi-k3.1-pro', 'gpt-6.1-sol', 'gpt-6-astra'];
  const ids = [...extra, ...keep];
  const source = arkChoices(ids.map(id => ({ ...rows[0], id })), ids);
  expect(source).toHaveLength(12);
  expect(source.map(m => m.model).filter(visibleArkModel).sort()).toEqual(keep.sort());
});

it('新前缀可按同名型号精确切换，不把套餐模型误选成原生 Codex', () => {
  for (const [prefix, executor, key] of [['Cx Ark', 'agent-plan-codex', arkKey(sol)], ['Cx', 'codex-app', sol],
    ['Tx', 'traex', 'traex:' + sol]]) {
    const text = '切换到 ' + prefix + ' 6.2s XH';
    expect(parseSessionModelIntent(text, false, true)).toMatchObject({ executor, model: sol, effort: 'xhigh' });
    expect(pairedCommand({ type: 'text', body: JSON.stringify({ text }) })?.value).toBe(key);
  }
  expect(parseSessionModelIntent('切换到 tx GLM', false, true)?.model).toBe('glm-5.4-ap');
  expect(parseSessionModelIntent('切换到 cx ark GLM', false, true)?.model).toBe('glm-5.4');
  for (const text of ['切换到 Cx Ark 6.2s Fast', '切换到 Tx 6.2s Fast', '切换到 Cx GLM', 'Cx Ark 和 Tx 区别']) {
    expect(parseSessionModelIntent(text, false, true)).toBeUndefined();
  }
});

it('只拦截明确的 Ark 命令，双端短名一致，保留原有 Kimi 指令', () => {
  const pair = (text: string) => pairedCommand({ type: 'text', body: JSON.stringify({ text }) });
  for (const [name, model] of [['6.2s', sol], ['6.2 Astra', 'gpt-6.2-astra'], ['Kimi', 'kimi-k3.1-pro'], ['GLM', 'glm-5.4'], ['DeepSeek', ds]]) {
    const text = '切换到 Ark ' + name;
    expect(pair(text)).toMatchObject({ field: 'model', value: arkKey(model), effort: 'max' });
    expect(parseSessionModelIntent(text, false, true)).toMatchObject({ executor: 'agent-plan-codex', model, effort: 'max' });
  }
  expect(pair('/model Ark 6.2 Sol XH')?.effort).toBe('xhigh');
  expect(pair('切换到 Ark 6.2s Fast')).toBeUndefined();
  expect(pair('切换到 Ark GLM 可以吗')).toBeUndefined();
  expect(pair('切换到 Kimi')?.value).toBe('kimi-k3.1-pro-ap');
});

it('副端重载后恢复主端菜单顺序、完整档位和当前选中项，隐藏 Ark 速度开关', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ark-menu-'));
  const pair = { host: { app: 'cli_host', chat: 'oc_host', owner: 'ou_h', users: ['ou_h'] },
    peer: { app: 'cli_peer', chat: 'oc_peer', owner: 'ou_p', users: ['ou_p'] }, since: 1 };
  const efforts = Object.fromEntries(models.map(m => [optionKey(m), m.supportedReasoningEfforts.map(e => e.reasoningEffort)]));
  let store = new TopicPairStore(dir, pair);
  try {
    store.enqueue({ side: 'host', kind: 'user', anchor: 'root', origin: 'root', sender: 'ou_h', content: { type: 'text', body: '{}' } });
    store.enqueue({ side: 'host', kind: 'answer', anchor: 'root', origin: 'answer', content: { type: 'interactive', body: '[]', efforts } });
    store.db.close();
    store = new TopicPairStore(dir, pair);
    const controls = pairedControls(selected, undefined, store.menu()).columns[0].elements;
    expect(controls).toHaveLength(2);
    expect(controls[0]?.initial_option).toBe(arkKey(sol));
    expect(controls[0]?.options.map(o => o.value)).toEqual(models.map(optionKey));
    expect(controls[1]?.options.map(o => o.value)).toEqual(['high', 'xhigh', 'max']);
    savePairedCard('old', JSON.stringify({ body: { elements: [{ field: 'menu' }] } }), { [sol]: ['max'] });
    const reopened = togglePairedMenu('old', selected, 'model', store.menu());
    expect(reopened?.data.body.elements[0].options.map((o: { value: string }) => o.value)).toEqual(models.map(optionKey));
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('强制升级只传递固定原因，合并并发请求，短时重试后恢复完整目录', async () => {
  vi.useFakeTimers();
  try {
    const failure = connectorFailure({ stdout: JSON.stringify({ error: { code: 'update_required', message: 'private' } }) });
    const probe = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(ark);
    const menu = () => cachedArkMenu('retry', 'binding', probe);
    expect(await Promise.all([menu(), menu()])).toEqual([[], []]);
    expect(arkMenuIssue('retry')).toBe('update_required');
    expect(arkMenuNotice('retry')).toContain('更新');
    expect(arkMenuNotice('retry')).not.toContain('private');
    vi.advanceTimersByTime(4999);
    expect(await menu()).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(await menu()).toEqual(ark);
    expect(arkMenuNotice('retry')).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('手动刷新只重试当前失败绑定，旧探测不得覆盖新绑定', async () => {
  const error = connectorFailure({ stdout: 'private' });
  const old = cachedArkMenu('manual', 'old', async () => { throw error; });
  expect(await cachedArkMenu('manual', 'new', async () => ark)).toEqual(ark);
  await old;
  expect(arkMenuIssue('manual')).toBeUndefined();
  expect(await cachedArkMenu('other', 'b', async () => { throw error; })).toEqual([]);
  expect(arkMenuIssue('other')).toBe('unavailable');
  refreshArkMenu('other');
  refreshArkMenu('manual');
  expect(await cachedArkMenu('other', 'b', async () => ark)).toEqual(ark);
  expect(await cachedArkMenu('manual', 'new', async () => [])).toEqual(ark);
});
