/** 另一端只展示正文和当前会话的选模控件。服务端从已送达消息反查话题，不信任回调提供的会话 ID。 */
import { randomUUID } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { cardModelCatalog } from '../../services/codex-card-models.js';
import { optionKey, shortModelName, selectionSummary } from '../../services/company-traex.js';
import { readReplySessions } from '../../services/session-handoff-store.js';
import { sessionModelStatus, writeSessionModel, type ModelSelection } from '../../services/session-model-store.js';
import { validateModelSelection } from '../../services/session-model-selection.js';
import { requestSessionModelCardRefresh } from '../../services/session-model-card-refresh.js';
import type { Pending, TopicPairStore } from '../../services/topic-pair-store.js';
import { canTalk } from './event-access.js';

function sessionFor(store: TopicPairStore, topic: string) {
  const { host } = store.pair, root = store.root(topic, 'host');
  if (!root) return;
  return readReplySessions(host.app).find(s => s.chatId === host.chat && s.rootMessageId === root
    && s.status === 'active' && s.cliId === 'codex-app' && !s.adoptedFrom && !s.agentTeam);
}
const text = (content: string) => ({ tag: 'plain_text', content });
const sol = 'gpt-6.2-sol';
const names = ['gpt-6.3-astra', sol, 'deepseek-v4.1-flash-1214', 'traex:' + sol, 'kimi-k3.1-pro-ap', 'glm-5.4-ap'];
const selectedKey = (s: ModelSelection) => s.executor === 'traex' && s.model === sol ? 'traex:' + sol : s.model;

export function pairedControls(selection: ModelSelection) {
  const current = selectedKey(selection);
  const select = (field: string, name: string, values: string[], initial: string) => ({
    tag: 'select_static', placeholder: text(name), width: 'fill',
    ...(values.includes(initial) ? { initial_option: initial } : {}),
    options: values.map(value => ({ value, text: text(field === 'model' ? shortModelName(value)
      : field === 'serviceTier' ? (value === 'priority' ? 'Fast ON' : 'Fast OFF') : value) })),
    behaviors: [{ type: 'callback', value: { action: 'paired_model', field, current } }],
  });
  const nodes = [select('model', '模型', names, current)];
  if (selection.executor !== 'traex') {
    nodes.push(select('serviceTier', 'Fast', ['default', 'priority'], selection.serviceTier ?? 'default'));
  } else if (selection.model === sol) {
    nodes.push(select('effort', '推理', ['xhigh', 'max'], selection.effort));
  }
  return { tag: 'column_set', flex_mode: 'none', columns: nodes.map((control, i) => ({
    tag: 'column', width: 'weighted', weight: i ? 1 : 2, elements: [control],
  })) };
}

export function peerReplyCard(store: TopicPairStore, job: Pending) {
  const session = sessionFor(store, job.topic);
  const status = session && sessionModelStatus(config.session.dataDir, session.sessionId);
  const current = status?.desired ?? status?.runtime?.selection;
  const elements: any[] = JSON.parse(job.content.body).map((content: string) => ({ tag: 'markdown', content }));
  if (current) elements.push({ tag: 'hr' }, pairedControls(current));
  return JSON.stringify({ schema: '2.0', config: { update_multi: true }, body: { elements } });
}

export function pairCardAction(store: TopicPairStore, data: any) {
  const { peer } = store.pair;
  const sender = data.operator?.open_id, anchor = data.context?.open_message_id ?? data.open_message_id;
  const chat = data.context?.open_chat_id ?? data.open_chat_id;
  const { field, current } = data.action.value, value = data.action.option;
  if (!sender || !peer.users.includes(sender) || !canTalk(peer.app, peer.chat, sender)
    || chat && peer.chat !== chat || !anchor || !store.topic('peer', anchor)
    || !['model', 'effort', 'serviceTier'].includes(field) || typeof value !== 'string'
    || value.length > 80 || typeof current !== 'string' || current.length > 80) {
    return { toast: { type: 'error', content: '话题或权限已失效' } };
  }
  const origin = 'select-' + (data.event_id ?? data.header?.event_id ?? randomUUID());
  store.enqueue({ side: 'peer', kind: 'select', anchor, sender, origin,
    content: { type: 'text', body: JSON.stringify({ field, current, value }) } });
  return { toast: { type: 'info', content: '已提交到当前话题' } };
}

/** 只有主端能写模型设置。复用实时目录校验，拒绝旧菜单在切换后打开 Fast。 */
export async function applyPairedChoice(store: TopicPairStore, job: Pending): Promise<string> {
  const { host } = store.pair;
  const session = sessionFor(store, job.topic);
  if (!session || !getBot(host.app).resolvedAllowedUsers.includes(host.owner)) throw new Error('pair_no_session');
  const dir = config.session.dataDir, id = session.sessionId;
  const catalog = cardModelCatalog(host.app);
  await catalog?.pending;
  const models = catalog?.models ?? [];
  const state = sessionModelStatus(dir, id);
  const old = state.desired ?? state.runtime?.selection;
  const { field, value, current } = JSON.parse(job.content.body);
  if (!old || !['model', 'effort', 'serviceTier'].includes(field)) throw new Error('pair_bad_choice');
  const next = models.find(m => optionKey(m) === (field === 'model' ? value : current));
  if (!next || (field !== 'model' && selectedKey(old) !== current)
    || (field === 'serviceTier' && next.companyRoute)) throw new Error('pair_stale_choice');
  const patch = field === 'model' ? { model: value, executor: next.executor, effort: next.defaultReasoningEffort,
    serviceTier: next.companyRoute || old.executor === 'traex' ? 'default' : old.serviceTier } : { [field]: value };
  const selection = validateModelSelection(patch, models, old);
  if (sessionFor(store, job.topic)?.sessionId !== id) throw new Error('pair_stale_topic');
  writeSessionModel(dir, id, selection);
  requestSessionModelCardRefresh(host.app, id);
  return '已选 ' + selectionSummary(selection) + '，下一轮生效。';
}
