/** 跨租户私聊由主人逐人审批。申请只在进程内短暂保留，不转发原消息，不自动重放。 */
import { randomUUID } from 'node:crypto';
import { getBot, getOwnerOpenId } from '../../bot-registry.js';
import { addChatGrant } from '../../services/grant-store.js';
import { replyMessage, sendUserMessage } from './client.js';
import type { CardActionContext } from './card-action-context.js';
import type { IncomingMessageContext } from './event-message-context.js';

interface Request {
  app: string;
  chat: string;
  sender: string;
  original: string;
  expires: number;
  card?: string;
  consumed?: boolean;
}
const requests = new Map<string, Request>();
const plain = (content: string) => ({ tag: 'plain_text', content });
const error = (content: string) => ({ toast: { type: 'error', content } });

/** 只在明确启用、限定命令且配置主人白名单的机器人上接收申请。 */
function approver(app: string): string | undefined {
  const cfg = getBot(app).config;
  if (cfg.env?.EXTERNAL_DM_REQUESTS === '1' && cfg.restrictGrantCommands && cfg.allowedUsers?.length) {
    return getOwnerOpenId(app);
  }
}

/** 租户和用户均取自飞书事件。缺失身份时维持原拒绝策略。 */
export async function requestExternalDm(ctx: IncomingMessageContext): Promise<void> {
  const { larkAppId: app, chatId: chat, sender, messageId: original, data } = ctx;
  const tenant = data?.tenant_key ?? data?.header?.tenant_key;
  const user = sender?.sender_id?.open_id;
  if (ctx.chatType !== 'p2p' || sender?.sender_type !== 'user' || !user || !chat || !original
      || !tenant || !sender.tenant_key || tenant === sender.tenant_key) return;
  const owner = approver(app);
  if (!owner || user === owner) return;
  const now = Date.now();
  let count = 0;
  for (const [key, req] of requests) {
    if (req.expires <= now) requests.delete(key);
    else if (req.app === app) {
      if (req.sender === user || ++count >= 20) return;
    }
  }
  const nonce = randomUUID();
  const code = nonce.slice(0, 8).toUpperCase();
  const req: Request = { app, chat, sender: user, original, expires: now + 600_000 };
  requests.set(nonce, req);
  const button = (decision: string, label: string) => ({ tag: 'button', text: plain(label),
    value: { action: 'external_dm_review', decision, nonce } });
  const card = { header: { template: 'orange', title: plain('外部私聊申请 · ' + code) }, elements: [
    { tag: 'div', text: plain('请通过可信渠道核对申请码。仅允许该用户在本私聊对话，不授予管理命令。Codex 可访问当前工作区和工具，请只同意可信用户。10 分钟内有效。') },
    { tag: 'action', actions: [button('allow', '同意此私聊'), button('deny', '拒绝')] },
  ] };
  try {
    req.card = await sendUserMessage(app, owner, JSON.stringify(card), 'interactive');
  } catch {
    requests.delete(nonce);
    await replyMessage(app, original, '未能提交私聊申请，请稍后重试。').catch(() => {});
    return;
  }
  await replyMessage(app, original, '已提交私聊申请，申请码 ' + code + '。请在 10 分钟内与主人核对，同意后重新发送消息。').catch(() => {});
}

/** 用回调操作者、原卡和一次性随机值共同校验。目标只取服务端记录。 */
export async function reviewExternalDm({ larkAppId: app, value, operatorOpenId, cardMessageId }: CardActionContext) {
  if (!app || !operatorOpenId || operatorOpenId !== approver(app)) return error('仅主人可审批');
  const req = value?.nonce && requests.get(value.nonce);
  if (!req || req.app !== app || !cardMessageId || req.card !== cardMessageId || req.consumed
      || req.expires <= Date.now() || !['allow', 'deny'].includes(value.decision)) return error('申请无效或已处理');
  req.consumed = true;
  const approved = value.decision === 'allow';
  if (approved) {
    const result = await addChatGrant(app, req.chat, req.sender, undefined, { hideSessionCard: true }).catch(() => undefined);
    if (!result?.ok) {
      req.consumed = false;
      return error('授权写入失败，请重试');
    }
    requests.delete(value.nonce);
  }
  const label = approved ? '已同意此私聊' : '已拒绝此私聊';
  void replyMessage(app, req.original, approved ? '私聊申请已通过，请重新发送消息。' : '私聊申请未通过。').catch(() => {});
  return { card: { type: 'raw', data: { elements: [{ tag: 'div', text: plain(label) }] } } };
}
