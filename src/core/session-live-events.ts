import type { DaemonSession, SessionLiveEvent } from './types.js';
import { recordConversationHistory } from '../services/conversation-history-store.js';
import { logger } from '../utils/logger.js';

const MAX_LIVE_EVENTS = 80;
const MAX_LIVE_EVENT_CHARS = 4_000;

let liveEventSeq = 0;

function compactLiveEventContent(content: string, maxChars = MAX_LIVE_EVENT_CHARS): string {
  const text = String(content ?? '').trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}\n...`;
}

export function appendSessionLiveEvent(
  ds: DaemonSession,
  input: Omit<SessionLiveEvent, 'id' | 'content'> & { id?: string; content: string },
): SessionLiveEvent[] {
  // 保存原始可见正文，不能复用仪表盘的 4000 字压缩预览。
  try { recordConversationHistory(ds.session, input); }
  catch { logger.warn('Conversation history could not be persisted'); }
  const content = compactLiveEventContent(input.content);
  if (!content) return ds.liveEvents ?? [];
  const event: SessionLiveEvent = {
    id: input.id ?? `${input.kind}:${input.turnId ?? 'turn'}:${input.at}:${++liveEventSeq}`,
    kind: input.kind,
    turnId: input.turnId,
    content,
    at: input.at,
  };
  const events = ds.liveEvents ? [...ds.liveEvents] : [];
  const existing = events.findIndex(item => item.id === event.id);
  if (existing >= 0) events[existing] = event;
  else events.push(event);
  ds.liveEvents = events.slice(-MAX_LIVE_EVENTS);
  // 运行器已给出结论，按最新回执刷新原即时卡，不等待轮询。与结论投递、重试相互独立。
  if (event.kind === 'assistant_final' && existing < 0 && ds.session.cliId === 'codex-app'
      && ds.streamCardId && !ds.adoptedFrom) {
    void import('../services/session-model-card-refresh.js')
      .then(m => m.requestSessionModelCardRefresh(ds.larkAppId, ds.session.sessionId))
      .catch(error => logger.debug(`Final card refresh deferred: ${error}`));
  }
  return ds.liveEvents;
}

export function sessionLivePatch(ds: DaemonSession): Record<string, unknown> {
  return {
    liveEvents: ds.liveEvents ?? [],
    lastUserPrompt: ds.lastUserPrompt,
    currentTurnTitle: ds.currentTurnTitle,
  };
}
