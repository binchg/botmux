/** 仅在内存保留近期已送达的脱敏回复。下拉回调只能换掉同一张卡末尾的菜单。 */
import type { Session } from '../../types.js';
import type { Locale } from '../../i18n/index.js';
import type { AvailableSessionModel } from '../../services/session-model-selection.js';
import { codexMenuParts } from './codex-more-menu.js';

const recent = new Map<string, string>();

/** 直接使用飞书原生「…」，左侧页脚可自然换行，右侧菜单固定在同一行末尾。 */
export function withCodexFooter(elements: any[], session: Session | undefined, locale?: Locale): void {
  const parts = codexMenuParts(session, true, locale);
  if (!parts) return;
  const { menu } = parts;
  const last = elements.at(-1);
  const footer = last?.tag === 'markdown' && last.text_size === 'notation_small_v2' && elements.at(-2)?.tag === 'hr'
    ? elements.pop() : { tag: 'markdown', text_size: 'notation_small_v2', content: 'Codex' };
  elements.push(codexFooterRow(footer, menu));
}

/** 两个飞书入口共用页脚排版。各自的菜单由本应用生成，回调参数不跨群。 */
export function codexFooterRow(footer: object, menu: object) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small', columns: [
    { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [footer] },
    { tag: 'column', width: 'auto', vertical_align: 'center', elements: [menu] },
  ] };
}

/** 飞书消息回读会丢失交互参数，按机器人和真实消息 ID 记录原卡，不持久化回复内容。 */
export function rememberCodexReply(appId: string, messageId: string, content: string): void {
  if (!content.includes('"codex_final"') || content.length > 32_000) return;
  if (recent.size >= 256) recent.delete(recent.keys().next().value!);
  recent.set(JSON.stringify([appId, messageId]), content);
}

/** 打开时只插入所选字段，保存后返回原始页脚。快照缺失则交给独立配置卡。 */
export function refreshedCodexReply(session: Session, messageId: string | undefined,
  models: AvailableSessionModel[], locale: Locale, field?: string) {
  const content = messageId && recent.get(JSON.stringify([session.larkAppId, messageId]));
  if (!content) return;
  try {
    const data = JSON.parse(content);
    const elements = data.body?.elements;
    const original = elements?.at(-1);
    const binding = original?.columns?.[1]?.elements?.[0]?.behaviors?.[0]?.value;
    if (data.schema !== '2.0' || original?.tag !== 'column_set'
        || binding?.surface !== 'codex_final' || binding.session_id !== session.sessionId) return;
    if (field) {
      const control = codexMenuParts(session, true, locale, models)?.control(field);
      if (!control) return;
      elements.splice(elements.length - 1, 0, control);
    }
    return { type: 'raw', data };
  } catch { return; }
}
