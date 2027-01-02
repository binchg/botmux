/** 另一端只展示正文和当前会话的选模控件。服务端从已送达消息反查话题，不信任回调提供的会话 ID。 */
import { randomUUID } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { cardModelCatalog } from '../../services/codex-card-models.js';
import { arkMenuNotice, refreshArkMenu } from '../../services/ark-menu-health.js';
import { compactAccountModel, optionKey, selectionSummary } from '../../services/company-traex.js';
import { readReplySessions } from '../../services/session-handoff-store.js';
import { sessionModelStatus, writeSessionModel, type ModelSelection } from '../../services/session-model-store.js';
import { validateModelSelection } from '../../services/session-model-selection.js';
import { requestSessionModelCardRefresh } from '../../services/session-model-card-refresh.js';
import { requestLiveModelSwitch } from '../../services/session-live-model-switch.js';
import { digest, type Pending, type TopicPairStore } from '../../services/topic-pair-store.js';
import { getActiveSessionsRegistry } from '../../core/worker-pool.js';
import { sessionKey } from '../../core/types.js';
import { updateMessage } from './client.js';
import { canTalk } from './event-access.js';
import { pairedControls, pairedFooter, selectedKey, togglePairedMenu } from './topic-pair-menu.js';

export function sessionFor(store: TopicPairStore, topic: string) {
  const { host } = store.pair, root = store.root(topic, 'host');
  if (!root) return;
  return readReplySessions(host.app).find(s => s.chatId === host.chat && s.rootMessageId === root
    && s.status === 'active' && !s.adoptedFrom && !s.agentTeam
    // 首次 fork 前 cliId 尚未落盘。仅凭主端已准备好的 Codex 启动状态识别这段窗口。
    && (s.cliId === 'codex-app' || (!s.cliId && s.pendingRepoSelection?.codexStart && !s.pendingRepoSelection.modelConfirmed)));
}
const text = (content: string) => ({ tag: 'plain_text', content });
export { pairedControls } from './topic-pair-menu.js';

/** 选项只采用主端实际目录。副端没有主端的模型客户端，也不应启动第二个进程探测。 */
export function pairedEfforts(app: string, store: TopicPairStore) {
  const catalog = cardModelCatalog(app);
  if (!catalog) return;
  const snapshot = () => catalog.models.length ? Object.fromEntries(catalog.models.map(m =>
    [optionKey(m), m.supportedReasoningEfforts.map(e => e.reasoningEffort)])) : undefined;
  // 首卡和故障恢复可能早于目录探测完成。不中断投递，也不把旧列表重新写回副端。
  if (catalog.pending) {
    void catalog.pending.then(() => {
      const choices = snapshot();
      if (choices) store.saveMenu(choices);
    }).catch(() => { /* 配对关闭或数据库占用时保留上次快照，后续回复再同步。 */ });
    return;
  }
  return snapshot();
}

export function peerReplyCard(store: TopicPairStore, job: Pending) {
  const session = sessionFor(store, job.topic);
  const status = session && sessionModelStatus(config.session.dataDir, session.sessionId);
  const current = status?.desired ?? status?.runtime?.selection;
  const { surface, efforts } = job.content;
  const live = surface === 'instant', data = JSON.parse(job.content.body);
  if (surface === 'setup' && data.elements) {
    const waiting = session?.pendingRepoSelection?.codexStart;
    for (const row of data.elements) for (const node of row.actions ?? []) {
      if (!waiting || !session || !current) return JSON.stringify({ config: { wide_screen_mode: true },
        header: { template: 'green', title: text('已按所选配置启动') },
        elements: [{ tag: 'div', text: text(current ? selectionSummary(current) : '会话已更新') }] });
      node.value = { action: 'paired_model', field: node.value.field, current: selectedKey(current), pending: digest(session.sessionId) };
    }
    return JSON.stringify(data);
  }
  const lines: string[] = live ? data.rows : data;
  const elements: any[] = lines.map(content => ({ tag: 'markdown', content }));
  if (current && session && surface !== 'progress') {
    const setup = session.pendingRepoSelection?.codexStart;
    const pending = setup && !session.pendingRepoSelection?.modelConfirmed && (!setup.deadline || setup.deadline > Date.now())
      ? digest(session.sessionId) : undefined;
    if (pending) {
      const seconds = setup?.deadline ? Math.ceil((setup.deadline - Date.now()) / 1000) : 30;
      elements.push({ tag: 'markdown', content: selectionSummary(current) + ' · ' + seconds + ' 秒后自动开始' },
        { tag: 'hr' }, pairedControls(current, pending, efforts),
        { tag: 'button', type: 'primary', text: text('立即开始'), behaviors: [
          { type: 'callback', value: { action: 'paired_model', field: 'start', current: selectedKey(current), pending } },
        ] });
    } else {
      const label = live && elements.length > 1 ? elements.pop().content
        : job.content.footer ?? compactAccountModel(status?.runtime?.selection ?? current, true);
      // 只在原卡明确提及绑定群主时，使用对端自己的群主身份重新生成提醒。
      const mention = surface === 'final' && job.content.mentionOwner ? `· <at id=${store.pair.peer.owner}></at>` : '';
      if (!live) elements.push({ tag: 'hr' });
      elements.push(pairedFooter(current, label + mention));
    }
  }
  return JSON.stringify({ schema: '2.0', config: { update_multi: true },
    ...(live ? { header: { title: text(data.title), template: data.template } } : {}), body: { elements } });
}

export function activePairSelection(store: TopicPairStore, topic: string) {
  const session = sessionFor(store, topic);
  if (!session) return;
  const status = sessionModelStatus(config.session.dataDir, session.sessionId);
  return status.desired ?? status.runtime?.selection;
}

export function pairCardAction(store: TopicPairStore, data: any) {
  const { peer } = store.pair;
  const sender = data.operator?.open_id, anchor = data.context?.open_message_id ?? data.open_message_id;
  const chat = data.context?.open_chat_id ?? data.open_chat_id;
  const { field, current, pending } = data.action.value;
  const button = field === 'start' || field === 'refresh';
  const value = button ? '' : data.action.option;
  if (!sender || !peer.users.includes(sender) || !canTalk(peer.app, peer.chat, sender)
    || chat && peer.chat !== chat || !anchor || !store.topic('peer', anchor)
    || !['model', 'effort', 'serviceTier', 'start', 'refresh', 'menu'].includes(field) || typeof value !== 'string'
    || ((button || pending !== undefined) && (typeof pending !== 'string' || !/^[a-f0-9]{64}$/.test(pending)))
    || value.length > 80 || typeof current !== 'string' || current.length > 80) {
    return { toast: { type: 'error', content: '话题或权限已失效' } };
  }
  const selection = activePairSelection(store, store.topic('peer', anchor)!);
  if (field === 'menu') {
    const card = selection && togglePairedMenu(anchor, selection, value, store.menu());
    return card ? { card, toast: { type: 'info', content: '请选择' } }
      : { toast: { type: 'error', content: '此菜单已失效，请使用最新回复。' } };
  }
  const origin = 'select-' + (data.event_id ?? data.header?.event_id ?? randomUUID());
  store.enqueue({ side: 'peer', kind: 'select', anchor, sender, origin,
    content: { type: 'text', body: JSON.stringify({ field, current, value, pending }) } });
  const card = !pending && selection && togglePairedMenu(anchor, selection);
  return { ...(card ? { card } : {}), toast: { type: 'info', content: '已提交到当前话题' } };
}

/** 只有主端能写模型设置。复用实时目录校验，拒绝旧菜单在切换后打开 Fast。 */
export async function applyPairedChoice(store: TopicPairStore, job: Pick<Pending, 'topic' | 'content'>): Promise<string | undefined> {
  const { host } = store.pair;
  const session = sessionFor(store, job.topic);
  if (!session || !getBot(host.app).resolvedAllowedUsers.includes(host.owner)) throw new Error('pair_no_session');
  const dir = config.session.dataDir, id = session.sessionId;
  const { field, value, current, pending, effort, serviceTier } = JSON.parse(job.content.body);
  const active = getActiveSessionsRegistry();
  const ds = active?.get(sessionKey(session.rootMessageId, host.app));
  // 跟主端共用一次认领和原截止时间，启动之后的旧回调不能改下一轮，更不能再执行首条消息。
  const waiting = () => ds?.session.sessionId === id && ds.pendingRepo && !ds.worker && !ds.session.pendingRepoSelection?.modelConfirmed
    && !!ds.repoCardMessageId && (ds.session.pendingRepoSelection?.codexStart?.deadline ?? 0) > Date.now();
  if (pending && (pending !== digest(id) || !waiting())) return '启动卡已过期，请使用最新回复。';
  if (field === 'refresh') {
    if (!pending || !ds || !waiting()) throw new Error('pair_stale_refresh');
    const cardId = ds.repoCardMessageId!, setup = ds.session.pendingRepoSelection?.codexStart;
    refreshArkMenu(host.app);
    const { newSessionModelCatalog } = await import('./new-session-setup.js');
    const { codexTopicCard } = await import('./codex-topic-start.js');
    const { models } = await newSessionModelCatalog(ds);
    if (!waiting() || ds.repoCardMessageId !== cardId || setup !== ds.session.pendingRepoSelection?.codexStart
        || sessionFor(store, job.topic)?.sessionId !== id) return '启动卡已过期，请使用最新回复。';
    await updateMessage(host.app, cardId, JSON.stringify(codexTopicCard(ds, models)));
    return;
  }
  if (field === 'start') {
    if (!pending || !ds || !active) throw new Error('pair_stale_start');
    const { startCodexTopic } = await import('./codex-topic-start.js');
    const cardId = ds.repoCardMessageId!;
    const receipt = waiting() && await startCodexTopic(ds, active);
    if (!receipt) return '启动卡已过期，请使用最新回复。';
    // 首卡原地确认即为两端回执。仅在原卡不能更新时补发一条通知。
    return updateMessage(host.app, cardId, JSON.stringify(receipt))
      .then(() => undefined, () => '已开始 · ' + receipt.elements[0].text.content);
  }
  const catalog = cardModelCatalog(host.app);
  await catalog?.pending;
  const models = catalog?.models ?? [];
  const state = sessionModelStatus(dir, id);
  const old = state.desired ?? state.runtime?.selection;
  if (!old || !['model', 'effort', 'serviceTier'].includes(field)) throw new Error('pair_bad_choice');
  const next = models.find(m => optionKey(m) === (field === 'model' ? value : current));
  if (!next && field === 'model' && typeof value === 'string' && value.startsWith('ark:') && arkMenuNotice(host.app)) return arkMenuNotice(host.app);
  if (!next || (field !== 'model' && selectedKey(old) !== current)
    || (field === 'serviceTier' && next.companyRoute)) throw new Error('pair_stale_choice');
  const patch = field === 'model' ? { model: value, executor: next.executor,
    effort: !next.companyRoute && old.executor === next.executor && next.supportedReasoningEfforts.some(e => e.reasoningEffort === old.effort)
      ? old.effort : next.defaultReasoningEffort,
    serviceTier: old.serviceTier === 'priority' && next.serviceTiers?.some(t => t.id === 'priority') ? 'priority' : 'default' } : { [field]: value };
  const selection = validateModelSelection({ ...patch, ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {}) }, models, old);
  const setupCard = pending && await import('./codex-topic-start.js');
  if (pending && !waiting()) return '启动卡已过期，请使用最新回复。';
  if (sessionFor(store, job.topic)?.sessionId !== id) throw new Error('pair_stale_topic');
  const saved = writeSessionModel(dir, id, selection);
  if (setupCard && ds) {
    const card = setupCard.codexTopicCard(ds, models);
    return updateMessage(host.app, ds.repoCardMessageId!, JSON.stringify(card))
      .then(() => undefined, () => '本轮已选 ' + selectionSummary(selection) + '。');
  }
  const switching = ds?.session.sessionId === id && requestLiveModelSwitch(dir, ds, saved);
  requestSessionModelCardRefresh(host.app, id);
  return '已选 ' + selectionSummary(selection) + (switching ? '，正在切换当前任务。' : '，下一轮生效。');
}
