/** 副端只缓存已经脱敏并投递成功的卡片。模型选择在当前卡片展开，回调只使用副端消息 ID。 */
import type { ModelSelection } from '../../services/session-model-store.js';
import { shortModelName } from '../../services/company-traex.js';
import { codexMenuOptions } from './codex-more-menu.js';
import { codexFooterRow } from './codex-reply-menu.js';

const text = (content: string) => ({ tag: 'plain_text', content });
const sol = 'gpt-6.2-sol';
const names = ['gpt-6.3-astra', sol, 'deepseek-v4.1-flash-1214', 'traex:' + sol, 'kimi-k3.1-pro-ap', 'glm-5.4-ap'];
export const selectedKey = (s: ModelSelection) => s.executor === 'traex' && s.model === sol ? 'traex:' + sol : s.model;
type Efforts = Record<string, string[]>;
type Snapshot = { base: string; efforts?: Efforts; field?: string; until?: number };
const cards = new Map<string, Snapshot>();

function picker(s: ModelSelection, field: string, efforts?: Efforts, pending?: string) {
  const current = selectedKey(s);
  const model = field === 'model', fast = field === 'serviceTier';
  if (fast && s.executor === 'traex') return;
  const levels = efforts?.[current] ?? (s.executor === 'traex' ? (s.model === sol ? ['xhigh', 'max'] : ['max']) : [s.effort]);
  const items = model ? names : fast ? ['default', 'priority'] : levels;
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
  if (s.executor !== 'traex' || s.model === sol) elements.push(picker(s, 'effort', efforts, pending));
  if (s.executor !== 'traex') elements.push(picker(s, 'serviceTier', efforts, pending));
  return { tag: 'column_set', columns: [{ tag: 'column', width: 'weighted', weight: 1, elements }] };
}

export function pairedFooter(s: ModelSelection, label: string) {
  const menu = { tag: 'overflow', options: codexMenuOptions(false, s.executor !== 'traex'),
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

export function togglePairedMenu(id: string, s: ModelSelection, field?: string) {
  const cached = cards.get(id);
  if (!cached || (field && (!['model', 'serviceTier', 'effort'].includes(field)
    || (field === 'serviceTier' && s.executor === 'traex')))) return;
  cached.field = field;
  cached.until = Date.now() + 60_000;
  return { type: 'raw', data: JSON.parse(expandedCard(id, s) ?? cached.base) };
}
