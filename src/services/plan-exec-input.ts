/** 一次协同只有一个对话入口。规划与终审没有活动执行轮次，追问留给原执行线程。 */
import { displayUserContent } from './app-runner-protocol.js';
import type { ActiveTurn } from './app-runner-types.js';
import { planExecCommand } from './plan-exec-mode.js';

const conversations = new WeakMap<AbortSignal, PlanConversation>();

/** 只按当前请求的取消信号绑定，单次 /plan-exec 与会话默认协同共用同一生命周期。 */
export class PlanConversation {
  private pending: string[] = [];
  private guidance: string[] = [];
  stage = '确认模型';

  constructor(private readonly signal?: AbortSignal, readonly acceptsInput: () => boolean = () => true) {
    if (signal) conversations.set(signal, this);
  }

  /** 任一阶段收到的用户补充都需要传给终审，避免用旧目标要求返工。 */
  accept(content: string, steer: boolean) {
    this.guidance.push(displayUserContent(content));
    if (!steer) this.pending.push(content);
  }

  /** 已交执行模型的追问不重放。 */
  take(): string {
    return this.pending.splice(0).join('\n\n');
  }

  /** 仅传递新增用户目标，不复制执行器上下文或工具日志。 */
  reviewContext(): string {
    return this.guidance.length ? '用户后续补充\n' + this.guidance.join('\n').slice(-6000) : '';
  }

  /** 终态前解绑，后续消息交给正常入口。 */
  close() {
    if (this.signal) conversations.delete(this.signal);
  }
}

/** 独立暂停指令优先于排队。含其它内容的消息仍按普通用户输入处理。 */
export function handlePlanInput(signal: AbortSignal | undefined, content: string, turn: ActiveTurn | null,
  interrupt: () => Promise<void>, steer: (value: string) => void, notice: (text: string) => void): boolean {
  const plan = signal && conversations.get(signal);
  if (!plan || !signal || signal.aborted || !plan.acceptsInput()) return false;
  const text = displayUserContent(content);
  if (/^(?:暂停|停止|取消|停一下|先暂停|先停一下|\/stop)[。！!]?$/iu.test(text)) {
    void interrupt();
    return true;
  }
  if (/^(?:卡住了[吗么]?|进度如何|什么进度)[？?。]?$/u.test(text)) {
    notice('当前阶段为' + plan.stage + '，尚未完成。');
    return true;
  }
  if (planExecCommand(content) !== undefined) return false;
  const live = !!turn?.modelRuntime?.selection?.planExec && !turn.finished && !turn.modelSwitchPending;
  plan.accept(content, live);
  if (live) steer(content);
  return true;
}
