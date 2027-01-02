/** 已经在跑的旧方舟进程收不到新版提醒。守护进程只利用原卡统计做一次补报，不代用户重发业务输入。 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DaemonSession } from '../core/types.js';
import { sessionAnchorId } from '../core/types.js';
import { localeForBot } from '../i18n/index.js';
import { replyMessage } from '../im/lark/client.js';
import { buildTitledMarkdownCard } from '../im/lark/md-card.js';
import { logger } from '../utils/logger.js';
import { hasSessionToolActivity, sessionCardToolActivity } from './session-card-statistics.js';
import { readDeepSeekStallPolicy } from './deepseek-stall-watchdog.js';
import { sessionModelStatus } from './session-model-store.js';
import { beginOutboundReply, shouldSuppressAfterTerminalSend } from './terminal-send-barrier.js';

const releases = fileURLToPath(new URL('../../../', import.meta.url));
const tracked = new WeakMap<DaemonSession, {
  pid: number; thread: string; revision: string; legacy: boolean; queued?: boolean; reported?: string;
}>();

/** 仅识别同一机器人隔离目录下、尚未接入方舟静默恢复的旧运行器。未知来源不做自动重载。 */
export function predatesArkRecovery(app: string, pid: number, root = releases, read = (path: string) => readFileSync(path, 'utf8')) {
  try {
    if (!root.endsWith('/target-releases/' + app + '/')) return false;
    const script = read('/proc/' + pid + '/cmdline').split('\0').find(s => s.endsWith('/dist/codex-app-runner.js'));
    if (!script || !script.startsWith(root) || !/^[a-f0-9]{40}\/dist\/codex-app-runner\.js$/.test(script.slice(root.length))) return false;
    const version = JSON.parse(read(join(dirname(script), '..', 'dev-version.json'))).version;
    return typeof version === 'string' && /^0\.0\.\d+$/.test(version) && Number(version.slice(4)) < 251;
  } catch { return false; }
}

/** 依赖运行器完成回执，不能把终端正在等待输入的提示当作任务结束。 */
export function checkArkSession(dir: string, app: string, ds: DaemonSession, now = Date.now(),
  isLegacy = predatesArkRecovery): void {
  const s = ds.session;
  if (app !== ds.larkAppId || app !== s.larkAppId || s.status !== 'active' || s.cliId !== 'codex-app'
      || ds.adoptedFrom || ds.initConfig?.adoptMode || s.agentTeam || ds.pendingRepo || ds.scope !== 'thread'
      || !ds.worker || ds.worker.killed || !s.rootMessageId) return;
  const locale = localeForBot(app), key = ds.streamCardNonce || sessionAnchorId(ds);
  let watch = tracked.get(ds);
  if ((!watch?.legacy || watch.queued) && !hasSessionToolActivity(dir, s.sessionId, locale, key)) return;
  const state = sessionModelStatus(dir, s.sessionId);
  const { runtime: r, desired } = state;
  if (!state.runnerAlive || !r?.threadId || !r.revision || r.revision !== desired?.revision || r.mixed || r.routing
      || r.selection?.executor !== 'agent-plan-codex' || !/deepseek/i.test(r.selection.model)) return;
  if (!watch || watch.pid !== r.pid || watch.thread !== r.threadId || watch.revision !== r.revision) {
    if (r.phase !== 'running') return;
    watch = { pid: r.pid, thread: r.threadId, revision: r.revision, legacy: isLegacy(app, r.pid) };
    tracked.set(ds, watch);
  }
  if (r.phase === 'completed' && watch.legacy && !watch.queued && ds.lastMessageAt <= Date.parse(r.updatedAt)
      && now - Date.parse(r.updatedAt) >= 15_000) {
    ds.worker.send({ type: 'reload_app_runner_when_idle' });
    watch.queued = true;
    return;
  }
  if (r.phase !== 'running' || !r.turnId || !ds.streamCardId || ds.streamCardPending || ds.usageLimit
      || ds.pendingWaitPromises?.size || ds.asyncTriggerResults?.get(r.turnId) || shouldSuppressAfterTerminalSend(ds)
      || /暂停|停止|取消|静默|不用回复|不要回复|无需回复|不发进度|只[回给发].*结论|silent|no progress/i.test(ds.lastUserPrompt ?? '')) return;
  if (!readDeepSeekStallPolicy(process.env, true).enabled) return;
  const activity = sessionCardToolActivity(dir, s.sessionId, locale, key, state, now);
  if (!activity || activity.turnId !== r.turnId || activity.returned < 8 || now - activity.lastEvent > 180_000) return;
  const lastReply = ds.liveEvents?.filter(e => e.kind !== 'user').at(-1);
  if (lastReply?.kind === 'assistant_final' && lastReply.at >= activity.since) return;
  if (now - Math.max(activity.since, lastReply?.at ?? 0, ds.lastMessageAt) < 180_000) return;
  const uuid = createHash('sha256').update(JSON.stringify([app, s.sessionId, r.turnId, activity.since])).digest('hex').slice(0, 32);
  if (watch.reported === uuid) return;
  const en = locale === 'en';
  const md = en ? `The model has not reported progress for ${Math.floor((now - activity.since) / 60000)} min. ${activity.returned} tool results arrived. No task was resubmitted.`
    : `模型已 ${Math.floor((now - activity.since) / 60000)} 分钟没有汇报进度。这段时间原线程收到 ${activity.returned} 次工具返回${activity.pending ? '，还有工具在等待返回' : ''}。未重复提交任务。`;
  const card = buildTitledMarkdownCard({ title: en ? 'Tool activity' : '原任务执行记录', md, locale, template: 'turquoise' });
  watch.reported = uuid;
  const lease = beginOutboundReply(ds);
  void replyMessage(app, s.rootMessageId, card, 'interactive', true, uuid, { sessionId: s.sessionId, turnId: r.turnId, kind: 'progress' })
    .catch(() => logger.warn('[ark] Progress notice delivery failed')).finally(() => lease.release());
}
