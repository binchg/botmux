/** 仅在启用菜单的原生 Codex 活动轮次内监听当前会话的原子选模文件。 */
import { unwatchFile, watchFile } from 'node:fs';
import { readSessionCardCustomization } from './session-card-customization.js';
import { desiredModelPath, readSessionModel, readSessionModelRuntime, writeSessionModelRuntime,
  type SessionModelRequest, type SessionModelRuntime } from './session-model-store.js';
import type { AppServerClient } from './app-runner-client.js';
import type { ActiveTurn } from './app-runner-types.js';

type LiveTurn = Pick<ActiveTurn, 'turnId' | 'finished' | 'userInterrupted' | 'modelRuntime' | 'modelSwitchPending'>;

/** 不热切执行器、路由、Hook 信任级别或子任务。目录和权限由原有选模入口校验。 */
function eligible(runtime: SessionModelRuntime, request: SessionModelRequest) {
  const before = runtime.selection;
  return before?.executor === 'codex-app' && !runtime.mixed && !runtime.routing
    && (!request.executor || request.executor === 'codex-app') && request.routingMode !== 'adaptive'
    && (!request.hookTrust || request.hookTrust === before.hookTrust)
    && !!request.model && !!request.effort && ['default', 'priority'].includes(request.serviceTier ?? 'default');
}

/** 原生协议仅影响本轮后续步骤。原始 desired 保留给下一轮，绝不靠中断或重放任务切换。 */
export function watchLiveCodexModel(dir: string, id: string, turn: LiveTurn, client: Pick<AppServerClient, 'request'>,
  appId = process.env.BOTMUX_LARK_APP_ID): (() => void) | undefined {
  const original = turn.modelRuntime;
  const threadId = original?.threadId, turnId = turn.turnId;
  if (!original || !threadId || !turnId || original.turnId !== turnId || original.sessionId !== id
      || original.pid !== process.pid || original.phase !== 'running' || original.selection?.executor !== 'codex-app'
      || original.mixed || !appId || !readSessionCardCustomization(dir, appId).codexModelMenu) return;
  let closed = false, running = false, dirty = false, failures = 0;
  let attempted: string | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const path = desiredModelPath(dir, id);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
    unwatchFile(path, wake);
  }
  function current() {
    if (closed || turn.finished || turn.userInterrupted || turn.modelSwitchPending || turn.turnId !== turnId) return false;
    const disk = readSessionModelRuntime(dir, id);
    return disk?.pid === process.pid && disk.threadId === threadId && disk.turnId === turnId && disk.phase === 'running';
  }
  function receipt(request: SessionModelRequest, status: 'updating' | 'deferred' | 'applied') {
    if (!current()) return;
    const runtime = turn.modelRuntime!;
    const next: SessionModelRuntime = { ...runtime, liveUpdate: { revision: request.revision, status } };
    if (status === 'applied') {
      next.revision = request.revision;
      next.selection = { ...runtime.selection!, model: request.model, effort: request.effort,
        serviceTier: request.serviceTier ?? 'default', routingMode: request.routingMode ?? runtime.selection?.routingMode };
    }
    writeSessionModelRuntime(dir, next);
    turn.modelRuntime = next;
  }

  async function sync() {
    if (!current()) return close();
    const request = readSessionModel(dir, id);
    if (!request || request.revision === attempted || request.revision === turn.modelRuntime?.revision
        || !eligible(turn.modelRuntime!, request)) return;
    attempted = request.revision;
    receipt(request, 'updating');
    // 串行发布完整三元组。网络抖动只对同一轮同一版本有限重试，新选择优先。
    for (let i = 0; i < 3; i++) {
      if (!current()) return close();
      if (readSessionModel(dir, id)?.revision !== request.revision) { dirty = true; return; }
      try {
        const result = await client.request('turn/settings/update', { threadId, turnId, model: request.model,
          effort: request.effort, serviceTier: request.serviceTier === 'priority' ? 'priority' : null }, 2_000);
        if (result?.status === 'applied') {
          receipt(request, 'applied');
          if (readSessionModel(dir, id)?.revision !== request.revision) dirty = true;
          return;
        }
        if (result?.status !== 'targetUnavailable') break;
      } catch (e) {
        if (/invalid params|method not found|unsupported|unknown variant|require the step_model_switching/i.test(String(e))) break;
      }
      if (i < 2) await new Promise<void>(resolve => setTimeout(resolve, 150 * (i + 1)));
    }
    receipt(request, 'deferred');
  }
  function wake() {
    if (closed) return;
    if (running) { dirty = true; return; }
    running = true;
    void sync().then(() => { failures = 0; }).catch(() => {
      // 读写异常只影响当前选择，保留原任务和下一轮配置。
      attempted = undefined;
      if (!closed && !retry && ++failures <= 2) retry = setTimeout(() => { retry = undefined; wake(); }, 1_000);
    }).finally(() => {
      running = false;
      if (dirty) { dirty = false; wake(); }
    });
  }
  // watchFile 追踪路径而非旧 inode，覆盖首次写入和 rename 替换，开始监听前的变更也检查一次。
  try {
    watchFile(path, { interval: 250, persistent: false }, wake);
    if (!current()) { close(); return; }
    const ready = { ...original, liveSettings: true };
    writeSessionModelRuntime(dir, ready);
    turn.modelRuntime = ready;
  } catch { close(); return; }
  wake();
  return close;
}
