/** 即时卡使用飞书 1.0 回调，最终回复使用 2.0。两者共享同一会话的下轮选项。 */
import type { Locale } from '../../i18n/index.js';
import type { Session } from '../../types.js';
import { config } from '../../config.js';
import { cardModelCatalog, codexMenuSession } from '../../services/codex-card-models.js';
import { accountOption, nativeModelName, optionKey } from '../../services/company-traex.js';
import type { AvailableSessionModel } from '../../services/session-model-selection.js';
import { sessionModelStatus } from '../../services/session-model-store.js';

const plain = (content: string) => ({ tag: 'plain_text', content });

/** 保持主副端菜单、字段顺序和 Fast 的可见条件一致。 */
export function codexMenuOptions(en: boolean, fast: boolean, fixed = false) {
  return [
    { text: plain(en ? 'Switch model' : '切换模型'), value: 'model' },
    ...(fixed ? [] : [{ text: plain(en ? 'Reasoning effort' : '推理强度'), value: 'effort' }]),
    ...(fast ? [{ text: plain('Fast'), value: 'serviceTier' }] : []),
  ];
}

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
    const mixed = catalog.mode === 'mixed';
    const { desired, runtime } = sessionModelStatus(config.session.dataDir, session.sessionId);
    const selection = desired ?? runtime?.selection ?? catalog.defaults;
    if (mixed) {
      const executors = new Set(catalog.models.map(m => m.executor ?? 'codex-app'));
      if (selection?.executor && !executors.has(selection.executor)) return;
    } else if (runtime?.mixed || selection?.executor && selection.executor !== 'codex-app'
      && !(catalog.dual && (selection.executor === 'traex' || selection.executor === 'agent-plan-codex'))) return;
    const models = refreshed ?? catalog.models;
    const dual = catalog.dual;
    const key = (m: AvailableSessionModel) => mixed ? m.id ?? m.configName ?? m.model : optionKey(m);
    const current = models.find(m => mixed || dual
      ? !!m.planExec === !!selection?.planExec && m.model === selection?.model && (!m.executor || m.executor === (selection?.executor ?? 'codex-app'))
      : key(m) === selection?.model);
    const en = locale === 'en';
    const base = { root_id: session.scope === 'chat' ? session.chatId : session.rootMessageId,
      session_id: session.sessionId, cli_id: 'codex-app', surface: final ? 'codex_final' : 'codex_instant' };
    const callback = (value: object) => final ? { behaviors: [{ type: 'callback', value }] } : { value };
    const modelLabel = (value: string) => {
      if (!mixed) return dual ? accountOption(models, value) : nativeModelName(value);
      const found = models.find(m => key(m) === value);
      return found?.displayName ?? found?.model ?? value;
    };
    const select = (field: string, placeholder: string, choices: string[], initial?: string) => ({
      tag: 'select_static', placeholder: plain(placeholder), ...(final ? { width: 'fill' } : {}),
      ...(initial && choices.includes(initial) ? { initial_option: initial } : {}),
      options: choices.map(value => ({ value, text: plain(field === 'model' ? modelLabel(value)
        : field === 'serviceTier' ? (value === 'priority' ? 'Fast ON' : 'Fast OFF')
          : (en ? 'Effort ' : '推理 ') + value) })),
      ...callback({ ...base, action: 'session_model_set', field }),
    });
    const menu = { tag: 'overflow', options: codexMenuOptions(en, !(dual && (selection?.executor === 'traex' || selection?.executor === 'agent-plan-codex')), selection?.planExec),
      ...callback({ ...base, action: 'session_model_open' }) };
    function control(field: string) {
      if (field === 'model' && models.length) return select(field,
        mixed ? (en ? 'Plan model' : '套餐模型') : dual ? (en ? 'Model' : '模型') : (en ? 'Codex model' : 'Codex 模型'),
        [...new Set(models.map(key))], current ? key(current) : selection?.model);
      if (!current || current.planExec) return;
      if (current.companyRoute && field === 'serviceTier') return;
      if (field === 'effort') return select(field, en ? 'Reasoning effort' : '推理强度',
        current.supportedReasoningEfforts.map(e => e.reasoningEffort), selection?.effort);
      if (field === 'serviceTier') return select(field, 'Fast',
        current.serviceTiers?.some(t => t.id === 'priority') ? ['default', 'priority'] : ['default'],
        selection?.serviceTier ?? 'default');
    }
    return { menu, control };
  } catch { return; }
}

/** 即时卡直接在末行统计右侧放菜单，窄屏也不另起收件人行。 */
export function instantCodexMenu(summary: any[], session?: Session, locale?: Locale): any[] {
  const parts = codexMenuParts(session, false, locale);
  if (!parts || !session || !summary.length) return summary;
  const rows = summary.slice(0, -1);
  const state = expanded.get(session.sessionId);
  const select = state && state.until > Date.now() && parts.control(state.field);
  if (select) rows.push({ tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [select] }] });
  rows.push({ tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small', columns: [
    { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [summary.at(-1)] },
    { tag: 'column', width: 'auto', vertical_align: 'center', elements: [parts.menu] },
  ] });
  return rows;
}
