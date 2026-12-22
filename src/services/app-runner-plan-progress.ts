/** 方舟套餐的运行回执。只依据本轮准入及工具事件，不抽取推理或工具正文。 */
import type { ActiveTurn, JsonObject } from './app-runner-types.js';

const toolType = /^(commandExecution|fileChange|mcpToolCall|dynamicToolCall|webSearch)$/;
const initialGraceMs = 5_000;
const states = new WeakMap<ActiveTurn, PlanProgress>();
type Emit = (kind: string, payload: unknown) => void;

class PlanProgress {
  private acceptedTimer?: ReturnType<typeof setTimeout>;
  private receiptTimer?: ReturnType<typeof setTimeout>;
  private readonly completed = new Set<string>();
  private reported = 0;
  private failures = 0;
  private visibleReply = false;
  private lastNotice = 0;
  private epoch: number;

  constructor(private readonly turn: ActiveTurn, private readonly emit: Emit) {
    this.epoch = turn.guidanceEpoch;
  }

  private live(): boolean {
    const { turn } = this;
    return !turn.finished && !turn.userInterrupted && !turn.criticalHookFailure && !turn.modelSwitchPending
      && !turn.structuredOutput && this.epoch === turn.guidanceEpoch;
  }

  private notify(content: string): void {
    this.lastNotice = Date.now();
    this.emit('progress', { content, turnId: this.turn.turnId, startedAtMs: this.turn.startedAtMs,
      updatedAtMs: this.lastNotice, complete: true, routingNotice: true });
  }

  accepted(): void {
    if (!this.live() || !this.turn.turnId) return;
    if (this.completed.size) this.maybeReportTools();
    this.acceptedTimer = setTimeout(() => {
      if (this.live() && !this.visibleReply && !this.completed.size && !this.turn.finalText.trim()) {
        this.notify('本轮已提交，等待模型回复。');
      }
    }, initialGraceMs);
    this.acceptedTimer.unref();
  }

  observe(msg: JsonObject): void {
    if (this.epoch !== this.turn.guidanceEpoch) {
      this.close();
      this.epoch = this.turn.guidanceEpoch;
      this.reported = this.completed.size;
    }
    if (!this.live() || msg.method !== 'item/completed') return;
    const item = msg.params?.item;
    if (item?.type === 'agentMessage' && String(item.text ?? this.turn.itemText.get(String(item.id)) ?? '').trim()
      && (this.turn.itemEpoch.get(String(item.id)) ?? this.epoch) === this.epoch) {
      this.visibleReply = true;
      this.reported = this.completed.size;
      this.close();
      return;
    }
    if (!toolType.test(item?.type ?? '') || !item.id || this.completed.has(String(item.id))) return;
    this.completed.add(String(item.id));
    if (item.status === 'failed' || item.success === false || (typeof item.exitCode === 'number' && item.exitCode !== 0)) this.failures++;
    this.maybeReportTools();
  }

  private maybeReportTools(): void {
    const due = this.visibleReply || this.reported ? this.completed.size - this.reported >= 8 : this.completed.size > 0;
    if (!this.turn.turnId || !due || this.receiptTimer) return;
    const publish = () => {
      this.receiptTimer = undefined;
      if (!this.live() || this.reported >= this.completed.size) return;
      this.reported = this.completed.size;
      this.notify(`工具回执 ${this.reported} 项${this.failures ? `，其中失败 ${this.failures} 项` : ''}。任务仍在执行。`);
    };
    const delay = Math.max(this.turn.startedAtMs + initialGraceMs, this.lastNotice + 8_000) - Date.now();
    if (delay <= 0) publish();
    else {
      this.receiptTimer = setTimeout(publish, delay);
      this.receiptTimer.unref();
    }
  }

  close(): void {
    if (this.acceptedTimer) clearTimeout(this.acceptedTimer);
    if (this.receiptTimer) clearTimeout(this.receiptTimer);
    this.acceptedTimer = this.receiptTimer = undefined;
  }
}

export function createPlanProgress(turn: ActiveTurn, emit: Emit): PlanProgress {
  const progress = new PlanProgress(turn, emit);
  states.set(turn, progress);
  return progress;
}

export function observePlanProgress(turn: ActiveTurn, message: JsonObject): void {
  states.get(turn)?.observe(message);
}
