/** 副端只缓存已经脱敏并投递成功的卡片。模型选择在当前卡片展开，回调只使用副端消息 ID。 */
import type { ModelSelection } from '../../services/session-model-store.js';
import { arkName, arkKey } from '../../services/ark-codex-menu.js';
import { planExecKey } from '../../services/plan-exec-mode.js';
import { shortModelName } from '../../services/company-traex.js';
import { codexMenuOptions } from './codex-more-menu.js';
import { codexFooterRow } from './codex-reply-menu.js';

const text = (content: string) => ({ tag: 'plain_text', content });
const sol = 'gpt-6.2-sol';
const names = ['gpt-6.3-astra', sol, 'deepseek-v4.1-flash-1214', 'traex:' + sol, 'kimi-k3.1-pro-ap', 'glm-5.4-ap'];
const hasFast = (s: ModelSelection) => s.executor !== 'traex' && s.executor !== 'agent-plan-codex';
export const selectedKey = (s: ModelSelection) => s.planExec ? planExecKey : s.executor === 'agent-plan-codex' ? arkKey(s.model)
  : s.executor === 'traex' && s.model === sol ? 'traex:' + sol : s.model;
type Efforts = Record<string, string[]>;
type Snapshot = { base: string; efforts?: Efforts; field?: string; until?: number };
const cards = new Map<string, Snapshot>();

/** 飞书单选可能由旧版或表单回调包裹。只规范化选项，绝不从控件中提取操作者或聊天身份。 */
export function normalizeCardSelection(data: any) {
  const action = data?.action;
  if (!action) return data;
  let value = action.value;
  if (typeof value === 'string' && value.length < 4096) {
    try { value = JSON.parse(value); } catch { return data; }
  }
  if (!['paired_model', 'session_model_open', 'session_model_set', 'new_session_model_set'].includes(value?.action)) return data;
  const raw = action.option ?? (Array.isArray(action.options) && action.options.length === 1 ? action.options[0] : undefined);
  const option = typeof raw?.value === 'string' ? raw.value : raw;
  return { ...data, action: { ...action, value, option } };
}

function picker(s: ModelSelection, field: string, efforts?: Efforts, pending?: string) {
  const current = selectedKey(s);
  const model = field === 'model', fast = field === 'serviceTier';
  if (fast && !hasFast(s)) return;
  const levels = efforts?.[current] ?? (s.executor === 'traex' ? (s.model === sol ? ['xhigh', 'max'] : ['max']) : [s.effort]);
  const keys = Object.keys(efforts ?? {}).filter(key => key === planExecKey || names.includes(key) || key.startsWith('ark:') && arkName(key));
  // 旧卡可能只携带当前型号的档位，必须保留原有六个入口。新版 Ark 卡使用主端完整顺序。
  const items = model ? (keys.some(key => key.startsWith('ark:')) ? keys : names) : fast ? ['default', 'priority'] : levels;
  const initial = model ? current : fast ? s.serviceTier ?? 'default' : s.effort;
  return { tag: 'select_static', placeholder: text(model ? '模型' : fast ? 'Fast' : '推理强度'), width: 'fill',
    ...(items.includes(initial) ? { initial_option: initial } : {}),
    options: items.map(value => ({ value, text: text(model ? shortModelName(value)
      : fast ? value === 'priority' ? 'Fast ON' : 'Fast OFF' : '推理 ' + value) })),
    behaviors: [{ type: 'callback', value: { action: 'paired_model', field, current, pending } }] };
}

/** 首卡直接显示选项。每个下拉框独占一行，避免手机端型号和档位同时被截断。 */
export function pairedControls(s: ModelSelection, pending?: string, efforts?: Efforts) {
  const elements = [picker(s, 'model', efforts, pending)];
  if (!s.planExec && (s.executor !== 'traex' || s.model === sol)) elements.push(picker(s, 'effort', efforts, pending));
  if (hasFast(s)) elements.push(picker(s, 'serviceTier', efforts, pending));
  return { tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements }] };
}

export function pairedFooter(s: ModelSelection, label: string) {
  const menu = { tag: 'overflow', options: codexMenuOptions(false, hasFast(s), s.planExec),
    behaviors: [{ type: 'callback', value: { action: 'paired_model', field: 'menu', current: selectedKey(s) } }] };
  return codexFooterRow({ tag: 'markdown', text_size: 'notation_small_v2', content: "<font color='grey'>" + label + '</font>' }, menu);
}

export function savePairedCard(id: string, base: string, efforts?: Efforts) {
  if (!base.includes('"field":"menu"') || base.length > 40_000) return;
  if (cards.size >= 256 && !cards.has(id)) cards.delete(cards.keys().next().value!);
  const old = cards.get(id);
  cards.set(id, { base, efforts, field: old?.field, until: old?.until });
}

/** 保留当前手动展开项至多一分钟，防止模型统计刷新打断正在操作的下拉框。 */
export function expandedCard(id: string, s: ModelSelection, base?: string) {
  const cached = cards.get(id);
  if (!cached || !cached.field || Date.now() >= (cached.until ?? 0)) return base;
  const select = picker(s, cached.field, cached.efforts);
  if (!select) return base;
  const card = JSON.parse(base ?? cached.base);
  card.body.elements.splice(-1, 0, select);
  return JSON.stringify(card);
}

export function togglePairedMenu(id: string, s: ModelSelection, field?: string, latest?: Efforts) {
  const cached = cards.get(id);
  if (!cached || (field && (!['model', 'serviceTier', 'effort'].includes(field)
    || (field === 'serviceTier' && !hasFast(s))))) return;
  // 旧回复也使用主端最近一次同步的目录，避免恢复后一直停留在故障时的六项快照。
  if (latest) cached.efforts = latest;
  cached.field = field;
  cached.until = Date.now() + 60_000;
  return { type: 'raw', data: JSON.parse(expandedCard(id, s) ?? cached.base) };
}

/** 进程升级后从本机器人已送达的消息恢复菜单；只还原可见正文，不使用飞书回读中的旧回调。 */
export async function recoverPairedMenu(app: string, chat: string, id: string, selection: ModelSelection, field: string, efforts?: Efforts) {
  if (cards.has(id)) return;
  const { getMessageDetail } = await import('./client.js');
  const result = await getMessageDetail(app, id);
  const message = result?.items?.find((m: any) => m.message_id === id && m.chat_id === chat && m.msg_type === 'interactive');
  if (!message) return;
  const card = JSON.parse(message.body.content), elements = card.body?.elements;
  if (card.schema !== '2.0' || !Array.isArray(elements) || elements.at(-1)?.tag !== 'column_set') return;
  const label = elements.at(-1).columns?.[0]?.elements?.[0]?.content;
  if (typeof label !== 'string') return;
  const rows = elements.slice(0, -1).filter(row => row.tag === 'hr' || row.tag === 'markdown');
  rows.push(pairedFooter(selection, label.replace(/<\/?font[^>]*>/gi, '')));
  const header = card.header?.title?.content;
  const base = JSON.stringify({ schema: '2.0', config: { update_multi: true }, body: { elements: rows },
    ...(header ? { header: { title: text(header), template: card.header.template } } : {}) });
  if (!cards.has(id)) savePairedCard(id, base, efforts);
  return togglePairedMenu(id, selection, field);
}
