/** 即时卡使用飞书 1.0 回调，最终回复使用 2.0。两者共享同一会话的下轮选项。 */
import type { Locale } from '../../i18n/index.js';
import type { Session } from '../../types.js';
import { config } from '../../config.js';
import { cardModelCatalog, codexMenuSession } from '../../services/codex-card-models.js';
import type { AvailableSessionModel } from '../../services/session-model-selection.js';
import { sessionModelStatus } from '../../services/session-model-store.js';

const plain = (content: string) => ({ tag: 'plain_text', content });
const key = (m: AvailableSessionModel) => m.configName ?? m.model;
const label = (id: string) => id.replace(/^gpt-/, 'Codex ').replace(/-(astra|sol)$/, (_, variant: string) =>
  ' ' + variant[0].toUpperCase() + variant.slice(1));

// 即时卡由原有推送队列持续刷新，展开状态只作用于当前会话。
const expanded = new Map<string, { field: string; until: number }>();
export function showInstantField(id: string, field?: string): void {
  expanded.delete(id);
  if (!field) return;
  if (expanded.size >= 256) expanded.delete(expanded.keys().next().value!);
  expanded.set(id, { field, until: Date.now() + 60_000 });
}

/** 两版卡共用原生省略号和按模型能力生成的选择器。 */
export function codexMenuParts(session: Session | undefined, final: boolean, locale?: Locale,
  refreshed?: AvailableSessionModel[]) {
  if (!codexMenuSession(session)) return;
  try {
    const catalog = cardModelCatalog(session.larkAppId);
    if (!catalog) return;
    const { desired, runtime } = sessionModelStatus(config.session.dataDir, session.sessionId);
    const selection = desired ?? runtime?.selection ?? catalog.defaults;
    if (runtime?.mixed || selection?.executor && selection.executor !== 'codex-app') return;
    const models = refreshed ?? catalog.models;
    const current = models.find(m => key(m) === selection?.model);
    const en = locale === 'en';
    const base = { root_id: session.scope === 'chat' ? session.chatId : session.rootMessageId,
      session_id: session.sessionId, cli_id: 'codex-app', surface: final ? 'codex_final' : 'codex_instant' };
    const callback = (value: object) => final ? { behaviors: [{ type: 'callback', value }] } : { value };
    const select = (field: string, placeholder: string, choices: string[], initial?: string) => ({
      tag: 'select_static', placeholder: plain(placeholder), ...(final ? { width: 'fill' } : {}),
      ...(initial && choices.includes(initial) ? { initial_option: initial } : {}),
      options: choices.map(value => ({ value, text: plain(field === 'model' ? label(value)
        : field === 'serviceTier' ? (value === 'priority' ? 'Fast ON' : 'Fast OFF')
          : (en ? 'Effort ' : '推理 ') + value) })),
      ...callback({ ...base, action: 'session_model_set', field }),
    });
    const menu = { tag: 'overflow', options: [
      { text: plain(en ? 'Switch model' : '切换模型'), value: 'model' },
      { text: plain(en ? 'Reasoning effort' : '推理强度'), value: 'effort' },
      { text: plain('Fast'), value: 'serviceTier' },
    ], ...callback({ ...base, action: 'session_model_open' }) };
    function control(field: string) {
      if (field === 'model' && models.length) return select(field, en ? 'Codex model' : 'Codex 模型',
        [...new Set(models.map(key))], selection?.model);
      if (!current) return;
      if (field === 'effort') return select(field, en ? 'Reasoning effort' : '推理强度',
        current.supportedReasoningEfforts.map(e => e.reasoningEffort), selection?.effort);
      if (field === 'serviceTier') return select(field, 'Fast',
        current.serviceTiers?.some(t => t.id === 'priority') ? ['default', 'priority'] : ['default'],
        selection?.serviceTier ?? 'default');
    }
    return { menu, control };
  } catch { return; }
}

/** 即时卡用内容模块的右侧插槽，保持发送对象与菜单同行。 */
export function instantCodexMenu(session?: Session, locale?: Locale): any[] {
  const parts = codexMenuParts(session, false, locale);
  if (!parts || !session) return [];
  const sender = session.lastCallerOpenId ?? session.ownerOpenId;
  const en = locale === 'en';
  const content = sender && /^ou_[a-zA-Z0-9_]+$/.test(sender)
    ? (en ? 'Sent to ' : '发送给：') + '<at id=' + sender + '></at>'
    : en ? 'This session · Next turn' : '仅本会话 · 下一轮生效';
  const row = { tag: 'div', text: { tag: 'lark_md', content: "<font color='grey'>" + content + '</font>' }, extra: parts.menu };
  const state = expanded.get(session.sessionId);
  const select = state && state.until > Date.now() && parts.control(state.field);
  if (!select) return [row];
  return [{ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [select] }] }, row];
}
