/** 只接收已发送成功的消息回执。CLI 和守护进程共享出口，接收方按飞书消息 ID 幂等。 */
type Receipt = (app: string, anchor: string, id: string, type: string, content: string) => void;
let observer: Receipt | undefined;
type TopicSource = (app: string, chat: string, root: string) => string | undefined;
let source: TopicSource | undefined;
export function observeTopicReplies(callback: Receipt, origin?: TopicSource) {
  observer = callback;
  source = origin;
}
/** 只查询本机已绑定的话题来源，不信任飞书消息体传入的执行器或套餐。 */
export function peerTopicSource(app: string, chat: string, root: string) {
  return source?.(app, chat, root);
}
export function recordTopicReply(app: unknown, anchor: unknown, id: unknown, type: unknown, content: unknown) {
  if (observer && typeof app === 'string' && typeof anchor === 'string' && typeof id === 'string'
    && typeof type === 'string' && typeof content === 'string') observer(app, anchor, id, type, content);
}
