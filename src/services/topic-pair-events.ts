/** 只接收已发送成功的消息回执。CLI 和守护进程共享出口，接收方按飞书消息 ID 幂等。 */
type Receipt = (app: string, anchor: string, id: string, type: string, content: string) => void;
let observer: Receipt | undefined;
export function observeTopicReplies(callback: Receipt) { observer = callback; }
export function recordTopicReply(app: unknown, anchor: unknown, id: unknown, type: unknown, content: unknown) {
  if (observer && typeof app === 'string' && typeof anchor === 'string' && typeof id === 'string'
    && typeof type === 'string' && typeof content === 'string') observer(app, anchor, id, type, content);
}
