/** 从卡片或会话 API 写入选项后，只跟踪这次选择，不重放用户的任务。 */
import type { DaemonSession } from '../core/types.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { sessionModelStatus, type SessionModelRequest } from './session-model-store.js';
import { requestSessionModelCardRefresh } from './session-model-card-refresh.js';

const pending = new WeakMap<DaemonSession, string>();

/** 新运行器自行监听文件。旧运行器仅在确认仍为原轮次时使用已有的安全切换队列。 */
export function requestLiveModelSwitch(dir: string, ds: DaemonSession | undefined, selection: SessionModelRequest): boolean {
  if (!ds || ds.session.sessionId !== selection.sessionId || ds.session.status !== 'active' || ds.pendingRepo
      || ds.session.larkAppId !== ds.larkAppId || ds.session.cliId !== 'codex-app' || ds.adoptedFrom || ds.initConfig?.adoptMode
      || ds.session.agentTeam || !readSessionCardCustomization(dir, ds.larkAppId).codexModelMenu) return false;
  const { sessionId: id, revision } = selection;
  const state = sessionModelStatus(dir, id), original = state.runtime;
  if (!state.runnerAlive || original?.phase !== 'running' || !original.threadId || !original.turnId
      || original.mixed || original.routing || original.selection?.executor !== 'codex-app'
      || state.desired?.revision !== revision || original.revision === revision
      || selection.executor !== 'codex-app' || selection.routingMode === 'adaptive'
      || (selection.hookTrust && selection.hookTrust !== original.selection.hookTrust)) return false;
  if (pending.get(ds) === revision) return true;
  const worker = ds.worker;
  const canResume = worker && !worker.killed && original.protocol === 4
    && /^gpt-6\.[23]-(astra|sol)$/.test(selection.model)
    && /^(low|medium|high|xhigh|ultra|max|persistent)$/.test(selection.effort);
  if (!original.liveSettings && !canResume) return false;
  pending.set(ds, revision);
  const app = ds.larkAppId;
  const started = Date.now();
  let dispatched = false;
  const done = () => { if (pending.get(ds) === revision) pending.delete(ds); };
  // 连续修改合并为最后一次。回执未确认前不改模型标签，避免每轮等待全量卡片轮询。
  function check() {
    if (!ds || pending.get(ds) !== revision) return;
    try {
      if (ds.session.sessionId !== id || ds.session.status !== 'active' || ds.larkAppId !== app) return done();
      const current = sessionModelStatus(dir, id), runtime = current.runtime;
      const desired = current.desired;
      if (!desired || !current.runnerAlive || !runtime) return done();
      // 老运行器解析命令时会补齐 fixed 等默认字段并换版本号。仅在已经派发且选项等价时
      // 继续等新版本的真实回执，不二次派发，也不把上一轮短暂的 completed 当作切换完成。
      if (desired.revision !== revision && !(dispatched && desired.executor === selection.executor
          && desired.model === selection.model && desired.effort === selection.effort
          && (desired.serviceTier ?? 'default') === (selection.serviceTier ?? 'default')
          && desired.hookTrust === selection.hookTrust && desired.routingMode === 'fixed')) return done();
      const deferred = runtime.liveUpdate?.revision === revision && runtime.liveUpdate.status === 'deferred';
      if (runtime.revision === desired.revision || (!dispatched && runtime.phase !== 'running') || (deferred && !canResume)) {
        requestSessionModelCardRefresh(app, id);
        return done();
      }
      if (!dispatched && canResume && (deferred || (!runtime.liveSettings && !original?.liveSettings)) && Date.now() - started >= 800) {
        if (runtime.pid !== original?.pid || runtime.threadId !== original.threadId || runtime.turnId !== original.turnId
            || !worker || worker !== ds.worker || worker.killed || ds.pendingRepo || ds.adoptedFrom) return done();
        // 老协议只支持命令形式。限定为已验证的枚举，不拼接标题、正文、历史或卡片自由文本。
        const speed = selection.serviceTier === 'priority' ? 'Fast' : '关闭 Fast';
        const content = '本会话切换成 ' + selection.model + ' ' + selection.effort + ' ' + speed
          + '，接续原任务，只完成尚未完成的部分，勿重复已完成操作。';
        worker.send({ type: 'message', content, turnId: ds.currentReplyTarget?.turnId });
        dispatched = true;
      }
      if (Date.now() - started > 60_000) return done();
      setTimeout(check, Date.now() - started < 3_000 ? 300 : 1_500).unref();
    } catch { done(); }
  }
  setTimeout(check, original.liveSettings ? 300 : 825).unref();
  return true;
}
