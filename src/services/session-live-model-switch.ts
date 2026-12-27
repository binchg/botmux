/** 从卡片或会话 API 写入选项后，只跟踪这次选择，不重放用户的任务。 */
import type { DaemonSession } from '../core/types.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { readModelDispatch, recordModelDispatch, sessionModelStatus, type SessionModelRequest } from './session-model-store.js';
import { requestSessionModelCardRefresh } from './session-model-card-refresh.js';

const pending = new WeakMap<DaemonSession, { revision: string; pid: number; turnId: string }>();
const upgrades = new WeakMap<DaemonSession, { revision: string; worker: DaemonSession['worker']; pid: number }>();

/** 守护进程重连后可用原有单会话重载入口恢复空闲升级，不补发业务输入，也不重写选项。 */
export function deferLegacyRunnerReload(dir: string, ds: DaemonSession, hookTrust: string): boolean {
  if (!ds.worker || ds.worker.killed || ds.pendingRepo || ds.adoptedFrom || ds.initConfig?.adoptMode
      || ds.session.cliId !== 'codex-app' || ds.session.agentTeam || ds.larkAppId !== ds.session.larkAppId
      || !readSessionCardCustomization(dir, ds.larkAppId).codexModelMenu) return false;
  const { desired, runtime, runnerAlive } = sessionModelStatus(dir, ds.session.sessionId);
  if (!runnerAlive || !desired || desired.executor !== 'codex-app' || desired.routingMode === 'adaptive'
      || runtime?.phase !== 'running' || runtime.protocol !== 4 || runtime.liveSettings || !runtime.threadId
      || runtime.mixed || runtime.routing || runtime.selection?.executor !== 'codex-app'
      || runtime.selection.hookTrust !== hookTrust || runtime.revision !== desired.revision) return false;
  upgradeWhenIdle(dir, ds, desired, runtime.pid, runtime.threadId);
  return true;
}

/** 旧进程可能在两个排队请求之间短暂发出就绪标记。等最后一个请求稳定结束后再由 worker 复核空闲。 */
function upgradeWhenIdle(dir: string, ds: DaemonSession, request: SessionModelRequest, pid: number, threadId: string) {
  const worker = ds.worker, app = ds.larkAppId;
  if (!worker || worker.killed) return;
  const previous = upgrades.get(ds);
  if (previous?.worker === worker && previous.pid === pid && previous.revision === request.revision) return;
  const upgrade = { worker, pid, revision: request.revision };
  upgrades.set(ds, upgrade);
  function check() {
    if (upgrades.get(ds) !== upgrade) return;
    upgrades.delete(ds);
    if (ds.worker !== worker || !worker || worker.killed || ds.larkAppId !== app || ds.session.larkAppId !== app
        || ds.session.sessionId !== request.sessionId || ds.session.status !== 'active' || ds.pendingRepo
        || ds.adoptedFrom || ds.initConfig?.adoptMode || ds.session.agentTeam || ds.session.cliId !== 'codex-app') return;
    try {
      const { runnerAlive, runtime, desired } = sessionModelStatus(dir, request.sessionId);
      if (!runnerAlive || runtime?.pid !== pid || runtime.threadId !== threadId || runtime.liveSettings
          || runtime.selection?.executor !== 'codex-app' || runtime.mixed || runtime.routing
          || desired?.revision !== request.revision || runtime.revision !== request.revision) return;
      if (runtime.phase === 'running' || Date.now() - Date.parse(runtime.updatedAt) < 10_000) {
        upgrades.set(ds, upgrade);
        setTimeout(check, 15_000).unref();
      } else if (runtime.phase === 'completed' && readSessionCardCustomization(dir, app).codexModelMenu) {
        worker.send({ type: 'reload_app_runner_when_idle' });
      }
    } catch { /* 会话已关闭或运行器退出，不能影响本次已生效的设置。 */ }
  }
  setTimeout(check, 15_000).unref();
}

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
  const previous = pending.get(ds);
  if (previous?.revision === revision && previous.pid === original.pid && previous.turnId === original.turnId) return true;
  const worker = ds.worker;
  const canResume = worker && !worker.killed && original.protocol === 4
    && /^gpt-6\.[23]-(astra|sol)$/.test(selection.model)
    && /^(low|medium|high|xhigh|ultra|max|persistent)$/.test(selection.effort);
  if (!original.liveSettings && !canResume) return false;
  const initial = original;
  const token = { revision, pid: original.pid, turnId: original.turnId };
  pending.set(ds, token);
  const app = ds.larkAppId;
  const started = Date.now();
  let prior;
  try { if (!original.liveSettings) prior = readModelDispatch(dir, id); }
  catch { pending.delete(ds); return false; }
  let dispatched = prior?.revision === revision && prior.pid === original.pid
    && prior.threadId === original.threadId && prior.turnId === original.turnId;
  const done = () => { if (pending.get(ds) === token) pending.delete(ds); };
  // 连续修改合并为最后一次。回执未确认前不改模型标签，避免每轮等待全量卡片轮询。
  function check() {
    if (!ds || pending.get(ds) !== token) return;
    try {
      if (ds.session.sessionId !== id || ds.session.status !== 'active' || ds.larkAppId !== app
          || ds.worker !== worker || worker?.killed) return done();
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
      if (dispatched && desired.revision !== revision && readModelDispatch(dir, id)?.revision === revision) {
        recordModelDispatch(dir, initial, desired.revision);
      }
      if (runtime.revision === desired.revision || (!dispatched && runtime.phase !== 'running') || (deferred && !canResume)) {
        requestSessionModelCardRefresh(app, id);
        if (dispatched && !original?.liveSettings && original?.threadId && runtime.revision === desired.revision) {
          upgradeWhenIdle(dir, ds, desired, original.pid, original.threadId);
        }
        return done();
      }
      if (!dispatched && canResume && (deferred || (!runtime.liveSettings && !original?.liveSettings)) && Date.now() - started >= 800) {
        if (runtime.pid !== original?.pid || runtime.threadId !== original.threadId || runtime.turnId !== original.turnId
            || !worker || worker !== ds.worker || worker.killed || ds.pendingRepo || ds.adoptedFrom) return done();
        // 老协议只支持命令形式。限定为已验证的枚举，不拼接标题、正文、历史或卡片自由文本。
        const speed = selection.serviceTier === 'priority' ? 'Fast' : '关闭 Fast';
        const content = '本会话切换成 ' + selection.model + ' ' + selection.effort + ' ' + speed
          + '，接续原任务，只完成尚未完成的部分，勿重复已完成操作。';
        worker.send({ type: 'message', content, turnId: ds.currentReplyTarget?.turnId }, error => {
          if (error) return done();
          if (pending.get(ds) !== token) return;
          try { recordModelDispatch(dir, runtime, revision); }
          catch { /* 写盘失败仍在本进程中跟踪，不能重发已派发的命令。 */ }
        });
        dispatched = true;
      }
      // 长构建期间同一轮继续低频等回执，重复点击不会追加新的业务轮次。
      const elapsed = Date.now() - started;
      if (elapsed > 60_000 && !(dispatched && runtime.phase === 'running' && runtime.pid === original?.pid
          && runtime.threadId === original.threadId && runtime.turnId === original.turnId)) return done();
      setTimeout(check, elapsed < 3_000 ? 300 : elapsed < 60_000 ? 1_500 : 15_000).unref();
    } catch { done(); }
  }
  setTimeout(check, original.liveSettings ? 300 : 825).unref();
  return true;
}
