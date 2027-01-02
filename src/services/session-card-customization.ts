/** 按机器人保存会话卡定制；仅影响展示，不修改权限、模型路由或消息正文来源。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locale } from '../i18n/index.js';
import { sessionCardTaskTag } from './session-card-task-context.js';
import type { AgentPlanSettings } from './agent-plan-billing.js';

/** 机器人级卡片展示偏好；额度开启后会出现在该机器人符合条件的即时卡中。 */
export interface SessionCardCustomization {
  compactButtons?: boolean;
  collapseActions?: boolean;
  modelInCard?: boolean;
  /** 仅对指定机器人的原生 Codex 会话开放卡内模型菜单。 */
  codexModelMenu?: boolean;
  /** 新会话先展示模型选择，超时沿用上次可用配置。 */
  codexTopicWait?: boolean;
  taskContext?: boolean;
  /** 仅显式启用的机器人显示 Agent Plan，月费不默认当作可消费额度。 */
  agentPlan?: AgentPlanSettings;
  codexQuota?: boolean;
  /** Display the shared bot quota on every compatible session card. */
  codexQuotaAllSessions?: boolean;
  /** Exact session ID to owner OpenID grants for the quota row only. */
  codexQuotaSessionOwners?: Record<string, string>;
}

/** 未配置、损坏或未命中的机器人沿用原布局。 */
export function readSessionCardCustomization(dir: string, appId?: string): SessionCardCustomization {
  if (!appId) return {};
  try { return JSON.parse(readFileSync(join(dir, 'session-card-customization.json'), 'utf8')).bots?.[appId] ?? {}; }
  catch { return {}; }
}

/** 出站时统一定制会话卡与旧卡的补发，先精简按钮，再折叠保留的操作。 */
export function customizeSessionCard(content: string, prefs: SessionCardCustomization, dataDir?: string, locale?: Locale): string {
  if (!prefs.compactButtons && !prefs.collapseActions && !prefs.modelInCard && !prefs.taskContext) return content;
  let card: any;
  try { card = JSON.parse(content); } catch { return content; }
  const modelHeader = /^> \*\*(?:模型：)?(?:TraeX|Tx(?: Ark)?) · [^\n]+\*\*(?:\n\n|$)/u;
  if (prefs.modelInCard) {
    const clean = (value: any): void => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string' && ['content', 'text'].includes(key)) value[key] = child.replace(modelHeader, '');
        else if (child && typeof child === 'object') clean(child);
      }
    };
    clean(card);
  }
  // 只处理含 Web 终端入口的会话卡，保留提问、审批和模型选择面板。
  const elements = card.elements;
  // 统计尚未送达时，目录行本身也可能与省略号同列布局。
  const footer = prefs.codexModelMenu && Array.isArray(elements) && elements.find((row: any) =>
    row.columns?.[1]?.elements?.[0]?.value?.surface === 'codex_instant');
  const menu = footer?.columns?.[1]?.elements?.[0];
  const sessionCard = Array.isArray(elements)
    && (menu?.tag === 'overflow' || elements.some((row: any) => row.text?.content?.startsWith('📁 ')))
    && elements.some((row: any) => row.tag === 'action'
      && row.actions?.some((action: any) => action.tag === 'button' && action.multi_url));
  if (prefs.taskContext && sessionCard && dataDir && card.header?.title) {
    // 原卡优先使用准确回调身份；重试已精简卡时只能回查终端链接中的会话身份。
    const actions = elements.flatMap((row: any) => row.tag === 'action' ? row.actions ?? [] : []);
    const callbackId = actions.find((action: any) => action.value?.session_id)?.value.session_id;
    const terminal = actions.map((action: any) => action.multi_url?.url).find((url: unknown) => typeof url === 'string' && /\/s\/[^/?#]+/.test(url));
    const sessionId = callbackId ?? (terminal ? /\/s\/([^/?#]+)/.exec(terminal)?.[1] : undefined);
    try {
      const tag = sessionId ? sessionCardTaskTag(dataDir, sessionId) : undefined;
      const title = card.header.title.content ?? '';
      const status = title.includes(' — ') ? title.slice(title.lastIndexOf(' — ') + 3)
        : tag && title.startsWith(`#${tag} · `) ? title.slice(tag.length + 4) : '';
      if (tag) card.header.title.content = `#${tag}${status ? ` · ${status}` : ''}`;
    } catch { /* 展示登记故障不得阻止原卡发送。 */ }
  }
  if (prefs.compactButtons && sessionCard) {
    for (const row of elements) {
      if (row.tag !== 'action') continue;
      row.actions = row.actions.filter((action: any) => action.tag === 'button'
        && !action.value && /^https?:\/\//.test(action.multi_url?.url ?? action.url ?? ''));
    }
    card.elements = elements.filter((row: any) => row.tag !== 'action' || row.actions.length);
  }
  if (prefs.collapseActions && sessionCard) {
    const actions = elements.flatMap((row: any) => row.tag === 'action' ? row.actions ?? [] : []);
    if (!actions.length) return JSON.stringify(card);
    const rows = [];
    for (let i = 0; i < actions.length; i += 2) {
      rows.push({
        tag: 'column_set',
        columns: actions.slice(i, i + 2).map((action: any) => ({ tag: 'column', width: 'auto', elements: [action] })),
      });
    }
    // 只合并保留的跳转按钮，保留原来各端的打开方式和其他卡片的管理回调。
    if (menu?.tag === 'overflow' && actions.every((button: any) => !button.value && (button.multi_url || button.url))) {
      menu.options.push(...actions.map((button: any, index: number) => ({
        text: { tag: 'plain_text', content: button.text.content }, value: 'link_' + index,
        ...(button.multi_url ? { multi_url: button.multi_url } : { url: button.url }),
      })));
      card.elements = [...elements.filter((row: any) => row !== footer && row.tag !== 'action'), footer];
      return JSON.stringify(card);
    }
    card.elements = [...elements.filter((row: any) => row.tag !== 'action'), {
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: { tag: 'plain_text', content: locale === 'en' ? 'More actions' : '更多操作' },
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: rows,
    }];
  }
  return JSON.stringify(card);
}
