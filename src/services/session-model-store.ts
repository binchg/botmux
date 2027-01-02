import type { ModelExecutor } from './model-executor.js';
import type { PricedTokens } from './agent-plan-prices.js';
/** 会话独立的期望配置和运行回执；不改 Codex 全局配置，不保存对话正文。 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isAgentPlanExecutor } from './agent-plan-provider.js';

export interface ModelSelection {
  /** 保留 DeepSeek Low 单模与协同执行两种不同的会话选择。 */
  planExec?: true;
  executor?: ModelExecutor;
  hookTrust?: 'always' | 'review';
  model: string;
  effort: string;
  serviceTier?: string;
  routingMode?: 'fixed' | 'adaptive';
  explicitAutoFallback?: true;
}
export interface SessionModelRequest extends ModelSelection {
  sessionId: string;
  revision: string;
  updatedAt: string;
}
export interface SessionModelRuntime {
  sessionId: string;
  protocol: 1 | 2 | 3 | 4;
  pid: number;
  threadId?: string;
  phase: 'ready' | 'running' | 'completed' | 'failed';
  revision?: string;
  selection?: ModelSelection;
  routing?: { executor: 'traex'; state?: 'selecting' | 'waiting' | 'requested' | 'queued'; effort: string; loadPercent?: number; position?: number };
  turnId?: string;
  /** 运行中变更的回执与下一轮的期望值分开，只有原生协议确认后才推进 revision。 */
  liveUpdate?: { revision: string; status: 'updating' | 'applied' | 'deferred' };
  liveSettings?: boolean;
  mixed?: { displayName?: string };
  metrics?: { elapsedMs: number; firstSegmentMs?: number; outputTokens?: number };
  updatedAt: string;
}
function filename(dir: string, id: string, kind: string): string {
  if (!id || id.length > 200) throw new Error('invalid_session_id');
  return join(dir, 'session-models', createHash('sha256').update(id).digest('hex') + '.' + kind + '.json');
}
function read<T>(dir: string, id: string, kind: string): T | undefined {
  const file = filename(dir, id, kind);
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (value.sessionId !== id) throw new Error('session_model_identity_mismatch');
  return value;
}
function write(dir: string, id: string, kind: string, value: unknown): void {
  mkdirSync(join(dir, 'session-models'), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(filename(dir, id, kind), JSON.stringify(value, null, 2), { mode: 0o600 });
}
export const readSessionModel = (dir: string, id: string) => read<SessionModelRequest>(dir, id, 'desired');
export const desiredModelPath = (dir: string, id: string) => filename(dir, id, 'desired');
export const readSessionModelRuntime = (dir: string, id: string) => read<SessionModelRuntime>(dir, id, 'runtime');
/** 协同只保存原生线程引用和校验摘要，不落用户正文、仓库路径、规划和报告。 */
export interface PlanThreadPair {
  sessionId: string;
  execThreadId: string;
  planThreadId: string;
  scope: string;
  turnId: string;
  continuity: 'live' | 'handoff' | 'new';
}
export const readPlanThreadPair = (dir: string, id: string) => read<PlanThreadPair>(dir, id, 'plan-pair');
export const writePlanThreadPair = (dir: string, pair: PlanThreadPair) => write(dir, pair.sessionId, 'plan-pair', pair);

/** 按机器人、话题和执行线程分开保存。仅记录累计数和去重所需的原生线程标识。 */
export interface PlanUsage {
  sessionId: string;
  execThreadId: string;
  planThreadId: string;
  model: string;
  total: PricedTokens;
  current?: PricedTokens;
  incomplete: boolean;
  pending: boolean;
}
const usageKind = (app: string, exec: string) => 'plan-usage-' + createHash('sha256').update(JSON.stringify([app, exec])).digest('hex');
export function readPlanUsage(dir: string, id: string, app: string, exec: string) {
  const value = read<PlanUsage>(dir, id, usageKind(app, exec));
  if (value?.execThreadId === exec) return value;
}
export const writePlanUsage = (dir: string, app: string, usage: PlanUsage) =>
  write(dir, usage.sessionId, usageKind(app, usage.execThreadId), usage);

/** 仅记录旧运行器的接续命令已派发，不能替代 Codex 的模型回执。每个会话只留最后一次。 */
type ModelDispatch = Pick<SessionModelRuntime, 'sessionId' | 'pid' | 'threadId' | 'turnId'> & { revision: string };
export const readModelDispatch = (dir: string, id: string) => read<ModelDispatch>(dir, id, 'dispatch');
export function recordModelDispatch(dir: string, runtime: SessionModelRuntime, revision: string): void {
  const { sessionId, pid, threadId, turnId } = runtime;
  write(dir, sessionId, 'dispatch', { sessionId, pid, threadId, turnId, revision });
}
export function writeSessionModel(dir: string, sessionId: string, selection: ModelSelection): SessionModelRequest {
  const previous = readSessionModel(dir, sessionId);
  if (previous && previous.planExec === selection.planExec && previous.model === selection.model && previous.effort === selection.effort
    && previous.serviceTier === selection.serviceTier && previous.executor === selection.executor && previous.hookTrust === selection.hookTrust
    && previous.routingMode === selection.routingMode && previous.explicitAutoFallback === selection.explicitAutoFallback) return previous;
  const value = { ...selection, sessionId, revision: randomUUID(), updatedAt: new Date().toISOString() };
  write(dir, sessionId, 'desired', value);
  return value;
}
export function writeSessionModelRuntime(dir: string, value: Omit<SessionModelRuntime, 'updatedAt' | 'protocol'>): void {
  write(dir, value.sessionId, 'runtime', { ...value, protocol: 4, updatedAt: new Date().toISOString() });
}
export function modelRuntimeAlive(runtime?: SessionModelRuntime): boolean {
  if (!runtime || ![1, 2, 3, 4].includes(runtime.protocol) || !Number.isInteger(runtime.pid) || runtime.pid < 1) return false;
  try { process.kill(runtime.pid, 0); return true; } catch { return false; }
}
export function sessionModelStatus(dir: string, sessionId: string) {
  const desired = readSessionModel(dir, sessionId), runtime = readSessionModelRuntime(dir, sessionId);
  const alive = modelRuntimeAlive(runtime), accepted = alive && !!desired && runtime?.revision === desired.revision;
  return { desired: desired ?? null, runtime: runtime ?? null, runnerAlive: alive,
    status: !desired ? 'default' : !alive || (!!desired.executor && (runtime?.protocol ?? 0) < 2) || (desired.executor === 'traex' && (runtime?.protocol ?? 0) < 4) || (!!desired.hookTrust && (runtime?.protocol ?? 0) < 3) ? 'pending_runner_reload' : !accepted ? 'pending_next_turn'
      : runtime?.phase === 'completed' ? 'verified' : runtime?.phase === 'failed' ? 'failed' : 'accepted' };
}

export interface SessionExecutorState {
  sessionId: string;
  executor: ModelExecutor;
  threadId: string;
  handoff?: string;
  hookTrust?: 'always' | 'review';
  planThreads?: Array<{ threadId: string; executor: ModelExecutor }>;
}
export const readSessionExecutor = (dir: string, id: string) => read<SessionExecutorState>(dir, id, 'executor');
export function writeSessionExecutor(dir: string, value: SessionExecutorState): void {
  if (!isAgentPlanExecutor(value.executor)) {
    write(dir, value.sessionId, 'executor', value);
    return;
  }
  const prior = readSessionExecutor(dir, value.sessionId);
  const history = Array.isArray(prior?.planThreads) ? prior.planThreads : [];
  const refs = new Map<string, { threadId: string; executor: ModelExecutor }>();
  for (const ref of [...history, prior, value]) {
    if (ref && isAgentPlanExecutor(ref.executor) && /^[a-f0-9-]{36}$/i.test(ref.threadId)) {
      refs.set(ref.threadId, { threadId: ref.threadId, executor: ref.executor });
    }
  }
  write(dir, value.sessionId, 'executor', { ...value, planThreads: [...refs.values()] });
}

interface SuccessfulRoute { sessionId: string; threadId: string; executor: NonNullable<ModelSelection['executor']>; model: string; effort: string; usedAt?: number }
/** 绑定最后一次成功的路径和线程；运行器重载后仍可恢复原选择。 */
export function rememberSuccessfulRoute(dir: string, sessionId: string): void {
  const runtime = readSessionModelRuntime(dir, sessionId), selection = runtime?.selection;
  if (runtime?.phase !== 'completed' || !runtime.threadId || !selection?.executor) return;
  const next: SuccessfulRoute = { sessionId, threadId: runtime.threadId, executor: selection.executor, model: selection.model, effort: selection.effort,
    ...(isAgentPlanExecutor(selection.executor) || selection.executor === 'traex' ? { usedAt: Date.parse(runtime.updatedAt) } : {}) };
  const prior = read<SuccessfulRoute>(dir, sessionId, 'successful-route');
  if (prior?.threadId === next.threadId && prior.executor === next.executor && prior.model === next.model && prior.effort === next.effort && prior.usedAt === next.usedAt) return;
  write(dir, sessionId, 'successful-route', next);
}

/** 当前绑定变更以后，旧线程的成功回执不参与路由。 */
export function readSuccessfulRoute(dir: string, sessionId: string): SuccessfulRoute | undefined {
  const prior = read<SuccessfulRoute>(dir, sessionId, 'successful-route');
  const binding = readSessionExecutor(dir, sessionId);
  return prior && prior.executor === binding?.executor && prior.threadId === binding.threadId ? prior : undefined;
}

/** 最近一次成功使用的套餐路线。选过但未执行的配置不会覆盖它。 */
export function readLastUsedPlanModel(dir: string, sessionId: string) {
  try {
    const prior = read<SuccessfulRoute>(dir, sessionId, 'successful-route');
    const latest = readSessionModelRuntime(dir, sessionId);
    const selection = latest?.selection;
    const planExecutor = (executor?: NonNullable<ModelSelection['executor']>) =>
      isAgentPlanExecutor(executor) || executor === 'traex';
    const completed = latest?.phase === 'completed' && latest.threadId && selection && planExecutor(selection.executor)
      ? { sessionId, threadId: latest.threadId, executor: selection.executor, model: selection.model,
        effort: selection.effort, usedAt: Date.parse(latest.updatedAt) } : undefined;
    if (!prior || !planExecutor(prior.executor)) return completed;
    const usedAt = prior.usedAt ?? statSync(filename(dir, sessionId, 'successful-route')).mtimeMs;
    return completed && completed.usedAt >= usedAt ? completed : { ...prior, usedAt };
  } catch { return; }
}
