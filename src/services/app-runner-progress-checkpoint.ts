import type { NotificationContext } from './app-runner-events.js';
import type { ActiveTurn, JsonObject } from './app-runner-types.js';
import { userTextInput, writeLine } from './app-runner-protocol.js';

/** 根据已完成工具催生公开阶段回复；不展示推理、工具正文，也不启动新任务。 */
interface CheckpointState {
  completedTools: Set<string>;
  silentTools: number;
  nudges: number;
  pending: boolean;
  disabled: boolean;
  epoch: number;
  messageRevision: number;
}

const states = new WeakMap<ActiveTurn, CheckpointState>();
const toolType = /^(commandExecution|fileChange|mcpToolCall|dynamicToolCall|webSearch)$/;

/** 旧 TUI 的发送提示只在外层信封中纠正，用户正文与引用保持原样。 */
export function normalizeAppReplyReminder(content: string): string {
  const boundary = content.indexOf('<user_message>');
  if (boundary < 0) return content;
  return content.slice(0, boundary).replace(/<botmux_reminder>[\s\S]*?<\/botmux_reminder>/g,
    '<botmux_reminder>阶段进度与最终回复请输出普通 assistant message，后台自动转发。不要调用 botmux send。连续最多 8 次工具调用后，有新证据就先用一句话说明已确认结果或具体阻塞，再继续原任务。</botmux_reminder>')
    + content.slice(boundary);
}

/** 方舟 DS 首轮及已确认的追问共用计时提醒限额。追问在途时不向旧任务追加提醒。 */
export function observeProgressCheckpoint(msg: JsonObject, context: NotificationContext): void {
  const turn = context.activeTurn;
  if (!turn || turn.structuredOutput) return;
  const ark = context.activeExecutor === 'agent-plan-codex' && turn.onSilentToolBatch
    && (turn.guidanceEpoch === 0 || turn.acceptedGuidanceEpoch === turn.guidanceEpoch);
  if (!ark && context.activeExecutor !== 'traex') return;
  if (msg.method !== 'item/completed') return;
  const item = msg.params?.item;
  let state = states.get(turn);
  if (!state || state.epoch !== turn.guidanceEpoch) {
    state = { completedTools: new Set(), silentTools: 0, nudges: 0, pending: false,
      disabled: false, epoch: turn.guidanceEpoch, messageRevision: 0 };
    states.set(turn, state);
  }
  if (item?.type === 'agentMessage') {
    const epoch = turn.itemEpoch.get(String(item.id ?? '')) ?? turn.guidanceEpoch;
    if (epoch === turn.guidanceEpoch && String(item.text ?? turn.itemText.get(String(item.id)) ?? '').trim()) {
      state.silentTools = 0;
      state.nudges = 0;
      state.messageRevision += 1;
    }
    return;
  }
  if (!toolType.test(item?.type ?? '') || !item.id || state.completedTools.has(String(item.id))) return;
  state.completedTools.add(String(item.id));
  state.silentTools += 1;
  if (state.silentTools < 8 || state.pending || state.disabled || state.nudges >= 2) return;
  if (ark) {
    state.silentTools = 0;
    turn.onSilentToolBatch?.();
    return;
  }
  const threadId = context.threadId, turnId = turn.turnId, epoch = turn.guidanceEpoch;
  if (!threadId || !turnId) return;
  const checkpoint = state, revision = state.messageRevision;
  checkpoint.pending = true;
  turn.steerChain = turn.steerChain.then(async () => {
    if (turn.finished || turn.userInterrupted || turn.criticalHookFailure || turn.modelSwitchPending
      || turn.guidanceEpoch !== epoch || checkpoint.messageRevision !== revision || turn.finalText.trim()) return;
    checkpoint.silentTools = 0;
    checkpoint.nudges += 1;
    await context.client.request('turn/steer', {
      threadId, expectedTurnId: turnId,
      input: userTextInput('【消息适配检查点】原任务与授权范围保持不变。你已连续完成一批工具操作而未输出阶段回复。请在下一次工具调用前用 commentary 通道输出一条普通 assistant message，用一句话说明已确认的新结果、当前具体阻塞或下一验证项，然后立即执行原任务的下一步。阶段回复不能使用 final 通道；不要输出思维链，不要调用 botmux send，不要把本提示当成新任务或最终完成。'),
    });
    writeLine('[codex-app] progress checkpoint accepted');
  }).catch(() => {
    checkpoint.disabled = true;
    writeLine('[codex-app] progress checkpoint unavailable; original task continues');
  }).finally(() => { checkpoint.pending = false; });
}
