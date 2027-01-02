import type { SessionModelRuntime } from './session-model-store.js';

/** app-server 运行器的输入、轮次和协议状态。 */
export type JsonObject = Record<string, any>;

export interface Args {
  sessionId: string;
  codexBin: string;
  traexBin: string;
  cwd: string;
  threadId?: string;
  title?: string;
  botName?: string;
  botOpenId?: string;
  locale?: string;
}

export interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  method: string;
}

export interface ActiveTurn {
  turnId?: string;
  startedAtMs: number;
  finalText: string;
  finalItemId?: string;
  allAgentText: string;
  itemText: Map<string, string>;
  itemEpoch: Map<string, number>;
  emittedProgressItemIds: Set<string>;
  guidanceEpoch: number;
  /** 当前轮真正被服务端接受的追加，排队中的消息不能触发续跑。 */
  acceptedGuidanceEpoch?: number;
  /** 中断在途又收到用户追加，优先运行新输入，不再另外续跑旧指令。 */
  recoverySuperseded?: boolean;
  onSilentToolBatch?: () => void;
  pendingSteers: string[];
  steerChain: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
  criticalHookFailure?: string;
  turnFailed?: boolean;
  /** 上游明确失败的原始分类依据，只用于当前轮准入判断。 */
  providerError?: string;
  /** 基于实际 assistant delta 记录首 token，不用运行器提示或队列心跳代替。 */
  firstTokenAtMs?: number;
  outputTokens?: number;
  rateLimitError?: string;
  /** 单轮输出达到 max_output_tokens，由续跑循环沿原线程有限恢复。 */
  outputLimitError?: string;
  quotaExhaustedError?: string;
  /** refresh token 已被同机其它 app-server 轮换，且本轮尚无任何模型或工具副作用。 */
  authRotationError?: string;
  /** 结构化 Team JSON 仅供机器使用，聚合到终态标记，不向终端或进度转发流式片段。 */
  structuredOutput: boolean;
  modelRuntime?: SessionModelRuntime;
  adaptiveNextModel?: string;
  adaptiveChecking?: boolean;
  adaptiveCheck?: () => void;
  adaptiveActivityAt?: number;
  /** 仅记录对用户可见的助手消息输出，用于识别持续执行工具但无可见进展。 */
  visibleActivityAt?: number;
  userInterrupted?: boolean;
  finished?: boolean;
  adaptiveFloorNotified?: boolean;
  toolItems?: Set<string>;
  /** 即使工具已经结束也保留本轮曾执行的事实，避免终审代写工具执行报告。 */
  usedTools?: boolean;
  mayWrite?: boolean;
  /** 对照执行目录，只记录已成功的结构化读取动作，不保存原始命令和输出。 */
  planCwd?: string;
  planPaths?: Set<string>;
  confirmedReads?: Set<string>;
  /** 仅当前协同请求内共享的公开阶段消息摘录。 */
  planProgress?: string[];
  modelSwitchPending?: boolean;
  modelSwitchInFlight?: boolean;
  modelSwitchRequested?: boolean;
  modelSwitchCheck?: () => void;
  /** DeepSeek 长时间无进展，已请求中断并由续跑循环有限恢复。 */
  stallRecovery?: boolean;
}

export interface TurnOutcome {
  emptyRecovery?: boolean;
  adaptiveNextModel?: string;
  turnId?: string;
  startedAtMs: number;
  rateLimitError?: string;
  outputLimitError?: string;
  authRotationError?: string;
  unavailableModelReply?: string;
  /** DeepSeek 长时间无进展已中断，需要续跑循环有限恢复。 */
  stallRecovery?: boolean;
}
