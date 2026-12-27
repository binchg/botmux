/** 仅在内存保留近期已送达的脱敏回复。下拉回调只能换掉同一张卡末尾的菜单。 */
import type { Session } from '../../types.js';
import type { Locale } from '../../i18n/index.js';
import type { AvailableSessionModel } from '../../services/session-model-selection.js';
import { codexMoreMenu } from './codex-more-menu.js';

const recent = new Map<string, string>();

/** 飞书消息回读会丢失交互参数，按机器人和真实消息 ID 记录原卡，不持久化回复内容。 */
export function rememberCodexReply(appId: string, messageId: string, content: string): void {
  if (!content.includes('"codex_final"') || content.length > 32_000) return;
  if (recent.size >= 256) recent.delete(recent.keys().next().value!);
  recent.set(JSON.stringify([appId, messageId]), content);
}

/** 只接受本会话已发送的回复；重启或缓存淘汰后仅提示保存结果，避免覆盖正文。 */
export function refreshedCodexReply(session: Session, messageId: string | undefined,
  models: AvailableSessionModel[], locale: Locale) {
  const content = messageId && recent.get(JSON.stringify([session.larkAppId, messageId]));
  if (!content) return;
  try {
    const data = JSON.parse(content);
    const elements = data.body?.elements;
    const original = elements?.at(-1);
    const binding = original?.elements?.[0]?.columns?.[0]?.elements?.[0]?.behaviors?.[0]?.value;
    if (data.schema !== '2.0' || original?.tag !== 'collapsible_panel'
        || binding?.surface !== 'codex_final' || binding.session_id !== session.sessionId) return;
    const [menu] = codexMoreMenu(session, true, locale, models);
    if (!menu) return;
    elements[elements.length - 1] = menu;
    return { type: 'raw', data };
  } catch { return; }
}
