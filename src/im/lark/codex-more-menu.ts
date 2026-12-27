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

/** 默认折叠。只有会话可操作且执行器匹配时才构造菜单，目录加载失败不影响原消息。 */
export function codexMoreMenu(session: Session | undefined, final: boolean, locale?: Locale,
  refreshed?: AvailableSessionModel[]): any[] {
  if (!codexMenuSession(session)) return [];
  try {
    const catalog = cardModelCatalog(session.larkAppId);
    if (!catalog) return [];
    const { desired, runtime } = sessionModelStatus(config.session.dataDir, session.sessionId);
    const selection = desired ?? runtime?.selection ?? catalog.defaults;
    if (runtime?.mixed || selection?.executor && selection.executor !== 'codex-app') return [];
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
    const row = (...controls: object[]) => ({ tag: 'column_set', columns: controls.map(control =>
      ({ tag: 'column', width: 'weighted', weight: 1, elements: [control] })) });
    const elements: object[] = [];
    if (models.length) {
      elements.push(row(select('model', en ? 'Codex model' : 'Codex 模型', [...new Set(models.map(key))], selection?.model)));
      if (current) {
        const efforts = current.supportedReasoningEfforts.map(e => e.reasoningEffort);
        const tiers = current.serviceTiers?.some(t => t.id === 'priority') ? ['default', 'priority'] : ['default'];
        elements.push(row(select('effort', en ? 'Reasoning effort' : '推理强度', efforts, selection?.effort),
          select('serviceTier', 'Fast', tiers, selection?.serviceTier ?? 'default')));
      }
    } else {
      // 冷启动不猜档位，仍可主动打开实时目录。
      elements.push(row({ tag: 'button', type: 'default', text: plain(en ? 'Codex · Effort · Fast' : 'Codex · 推理强度 · Fast'),
        ...callback({ ...base, action: 'session_model_open' }) }));
    }
    const hint = en ? 'This session only · Next turn' : '仅本会话 · 下一轮生效';
    elements.push(final ? { tag: 'markdown', content: hint, text_size: 'notation_small_v2' }
      : { tag: 'div', text: { ...plain(hint), text_size: 'notation' } });
    return [{ tag: 'collapsible_panel', expanded: !!refreshed,
      header: { title: { tag: 'markdown', content: en ? 'More' : '更多', text_align: 'right' },
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right', icon_expanded_angle: -180 },
      elements }];
  } catch { return []; }
}
