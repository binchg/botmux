/** 让两端同时打开同一持久队列。用飞书接口夹具验证单会话、原话题回复、断线重投和授权边界。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { TopicPairStore, readTopicPair, type TopicPair } from '../src/services/topic-pair-store.js';
import { PairRuntime } from '../src/im/lark/topic-pair.js';
import { answerContent } from '../src/im/lark/topic-pair-content.js';
import { pairedControls, pairCardAction } from '../src/im/lark/topic-pair-card.js';
import { readSessionModel, writeSessionModel } from '../src/services/session-model-store.js';
import * as menus from '../src/services/codex-card-models.js';
import * as client from '../src/im/lark/client.js';
import * as workers from '../src/core/worker-pool.js';
import { sessionKey } from '../src/core/types.js';

const pair: TopicPair = {
  host: { app: 'cli_internal', chat: 'oc_one', owner: 'ou_one', users: ['ou_one'] },
  peer: { app: 'cli_partner', chat: 'oc_two', owner: 'ou_two', users: ['ou_two', 'ou_alt'] },
  since: 100,
};
const f = vi.hoisted(() => ({ bots: new Map<string, any>(), extra: false }));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBotClient: (app: string) => f.bots.get(app).client, getBot: (app: string) => f.bots.get(app),
}));
vi.mock('../src/im/lark/event-access.js', async original => ({
  ...await original<typeof import('../src/im/lark/event-access.js')>(), canTalk: () => true,
}));
const original = config.session.dataDir;
let dir: string, host: PairRuntime, peer: PairRuntime;
const answers: any[] = [], sessions = new Set<string>();
const handlers = {
  isSessionOwner: (id: string) => sessions.has(id),
  handleNewTopic: async (event: any, ctx: any) => { sessions.add(ctx.anchor); answers.push({ seed: true, event, ctx }); },
  handleThreadReply: async (event: any, ctx: any) => { answers.push({ seed: false, event, ctx }); },
  handleCardAction: async () => {},
};
const send = vi.fn(async (args: any) => ({ code: 0, data: { message_id: 'om_' + args.data.uuid } }));
beforeEach(() => {
  dir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'paired-'));
  writeFileSync(join(dir, 'topic-pair.json'), JSON.stringify(pair), { mode: 0o600 });
  f.extra = false; answers.length = 0; sessions.clear(); send.mockClear();
  for (const ep of [pair.host, pair.peer]) {
    const api = { chat: { get: async () => ({ code: 0, data: { owner_id: ep.owner, user_count: ep.users.length, bot_count: 1 } }) },
      chatMembers: { get: async () => ({ code: 0, data: { items: [...ep.users, ...(f.extra ? ['ou_other'] : [])]
        .map(member_id => ({ member_id })) } }) },
      message: { create: send, reply: send } };
    f.bots.set(ep.app, { resolvedAllowedUsers: [ep.owner], client: { im: { v1: api } } });
  }
  host = new PairRuntime(new TopicPairStore(dir, pair), 'host', handlers);
  peer = new PairRuntime(new TopicPairStore(dir, pair), 'peer', handlers);
});
afterEach(() => {
  vi.restoreAllMocks();
  host.store.db.close(); peer.store.db.close(); config.session.dataDir = original;
  rmSync(dir, { recursive: true, force: true });
});
function input(side: 'host' | 'peer', id: string, root = '', sender = pair[side].owner, type = 'user') {
  const ep = pair[side], data = { sender: { sender_id: { open_id: sender }, sender_type: type },
    message: { message_id: id, chat_id: ep.chat, root_id: root, message_type: 'text', create_time: '200', content: JSON.stringify({ text: '测试 ' + id }) } };
  return { data, ...data, handlers, chatId: ep.chat, chatType: 'group' as const, messageId: id, larkAppId: ep.app };
}
const card = JSON.stringify({ schema: '2.0', body: { elements: [
  { tag: 'markdown', content: '最终结果' }, { tag: 'markdown', text_size: 'notation_small_v2', content: '发送给 <at id=ou_one></at>' },
  { tag: 'button', action: 'terminal', url: 'https://example.invalid' },
] } });

it('外部发起、内部回答、外部跟帖只执行一次，回复与两侧后续输入都指向同一根', async () => {
  await peer.receive(input('peer', 'om_a', '', 'ou_alt'));
  await peer.receive(input('peer', 'om_a', '', 'ou_alt'));
  await host.drain();
  expect(answers).toHaveLength(1);
  const root = answers[0].ctx.anchor;
  expect(host.store.peerSource(pair.host.app, pair.host.chat, root)).toBe(pair.peer.app);
  expect(host.store.peerSource(pair.host.app, 'oc_other', root)).toBeUndefined();
  expect(answers[0].seed).toBe(true);
  expect(answers[0].ctx.larkAppId).toBe(pair.host.app);
  host.answer(pair.host.app, root, 'om_answer', 'interactive', card);
  host.answer(pair.host.app, root, 'om_answer', 'interactive', card);
  await peer.drain();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0].path.message_id).toBe('om_a');
  expect(send.mock.calls[1][0].data.content).toContain('最终结果');
  expect(send.mock.calls[1][0].data.content).not.toMatch(/terminal|ou_one|example/);
  await peer.receive(input('peer', 'om_b', 'om_a'));
  await host.drain();
  expect(answers[1]).toMatchObject({ seed: false, ctx: { anchor: root } });
  expect(sessions.size).toBe(1);
  await host.receive(input('host', 'om_back', root), root);
  await peer.drain();
  expect(send.mock.calls.at(-1)![0].path.message_id).toBe('om_a');
  expect(answers).toHaveLength(2);
  expect(host.store.db.prepare('SELECT COUNT(*) n FROM jobs WHERE payload IS NOT NULL').get()?.n).toBe(0);
});

it('原会话首次追问创建配对，重启后引用副本仍回到该会话，无关回复不转发', async () => {
  sessions.add('om_old');
  host.answer(pair.host.app, 'om_old', 'om_previous', 'interactive', card);
  await host.receive(input('host', 'om_follow', 'om_old'), 'om_old');
  expect(host.store.peerSource(pair.host.app, pair.host.chat, 'om_old')).toBe(pair.peer.app);
  expect(host.store.peerSource(pair.host.app, pair.host.chat, 'om_follow')).toBeUndefined();
  peer.store.db.close();
  peer = new PairRuntime(new TopicPairStore(dir, pair), 'peer', handlers);
  await peer.drain();
  const copy = 'om_' + send.mock.calls[0][0].data.uuid;
  expect(send).toHaveBeenCalledTimes(1);
  await peer.receive(input('peer', 'om_next', copy));
  await host.drain();
  expect(answers[0]).toMatchObject({ seed: false, ctx: { anchor: 'om_old' } });
});

it('陌生账号、其他群、机器人回声和旧消息都不能开工，新增群成员阻断同步', async () => {
  await peer.receive(input('peer', 'om_bad', '', 'ou_bad'));
  await peer.receive(input('peer', 'om_bot', '', 'ou_two', 'app'));
  await peer.receive({ ...input('peer', 'om_another'), chatId: 'oc_wrong' });
  const early = input('host', 'om_past'); early.message.create_time = '50';
  await host.receive(early);
  expect(send).not.toHaveBeenCalled();
  await peer.receive(input('peer', 'om_ok'));
  f.extra = true;
  await host.drain();
  expect(answers).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(host.store.db.prepare('SELECT state FROM jobs').get()?.state).toBe('pending');
});

it('队列过租约后保持消息键，已认领执行的消息不得自动二次调用模型', async () => {
  await peer.receive(input('peer', 'om_once'));
  const first = host.store.claim('host', 1000)!;
  expect(host.store.claim('host', 2000)).toBeUndefined();
  const retry = host.store.claim('host', 200000)!;
  expect(first.key).toBe(retry.key);
  expect(host.store.dispatch(retry)).toBe(true);
  expect(host.store.dispatch(first)).toBe(false);
  expect(host.store.claim('host', 400000)).toBeUndefined();
});

it('卡片确认按真实消息绑定，非授权点击、错误群和未绑定卡片均拒绝', async () => {
  expect(readTopicPair(dir)).toEqual(pair);
  const event = { action: { value: { action: 'paired_model', field: 'model', current: 'gpt-6.3-astra' }, option: 'traex:gpt-6.2-sol' },
    context: { open_chat_id: pair.peer.chat, open_message_id: 'om_card' }, operator: { open_id: 'ou_alt' } };
  expect(pairCardAction(peer.store, event).toast.type).toBe('error');
  peer.store.bind('topic', 'peer', 'om_root', 'om_card');
  expect(pairCardAction(peer.store, { ...event, operator: { open_id: 'ou_bad' } }).toast.type).toBe('error');
  expect(pairCardAction(peer.store, { ...event, context: { ...event.context, open_chat_id: 'oc_other' } }).toast.type).toBe('error');
  expect(pairCardAction(peer.store, event).toast.type).toBe('info');
  expect(host.store.claim('host')?.kind).toBe('select');
});

it('首次开工前没有 cliId 时显示选模，修改首轮参数，拒绝迟到的启动卡回调', async () => {
  await peer.receive(input('peer', 'om_first'));
  await host.drain();
  const root = answers[0].ctx.anchor, app = pair.host.app, id = 'new-topic';
  const pendingRepoSelection = { codexStart: { deadline: Date.now() + 30_000 }, cardMessageId: 'om_setup' };
  const session = { sessionId: id, rootMessageId: root, larkAppId: app, chatId: pair.host.chat, status: 'active', pendingRepoSelection };
  const ds = { session, larkAppId: app, pendingRepo: true, repoCardMessageId: 'om_setup' };
  writeFileSync(join(dir, 'sessions-' + app + '.json'), JSON.stringify({ [id]: session }));
  writeSessionModel(dir, id, { model: 'glm-5.4-ap', executor: 'traex', effort: 'max', serviceTier: 'default' });
  vi.spyOn(workers, 'getActiveSessionsRegistry').mockReturnValue(new Map([[sessionKey(root, app), ds as any]]));
  vi.spyOn(menus, 'cardModelCatalog').mockReturnValue({ mode: 'codex', expires: Date.now() + 10000, models: [
    { model: 'gpt-6.2-sol', id: 'traex:gpt-6.2-sol', executor: 'traex', companyRoute: true, defaultReasoningEffort: 'max',
      supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] },
  ] });
  const update = vi.spyOn(client, 'updateMessage').mockResolvedValue(undefined);
  host.answer(app, root, 'om_setup', 'interactive', JSON.stringify({ elements: [{ action: 'new_session_quick_start' }] }));
  await peer.drain();
  const first = send.mock.calls.at(-1)![0].data;
  expect(first.content).toContain('立即开始');
  expect(first.content).toContain('GLM 5.4 · max');
  expect(first.content).not.toContain('Fast ON');
  const select = JSON.parse(first.content).body.elements.find((node: any) => node.tag === 'column_set').columns[0].elements[0];
  expect(select.options).toHaveLength(6);
  const choose = (option: string) => pairCardAction(peer.store, { action: { value: select.behaviors[0].value, option },
    context: { open_chat_id: pair.peer.chat, open_message_id: 'om_' + first.uuid }, operator: { open_id: 'ou_alt' } });
  expect(choose('traex:gpt-6.2-sol').toast.type).toBe('info');
  await host.drain();
  expect(readSessionModel(dir, id)).toMatchObject({ executor: 'traex', model: 'gpt-6.2-sol', effort: 'max' });
  expect(update).toHaveBeenCalledWith(app, 'om_setup', expect.stringContaining('traex:gpt-6.2-sol'));
  expect(send).toHaveBeenCalledTimes(2);
  await peer.drain();
  ds.pendingRepo = false;
  choose('glm-5.4-ap');
  await host.drain();
  expect(send.mock.calls.at(-1)![0].data.content).toContain('启动卡已过期');
  expect(readSessionModel(dir, id)?.model).toBe('gpt-6.2-sol');
});

it('镜像副本不含通用审批入口，仅 Codex 显示 Fast，四个 TraeX 只开放指定档位', () => {
  expect(answerContent('interactive', '{"config":{},"elements":[]}')).toBeUndefined();
  const native = JSON.stringify(pairedControls({ executor: 'codex-app', model: 'gpt-6.2-sol', effort: 'xhigh' }));
  expect(native).toContain('Fast ON');
  expect(native).toContain('TraeX 6.2 Sol');
  for (const model of ['deepseek-v4.1-flash-1214', 'kimi-k3.1-pro-ap', 'glm-5.4-ap', 'gpt-6.2-sol']) {
    const controls = JSON.stringify(pairedControls({ executor: 'traex', model, effort: 'max' }));
    expect(controls).not.toContain('Fast ON');
    expect(controls.includes('xhigh')).toBe(model === 'gpt-6.2-sol');
  }
});

it('双端文字切换共用同一会话，独立切换不触发模型，后续任务正常转交', async () => {
  await peer.receive(input('peer', 'om_switch'));
  await host.drain();
  const root = answers[0].ctx.anchor, app = pair.host.app, id = 'existing';
  writeFileSync(join(dir, 'sessions-' + app + '.json'), JSON.stringify({ [id]: {
    sessionId: id, rootMessageId: root, larkAppId: app, chatId: pair.host.chat, status: 'active', cliId: 'codex-app' } }));
  writeSessionModel(dir, id, { model: 'gpt-6.3-astra', executor: 'codex-app', effort: 'xhigh', serviceTier: 'priority' });
  const levels = [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }];
  vi.spyOn(menus, 'cardModelCatalog').mockReturnValue({ mode: 'codex', expires: Date.now() + 10000, models: [
    { model: 'gpt-6.2-sol', id: 'traex:gpt-6.2-sol', executor: 'traex', companyRoute: true, defaultReasoningEffort: 'max', supportedReasoningEfforts: levels },
    { model: 'gpt-6.2-sol', executor: 'codex-app', defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: levels, serviceTiers: [{ id: 'priority' }] },
  ] });
  const ext = input('peer', 'om_cmd', 'om_switch');
  ext.message.content = JSON.stringify({ text: '切换到 TraeX 6.2 sol XH' });
  await peer.receive(ext);
  await host.drain();
  await peer.drain();
  expect(readSessionModel(dir, id)).toMatchObject({ executor: 'traex', effort: 'xhigh', serviceTier: 'default' });
  const local = input('host', 'om_cmd2', root);
  local.message.content = JSON.stringify({ text: '切换到 Codex 6.2 sol XH Fast ON' });
  expect(await host.receive(local, root)).toBe(true);
  expect(readSessionModel(dir, id)).toMatchObject({ executor: 'codex-app', serviceTier: 'priority' });
  expect(answers).toHaveLength(1);
  await peer.receive(input('peer', 'om_more', 'om_switch'));
  // 跟帖排在上一条切换指令的双端确认之后。
  await peer.drain();
  await host.drain();
  expect(answers).toHaveLength(2);
});

it('普通进度只传正文，最终卡在同一页脚展开一项，固定选模不再重复投递准入通知', async () => {
  await peer.receive(input('peer', 'om_first'));
  await host.drain();
  const root = answers[0].ctx.anchor, app = pair.host.app, id = 'ongoing';
  writeFileSync(join(dir, 'sessions-' + app + '.json'), JSON.stringify({ [id]: {
    sessionId: id, rootMessageId: root, larkAppId: app, chatId: pair.host.chat, status: 'active', cliId: 'codex-app' } }));
  writeSessionModel(dir, id, { model: 'gpt-6.2-sol', executor: 'traex', effort: 'xhigh', serviceTier: 'default' });
  const progress = (content: string) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content }] } });
  host.answer(app, root, 'om_admit', 'interactive', progress('已按指定模型发送请求，等待上游准入；本会话保持指定模型。'));
  host.answer(app, root, 'om_progress', 'interactive', progress('排队第 2 位'));
  host.answer(app, root, 'om_final', 'interactive', card);
  await peer.drain();
  expect(send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(send.mock.calls[1][0].data.content).body.elements).toEqual([{ tag: 'markdown', content: '排队第 2 位' }]);
  const reply = send.mock.calls[2][0].data;
  expect(reply.content).not.toMatch(/select_static|Fast|ou_one|terminal/);
  const menu = JSON.parse(reply.content).body.elements.at(-1).columns[1].elements[0];
  expect(menu.tag).toBe('overflow');
  const open = (option: string) => pairCardAction(peer.store, {
    operator: { open_id: 'ou_alt' }, context: { open_chat_id: pair.peer.chat, open_message_id: 'om_' + reply.uuid },
    action: { value: menu.behaviors[0].value, option } });
  expect(open('effort').card?.data.body.elements.at(-2).options.map((o: any) => o.value)).toEqual(['xhigh', 'max']);
  expect(open('model').card?.data.body.elements.at(-2)).toMatchObject({ tag: 'select_static', width: 'fill' });
  expect(open('serviceTier').toast.type).toBe('error');
  expect(host.store.claim('host')).toBeUndefined();
});

it('即时卡只同步绑定的统计摘要，更新合并且在途刷新不丢，正文不等待状态卡', async () => {
  await peer.receive(input('peer', 'om_live'));
  await host.drain();
  const root = answers[0].ctx.anchor, app = pair.host.app, id = 'working';
  writeFileSync(join(dir, 'sessions-' + app + '.json'), JSON.stringify({ [id]: {
    sessionId: id, rootMessageId: root, larkAppId: app, chatId: pair.host.chat, status: 'active', cliId: 'codex-app' } }));
  writeSessionModel(dir, id, { model: 'gpt-6.3-astra', executor: 'codex-app', effort: 'xhigh' });
  const line = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  const frame = (n: number, session = id) => JSON.stringify({ header: { title: { content: '话题' }, template: 'blue' }, elements: [
    line('📁 /tmp/private/repo · 模型'), line('额度 80%'),
    { tag: 'column_set', columns: [{ elements: [line('工具 ' + n)] }, { elements: [{ tag: 'overflow', value: {
      action: 'session_model_open', root_id: root, session_id: session, surface: 'codex_instant' } }] }] },
    line('终端私有内容'), { tag: 'button', url: 'https://example.invalid' }] });
  host.answer(app, root, 'om_wrong', 'interactive', frame(0, 'bad'));
  host.answer(app, root, 'om_stream', 'interactive', frame(1));
  await peer.drain();
  expect(send).toHaveBeenCalledTimes(2);
  const first = send.mock.calls[1][0].data;
  expect(first.content).toContain('额度 80%');
  expect(first.content).toMatch(/overflow/);
  expect(first.content).not.toMatch(/private|终端私有内容|example|select_static/);
  const patch = vi.spyOn(client, 'updateMessage').mockImplementation(async () => {
    host.answer(app, 'om_stream', 'om_stream', 'patch', frame(4));
  });
  for (const n of [1, 2, 3]) host.answer(app, 'om_stream', 'om_stream', 'patch', frame(n));
  await peer.drain();
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch).toHaveBeenLastCalledWith(pair.peer.app, 'om_' + first.uuid, expect.stringContaining('工具 4'));
  expect(send).toHaveBeenCalledTimes(2);
  const recall = vi.spyOn(client, 'deleteMessage').mockResolvedValue(true);
  host.answer(app, root, root, 'recall', '');
  host.answer(app, root, 'om_stream', 'recall', '');
  host.answer(app, root, 'om_stream', 'recall', '');
  host.answer(app, 'om_stream', 'om_stream', 'patch', frame(5));
  await peer.drain();
  expect(recall).toHaveBeenCalledExactlyOnceWith(pair.peer.app, 'om_' + first.uuid);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(peer.store.claim('peer')).toBeUndefined();
});
