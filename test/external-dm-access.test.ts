/** 跨租户私聊申请不转发正文，审批绑定主人、卡片、机器人和原始私聊。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestExternalDm, reviewExternalDm } from '../src/im/lark/external-dm-access.js';
import { replyMessage, sendUserMessage } from '../src/im/lark/client.js';
import { addChatGrant } from '../src/services/grant-store.js';

vi.mock('../src/im/lark/client.js', () => ({ replyMessage: vi.fn(), sendUserMessage: vi.fn() }));
vi.mock('../src/services/grant-store.js', () => ({ addChatGrant: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: (app: string) => ({ config: { env: { EXTERNAL_DM_REQUESTS: app === 'off' ? '0' : '1' },
    restrictGrantCommands: app !== 'unrestricted', allowedUsers: ['ou_owner'] } }),
  getOwnerOpenId: () => 'ou_owner',
}));

const event = (extra = {}) => ({ larkAppId: 'snow', chatId: 'oc_dm', messageId: 'original', chatType: 'p2p',
  data: { tenant_key: 'home' }, message: { content: 'private text' },
  sender: { tenant_key: 'external', sender_type: 'user', sender_id: { open_id: 'ou_guest' } }, ...extra }) as any;
const click = (value: object, extra = {}) => reviewExternalDm({ larkAppId: 'snow', cardMessageId: 'review',
  operatorOpenId: 'ou_owner', value, ...extra } as any);
const button = (index = 0) => JSON.parse(vi.mocked(sendUserMessage).mock.calls[0][2]).elements[1].actions[index].value;

describe('外部私聊申请', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(replyMessage).mockResolvedValue('sent');
    vi.mocked(sendUserMessage).mockResolvedValue('review');
    vi.mocked(addChatGrant).mockResolvedValue({ ok: true, created: true });
  });
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
  it('不对同租户、身份缺失、群、应用、未启用或命令不受限的机器人开放', async () => {
    for (const extra of [{ data: { tenant_key: 'external' } }, { data: {} }, { chatType: 'group' },
      { sender: { ...event().sender, sender_type: 'app' } }, { larkAppId: 'off' }, { larkAppId: 'unrestricted' }]) {
      await requestExternalDm(event(extra));
    }
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
  });
  it('重复请求只通知一次，回调不能换人、换机器人、换卡或重放', async () => {
    await Promise.all([requestExternalDm(event()), requestExternalDm(event())]);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith('snow', 'ou_owner', expect.not.stringContaining('private text'), 'interactive');
    const value = { ...button(), chat_id: 'other', open_id: 'forged' };
    for (const extra of [{ operatorOpenId: 'other' }, { larkAppId: 'other' }, { cardMessageId: 'different' }]) {
      expect((await click(value, extra)).toast?.type).toBe('error');
    }
    expect(addChatGrant).not.toHaveBeenCalled();
    await Promise.all([click(value), click(value)]);
    expect(addChatGrant).toHaveBeenCalledExactlyOnceWith('snow', 'oc_dm', 'ou_guest', undefined, { hideSessionCard: true });
    expect((await click(value)).toast?.type).toBe('error');
  });
  it('拒绝或过期后不能授权，冷却结束可重新申请', async () => {
    await requestExternalDm(event());
    await click(button(1));
    await click(button());
    await requestExternalDm(event());
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_001);
    vi.mocked(sendUserMessage).mockClear();
    await requestExternalDm(event());
    vi.advanceTimersByTime(600_001);
    expect((await click(button())).toast?.type).toBe('error');
    expect(addChatGrant).not.toHaveBeenCalled();
  });
});
