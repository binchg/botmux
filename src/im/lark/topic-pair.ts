/** 同一 Devbox 的两个飞书入口。主端持有唯一工作会话，另一端仅收发授权消息，按原话题回贴。 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config.js';
import { getBot, getBotClient } from '../../bot-registry.js';
import { logger } from '../../utils/logger.js';
import { digest, readTopicPair, TopicPairStore, type Endpoint, type Pending, type Side } from '../../services/topic-pair-store.js';
import { observeTopicReplies } from '../../services/topic-pair-events.js';
import { answerContent, instantSummary, pairedUserContent, uploadPairContent } from './topic-pair-content.js';
import { activePairSelection, applyPairedChoice, pairCardAction, pairedEfforts, peerReplyCard, sessionFor } from './topic-pair-card.js';
import { expandedCard, savePairedCard, recoverPairedMenu } from './topic-pair-menu.js';
import { deleteMessage, updateMessage } from './client.js';
import { pairedCommand, switchByText } from './topic-pair-switch.js';
import { dispatchSessionMessage } from './regular-group-continuation.js';
import { canTalk } from './event-access.js';
import { parseEventMessage } from './message-parser.js';
import type { EventHandlers } from './event-types.js';
import type { IncomingMessageContext } from './event-message-context.js';

let runtime: PairRuntime | undefined;

/** 任一侧增加成员、移交群主或新增机器人，停止同步。群授权仍需在 Botmux 配置中有效。 */
export async function verifyEndpoint(endpoint: Endpoint) {
  const { app, chat, users, owner } = endpoint;
  const api = getBotClient(app).im.v1;
  const [info, members] = await Promise.all([
    api.chat.get({ path: { chat_id: chat }, params: { user_id_type: 'open_id' } }),
    api.chatMembers.get({ path: { chat_id: chat }, params: { member_id_type: 'open_id', page_size: 100 } }),
  ]);
  const actual = members.data?.items?.map(m => m.member_id) ?? [];
  if (info.code !== 0 || members.code !== 0 || info.data?.owner_id !== owner
    || Number(info.data?.bot_count) !== 1 || Number(info.data?.user_count) !== users.length || members.data?.has_more
    || actual.length !== users.length || users.some(id => !actual.includes(id) || !canTalk(app, chat, id))
    || !getBot(app).resolvedAllowedUsers.includes(owner)) throw new Error('pair_members_changed');
}

export class PairRuntime {
  private draining = false;
  private input = Promise.resolve();
  constructor(readonly store: TopicPairStore, readonly side: Side, private handlers: EventHandlers) {}
  get endpoint() { return this.store.pair[this.side]; }
  enabled() {
    return JSON.stringify(readTopicPair(config.session.dataDir)) === JSON.stringify(this.store.pair);
  }

  /** 外部入口只接受列入本群名单的两端账号。消息可转入同一工作线程，不代理管理命令或权限变更。 */
  async receive(ctx: IncomingMessageContext, hostAnchor?: string): Promise<boolean | undefined> {
    const { message, sender, chatId, messageId } = ctx;
    const { app, chat, users } = this.endpoint;
    const actor = sender?.sender_id?.open_id;
    if (ctx.larkAppId !== app || chatId !== chat || ctx.chatType !== 'group' || sender?.sender_type !== 'user'
      || !actor || !users.includes(actor) || !canTalk(app, chat, actor) || !messageId
      || Number(message.create_time) < this.store.pair.since || !this.enabled()) return;
    const anchor = hostAnchor || message.root_id || message.parent_id || messageId;
    let consumed = false;
    const work = this.input.then(async () => {
      await verifyEndpoint(this.endpoint);
      const { parsed } = parseEventMessage(ctx.data);
      const content = await pairedUserContent(this.store.dir, app, message);
      const command = pairedCommand(content);
      if (this.side === 'peer' && !command && /^\s*(?:@\S+\s+)*\//u.test(parsed.content)) {
        await this.notice(messageId, '管理命令请在雪球原话题中使用。');
        return;
      }
      const key = this.store.enqueue({ kind: 'user', side: this.side, anchor, origin: messageId, sender: actor, content });
      if (this.side === 'host' && command && key) {
        const status = await switchByText(this.store, this.store.topic('host', anchor)!, command);
        if (status) {
          consumed = true;
          await this.switchReceipt(anchor, status);
        }
      }
    });
    this.input = work.catch(() => {});
    try { await work; } catch {
      logger.warn('[topic-pair] 入站消息未能同步，未在副端创建会话');
      await this.notice(messageId, '本条未同步，请核对群成员、消息类型或附件后重试。').catch(() => {});
    }
    return consumed;
  }

  answer(app: string, anchor: string, id: string, type: string, body: string) {
    if (this.side !== 'host' || this.endpoint.app !== app || !this.enabled()) return;
    try {
      if (type === 'recall') {
        if (this.store.topic('host', id)) this.store.enqueue({ side: 'host', anchor: id, origin: id, kind: 'answer',
          content: { type: 'interactive', surface: 'recall', body: '' } });
        return;
      }
      const frame = instantSummary(body);
      if (type === 'patch' && !frame && !this.store.topic('host', id)) return;
      const root = frame?.root ?? anchor;
      const topic = this.store.topic('host', root);
      if (!topic || (frame && sessionFor(this.store, topic)?.sessionId !== frame.session)) return;
      const content = frame?.content ?? answerContent(type === 'patch' ? 'interactive' : type, body, this.endpoint.owner);
      if (!content) return;
      if (content.surface !== 'progress') content.efforts = pairedEfforts(app, this.store);
      this.store.enqueue({ side: 'host', anchor: root, origin: id, kind: 'answer', content });
    } catch { logger.warn('[topic-pair] 回复同步入队失败，保留原群投递结果'); }
  }

  private async notice(anchor: string, text: string) {
    return getBotClient(this.endpoint.app).im.v1.message.reply({ path: { message_id: anchor },
      data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: true } });
  }

  /** 两个聊天入口都可查到选模结果，确认文本不会再次触发模型。 */
  private async switchReceipt(root: string, status: string) {
    const res = await this.notice(root, status);
    const id = res.data?.message_id;
    if (!id || res.code !== 0) throw new Error('pair_switch_receipt');
    this.store.enqueue({ kind: 'answer', side: 'host', origin: id, anchor: root,
      content: { type: 'interactive', surface: 'progress', body: JSON.stringify([status]) } });
  }

  /** 同一传输的重试使用相同 UUID。禁止将已撤回话题的跟帖降级为群顶层消息。 */
  private async deliver(job: Pending, type: string, body: string) {
    const { app, chat } = this.endpoint;
    const root = this.store.root(job.topic, this.side);
    const api = getBotClient(app).im.v1.message;
    const data = { msg_type: type, content: body, uuid: job.key.slice(0, 32) };
    const result = root ? await api.reply({ path: { message_id: root }, data: { ...data, reply_in_thread: true } })
      : await api.create({ params: { receive_id_type: 'chat_id' }, data: { ...data, receive_id: chat } });
    const message = result.data?.message_id;
    if (result.code !== 0 || !message || (result.data?.chat_id && result.data.chat_id !== chat)) throw new Error('pair_delivery_failed');
    this.store.sent(job, message);
    return message;
  }

  private async process(job: Pending) {
    await verifyEndpoint(this.endpoint);
    if (!this.enabled()) throw new Error('pair_disabled');
    if (job.kind !== 'answer' && (!job.sender || !this.store.pair[job.side].users.includes(job.sender))) throw new Error('pair_sender');
    const { app, chat, owner } = this.endpoint;
    const { kind, content } = job;
    if (content.surface === 'recall') {
      if (kind === 'answer' && this.side === 'peer' && job.sent && this.store.topic('peer', job.sent) === job.topic
          && job.sent !== this.store.root(job.topic, 'peer')) await deleteMessage(app, job.sent);
      return;
    }
    if (kind === 'select') {
      if (!this.store.dispatch(job)) return;
      const status = await applyPairedChoice(this.store, job).catch(error => {
        const code = error instanceof Error && /^(pair_|unsupported_)[a-z_]+$/.test(error.message) ? error.message : 'unavailable';
        logger.warn(`[topic-pair] 模型切换未生效 seq=${job.seq} reason=${code}`);
        return '设置未生效，请在最新回复上重新选择，或发送「切换到 Kimi Max」等明确指令。';
      });
      if (!status) return;
      const body = JSON.stringify({ text: status });
      const id = await this.deliver(job, 'text', body);
      this.store.enqueue({ kind: 'answer', side: 'host', origin: id, anchor: id,
        content: { type: 'interactive', body: JSON.stringify([status]), efforts: pairedEfforts(app, this.store) } });
      return;
    }
    const body = content.type === 'interactive' ? peerReplyCard(this.store, job)
      : await uploadPairContent(this.store.dir, app, job.origin, content);
    if (job.sent && (content.surface === 'instant' || content.surface === 'setup')) {
      if (this.store.topic(this.side, job.sent) !== job.topic) throw new Error('pair_stale_card');
      const selection = activePairSelection(this.store, job.topic);
      const expanded = selection && expandedCard(job.sent, selection, body);
      await updateMessage(app, job.sent, expanded ?? body);
    }
    const messageId = job.sent ?? await this.deliver(job, content.type, body);
    if (content.type === 'interactive') savePairedCard(messageId, body, content.efforts);
    if (this.side !== 'host' || kind !== 'user') return;
    const anchor = this.store.root(job.topic, 'host')!;
    const command = pairedCommand(content);
    if (command && sessionFor(this.store, job.topic)) {
      if (!this.store.dispatch(job)) return;
      const status = await switchByText(this.store, job.topic, command);
      await this.switchReceipt(anchor, status ?? '会话尚未就绪，请使用启动卡选择模型。');
      return;
    }
    const data = {
      sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { chat_id: chat, chat_type: 'group', message_id: messageId, root_id: anchor === messageId ? undefined : anchor,
        message_type: content.type, content: body, create_time: String(Date.now()), mentions: [] },
    };
    const { parsed } = parseEventMessage(data);
    if (/^\s*\//.test(parsed.content) || !this.store.dispatch(job)) return;
    // 仅将已授权的对话输入映射到本人主端话题。副端不会创建本地模型进程。
    await dispatchSessionMessage(this.handlers, data, { chatId: chat, messageId, chatType: 'group', larkAppId: app,
      scope: 'thread', anchor }, !!this.handlers.isSessionOwner?.(anchor, app));
  }

  async drain() {
    if (this.draining || !this.enabled()) return;
    this.draining = true;
    try {
      for (let i = 0; i < 12; i++) {
        const job = this.store.claim(this.side);
        if (!job) break;
        try {
          await this.process(job);
          this.store.finish(job);
          if (job.content.files?.length) rmSync(join(this.store.dir, digest(job.origin)), { recursive: true, force: true });
        } catch (error) {
          const code = error instanceof Error && /^pair_\w+$/.test(error.message) ? error.message : 'transport';
          const unknown = this.store.db.prepare('SELECT state FROM jobs WHERE seq=?').get(job.seq)?.state === 'dispatching';
          if (unknown) this.store.finish(job, false);
          else this.store.retry(job);
          logger.warn(`[topic-pair] ${job.seq} ${code} attempt=${job.attempts} dispatched=${unknown}`);
        }
      }
    } finally { this.draining = false; }
  }
}

/** 每个机器人只持有本应用客户端。未绑定的机器人和群不创建队列，也不参与转发。 */
export function startTopicPair(app: string, handlers: EventHandlers) {
  const dir = config.session.dataDir, pair = readTopicPair(dir);
  if (!pair || runtime) return;
  const side = app === pair.host.app ? 'host' : app === pair.peer.app ? 'peer' : undefined;
  if (!side) return;
  const current = runtime = new PairRuntime(new TopicPairStore(dir, pair), side, handlers);
  if (side === 'host') {
    observeTopicReplies((...args) => current.answer(...args),
      (app, chat, root) => current.enabled() ? current.store.peerSource(app, chat, root) : undefined);
    try {
      const menu = pairedEfforts(app, current.store);
      if (menu) current.store.saveMenu(menu);
    } catch { logger.warn('[topic-pair] 首次目录同步未完成，下次回复重试'); }
  }
  setInterval(() => { void current.drain().catch(() => logger.warn('[topic-pair] 本轮队列不可用')); }, 900).unref();
}

export async function peerInput(ctx: IncomingMessageContext): Promise<boolean> {
  if (!runtime || runtime.side !== 'peer' || ctx.larkAppId !== runtime.endpoint.app || ctx.chatId !== runtime.endpoint.chat) return false;
  if (!runtime.enabled()) return false;
  await runtime.receive(ctx);
  return true;
}
export async function hostInput(ctx: IncomingMessageContext, anchor: string) {
  if (runtime?.side === 'host' && runtime.endpoint.chat === ctx.chatId) return runtime.receive(ctx, anchor);
}
export function peerChoice(app: string, data: any) {
  if (data?.action?.value?.action !== 'paired_model') return;
  if (runtime?.side !== 'peer' || runtime.endpoint.app !== app || !runtime.enabled()) {
    return { toast: { type: 'error', content: '配对已失效' } };
  }
  return handlePeerSelection(runtime.store, data);
}

/** 快照恢复只在原回调通过身份、话题与卡片校验后执行。诊断不记录消息正文、用户 ID 或回调凭据。 */
export async function handlePeerSelection(store: TopicPairStore, data: any) {
  const result = pairCardAction(store, data);
  const { field } = data.action.value;
  if (field === 'menu' && result.toast.content.startsWith('此菜单已失效')) {
    const id = data.context?.open_message_id ?? data.open_message_id;
    const selection = activePairSelection(store, store.topic('peer', id)!);
    if (selection && store.db.prepare("SELECT 1 FROM jobs WHERE dest='peer' AND sent=?").get(id)) {
      const card = await recoverPairedMenu(store.pair.peer.app, store.pair.peer.chat, id, selection, data.action.option, store.menu())
        .catch(() => undefined);
      if (card) return { card };
    }
  }
  const kind = ['menu', 'model', 'effort', 'serviceTier', 'start', 'refresh'].includes(field) ? field : 'unknown';
  logger.info(`[topic-pair] 选模回调 field=${kind} result=${result.toast.type}`);
  return result;
}
