/** 机器人隔离的 Agent Plan 快照；目录后台读取，卡片同步复用，沿用原补刷队列。 */
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { expandHomePath } from '../utils/working-dir.js';
import { getSession } from './session-store.js';
import { sessionModelStatus } from './session-model-store.js';
import { readMixedPolicy } from './mixed-model-policy.js';
import { MixedModelRouter } from './mixed-model-router.js';
import { readTraexAdaptivePolicy } from './traex-adaptive-model.js';
import { fetchTraexCatalog, type TraexCatalogModel } from './traex-model-catalog.js';
import { agentPlanModels, agentPlanRouteKey } from './agent-plan-models.js';
import { agentPlanBillingLines, readAgentPlanBill, readAgentPlanSettings } from './agent-plan-billing.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { readCodexSessionStatistics } from './codex-session-statistics.js';

interface CatalogSnapshot {
  source: string;
  models: TraexCatalogModel[];
  nextAt: number;
  updatedAt?: number;
  pending?: boolean;
  failed?: boolean;
}
const catalogs = new Map<string, CatalogSnapshot>();
const cardSignatures = new Map<string, string>();
const tokens = new Map<string, { nextAt: number; label: string }>();

/** 每个账号配置最多每分钟查一次；请求失败保留旧值并明确标旧，不能冒充实时值。 */
function catalogFor(appId: string, dir: string, cwd: string, env: NodeJS.ProcessEnv, now: number): CatalogSnapshot {
  const key = `${dir}:${appId}`, bin = env.TRAEX_APP_SERVER_BIN || 'traex';
  const source = JSON.stringify([bin, cwd, env]);
  let snapshot = catalogs.get(key);
  if (!snapshot || snapshot.source !== source) {
    snapshot = { source, models: [], nextAt: 0 };
    if (catalogs.size >= 32) catalogs.delete(catalogs.keys().next().value!);
    catalogs.set(key, snapshot);
  }
  if (!snapshot.pending && now >= snapshot.nextAt) {
    snapshot.pending = true;
    snapshot.nextAt = now + 60_000;
    const target = snapshot;
    void fetchTraexCatalog(bin, cwd, env).then(models => {
      target.models = models; target.updatedAt = Date.now(); target.failed = false;
    }, () => { target.failed = true; }).finally(() => { target.pending = false; });
  }
  return snapshot;
}

/** 当前原生线程的真实累计量；缓存属于输入，不在总量中重复相加。 */
function tokenLine(id: string, now: number): string {
  const session = getSession(id), state = sessionModelStatus(config.session.dataDir, id);
  const thread = state.runtime?.threadId ?? session?.cliSessionId;
  const key = `${config.session.dataDir}:${id}:${state.runtime?.selection?.executor}:${thread}`;
  const cached = tokens.get(key);
  if (cached && now < cached.nextAt) return cached.label;
  const path = resolveSessionTranscriptPath({ cliId: state.runtime?.selection?.executor === 'traex' ? 'traex' : 'codex',
    sessionId: id, cliSessionId: thread, cwd: session?.workingDir, fresh: true });
  const stats = path ? readCodexSessionStatistics(path.path, now) : undefined;
  const count = (value?: number) => value === undefined ? '—' : value.toLocaleString('en-US');
  const label = stats ? `当前线程 Token · 输入 ${count(stats.inputTokens)} · 输出 ${count(stats.outputTokens)} · 缓存 ${count(stats.cachedTokens)}（含于输入）`
    : '当前线程 Token · 暂未读取到用量';
  if (tokens.size >= 512) tokens.delete(tokens.keys().next().value!);
  tokens.set(key, { nextAt: now + (stats ? 60_000 : 15_000), label });
  return label;
}

/** 会话和机器人都必须匹配；不替代理由不明的第三方接管会话展示账号信息。 */
export function sessionAgentPlanView(dir: string, id: string, now = Date.now()) {
  const session = getSession(id), appId = session?.larkAppId;
  if (!session || !appId || session.status !== 'active' || session.adoptedFrom) return;
  const settings = readAgentPlanSettings(dir, appId);
  if (!settings) return;
  const bot = getBot(appId).config;
  if ((session.cliId ?? bot.cliId) !== 'codex-app' || session.wrapperCli || bot.wrapperCli) return;
  const env = { ...process.env, ...bot.env }, cwd = expandHomePath(bot.workingDir ?? config.daemon.workingDir);
  const snapshot = catalogFor(appId, dir, cwd, env, now), state = sessionModelStatus(dir, id);
  const policy = readMixedPolicy(env), health = policy && env.MIXED_MODEL_HEALTH_FILE
    ? new MixedModelRouter(policy, env.MIXED_MODEL_HEALTH_FILE).read() : {};
  const adaptive = readTraexAdaptivePolicy(env, true);
  const pending = ['selecting', 'waiting'].includes(state.runtime?.routing?.state ?? '');
  const current = pending ? undefined : state.runtime?.selection;
  const choices = agentPlanModels(snapshot.models, policy, health, adaptive?.models ?? [], current, now);
  const fresh = !snapshot.failed && snapshot.updatedAt !== undefined && now - snapshot.updatedAt < 120_000;
  const currentId = current ? agentPlanRouteKey(current) : '';
  const routing = state.runtime?.routing;
  const queued = state.runnerAlive && state.runtime?.phase === 'running' && routing?.state === 'queued';
  return { appId, rootId: session.rootMessageId, settings, ...choices, fresh,
    billing: agentPlanBillingLines(settings, readAgentPlanBill(dir, appId, now)), tokens: tokenLine(id, now),
    currentId, current: choices.rows.find(row => row.id === currentId),
    adaptive: (state.desired ?? current)?.routingMode === 'adaptive',
    canAutomate: !!policy || !!adaptive,
    queue: queued ? `本轮排队${routing.position === undefined ? '（位置未提供）' : `第 ${routing.position} 位`}` : '本轮无排队回执',
    catalogLabel: snapshot.updatedAt ? `目录 ${new Date(snapshot.updatedAt).toISOString().slice(11, 16)} UTC${fresh ? '' : ' · 旧快照，暂不可切换'}`
      : snapshot.pending ? '目录读取中' : '目录暂不可用',
  };
}
export type SessionAgentPlanView = NonNullable<ReturnType<typeof sessionAgentPlanView>>;

/** 记录本次出卡快照，只有可见内容变化才触发后台补刷。 */
export function rememberAgentPlanCard(dir: string, id: string, card: string, view?: SessionAgentPlanView): void {
  const key = `${dir}:${id}:${card}`;
  if (cardSignatures.size >= 512) cardSignatures.delete(cardSignatures.keys().next().value!);
  cardSignatures.set(key, JSON.stringify(view) ?? '');
}

/** 与模型、Token、额度补刷共用串行 PATCH，不新建定时器或替换卡片身份。 */
export function sessionAgentPlanNeedsRefresh(dir: string, id: string, card: string, now = Date.now()): boolean {
  try {
    const next = JSON.stringify(sessionAgentPlanView(dir, id, now)) ?? '';
    return next !== (cardSignatures.get(`${dir}:${id}:${card}`) ?? '');
  } catch { return false; }
}
