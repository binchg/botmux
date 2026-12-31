/** 会话卡中的实际模型快照；首次延后补齐，后续切换限频，负载波动不单独刷新。 */
import { getSession } from './session-store.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { sessionModelDisplay } from './session-model-display.js';
import { sessionModelStatus } from './session-model-store.js';
import { cardModelCatalog } from './codex-card-models.js';
import { compactAccountModel, dualCardEnv } from './company-traex.js';

type State = ReturnType<typeof sessionModelStatus>;
interface Snapshot { identity: string; label?: string; nextAt: number; revision?: string }
const snapshots = new Map<string, Snapshot>();
const keyFor = (dir: string, id: string, card: string) => `${dir}:${id}:${card}`;

/** 手动选择和真实回执分别触发刷新，不能用旧卡的三十秒缓存覆盖新档位。 */
function fixedRevision({ desired, runtime }: State) {
  if (desired?.routingMode !== 'fixed') return;
  return [desired.revision, runtime?.revision, runtime?.phase === 'ready', runtime?.selection?.executor, runtime?.selection?.model,
    runtime?.selection?.effort, runtime?.selection?.serviceTier].join(':');
}

/** 运行器没有原轮换档能力时，接续仍受工具执行边界约束。不能把已保存当成已生效。 */
export function modelSwitchPhase({ runtime, desired, runnerAlive }: State) {
  if (!desired || runtime?.revision === desired.revision) return;
  if (!runnerAlive || runtime?.phase !== 'running' || !runtime.threadId || !runtime.turnId
      || runtime.selection?.executor !== 'codex-app' || runtime.mixed || runtime.routing
      || desired.executor !== 'codex-app' || desired.routingMode === 'adaptive'
      || (desired.hookTrust && desired.hookTrust !== runtime.selection.hookTrust)) return 'next';
  const update = runtime.liveUpdate?.revision === desired.revision ? runtime.liveUpdate.status : undefined;
  if (update === 'updating') return 'applying';
  if (runtime.protocol === 4 && (!runtime.liveSettings || update === 'deferred')) return 'waiting';
  return 'next';
}

/** 仅使用运行回执；正常请求到运行、完成的过渡不产生展示刷新。 */
function value(state: State, menuAppId?: string): Pick<Snapshot, 'identity' | 'label'> {
  const selected = state.runtime?.selection;
  const compact = selected?.executor === 'traex' && dualCardEnv(menuAppId) ? compactAccountModel(selected) : undefined;
  const display = sessionModelDisplay(state.runtime ?? undefined, state.runnerAlive, compact);
  // 原生 Codex 走短标签展示，Fast 单独切换与待生效被确认时也要刷新即时卡。
  if (!display) {
    if (!menuAppId) return { identity: '' };
    const current = state.runtime?.selection;
    // 目录预热晚于首卡时，用同一限频队列把备用入口替换成可直接选择的菜单。
    const models = cardModelCatalog(menuAppId)?.models.map(m => m.configName ?? m.model);
    return { identity: [current?.model, current?.effort, current?.serviceTier, state.runtime?.revision,
      state.desired?.revision, modelSwitchPhase(state), models?.join(',')].join(':') };
  }
  const phase = ['requested', 'running', 'completed'].includes(display.state) ? '' : display.state;
  return { identity: [display.executor, display.model, display.effort, phase].join(':'), label: display.label };
}

/** 独立模型设置面板实时显示；同一即时卡保留快照，避免跟随负载频繁更新。 */
export function sessionModelCardStatus(dir: string, id: string, state: State, card?: string, now = Date.now()): string | undefined {
  const appId = getSession(id)?.larkAppId;
  const prefs = readSessionCardCustomization(dir, appId);
  if (!prefs.modelInCard) return undefined;
  const current = value(state, prefs.codexModelMenu ? appId : undefined);
  if (!card) return current.label;
  const key = keyFor(dir, id, card), previous = snapshots.get(key);
  const revision = fixedRevision(state);
  if (!previous || revision !== previous.revision || (current.identity !== previous.identity && now >= previous.nextAt)) {
    if (snapshots.size >= 512) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(key, { ...current, revision, nextAt: now + (current.label ? 30_000 : 15_000) });
  }
  return snapshots.get(key)?.label ?? (current.label ? '待回执' : undefined);
}

/** 后台只在身份变化且到达刷新窗口时补卡；恢复后的存量卡允许补齐一次。 */
export function sessionModelCardNeedsRefresh(dir: string, id: string, card: string, now = Date.now()): boolean {
  const appId = getSession(id)?.larkAppId;
  const prefs = readSessionCardCustomization(dir, appId);
  if (!prefs.modelInCard) return false;
  const previous = snapshots.get(keyFor(dir, id, card));
  if (!previous) return true;
  const state = sessionModelStatus(dir, id);
  return fixedRevision(state) !== previous.revision || (now >= previous.nextAt
    && value(state, prefs.codexModelMenu ? appId : undefined).identity !== previous.identity);
}
