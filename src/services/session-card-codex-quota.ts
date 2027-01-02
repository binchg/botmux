// 即时卡共享机器人订阅额度快照，异步查询并复用原有卡片刷新队列。
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import type { Locale } from '../i18n/types.js';
import { expandHomePath } from '../utils/working-dir.js';
import { formatCodexCardQuota, readCodexQuota, type CodexQuotaWindow } from './codex-quota.js';
import { readOriginalCodexQuota } from './codex-original-daemon.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { getSession } from './session-store.js';
import { sessionModelStatus } from './session-model-store.js';
import { accountPrefix, dualAccount } from './company-traex.js';
import { planner } from './plan-exec-mode.js';
import { byteCloudPlanLines, readByteCloudPlan, seatModelFor } from './bytecloud-agent-plan.js';

const REFRESH_MS = 60_000;
const MAX_CARDS = 512;

/** 每个机器人的当前启动配置及最新额度查询结果。 */
interface QuotaSnapshot {
  codexBin?: string;
  cwd: string;
  env?: Record<string, string>;
  nextReadAt: number;
  windows: CodexQuotaWindow[];
  pending?: Promise<void>;
}

const botSnapshots = new Map<string, QuotaSnapshot>();
const nativeSnapshots = new Map<string, QuotaSnapshot>();
const cardLabels = new Map<string, string>();

function refreshQuota(snapshot: QuotaSnapshot, now: number, read: () => Promise<CodexQuotaWindow[]>): void {
  if (now < snapshot.nextReadAt) return;
  snapshot.nextReadAt = now + REFRESH_MS;
  snapshot.pending = new Promise<void>(resolve => setImmediate(resolve))
    .then(read).then(windows => { snapshot.windows = windows; }, () => { snapshot.windows = []; })
    .finally(() => { snapshot.pending = undefined; });
}

/** 仅观察已通过权限校验并发出的查询，不为补卡额外请求额度。 */
export function pendingCardQuota(appId: string) {
  return botSnapshots.get(appId)?.pending;
}

function quotaStatus(snapshot: QuotaSnapshot, locale: Locale, now: number) {
  const label = formatCodexCardQuota(snapshot.windows, locale, now);
  if (label) return { label };
  const pending = !!snapshot.pending;
  return { pending, label: locale === 'en'
    ? `Codex remaining quota · ${pending ? 'Reading' : 'Unavailable'}`
    : `Codex 剩余额度 · ${pending ? '读取中' : '暂不可用'}` };
}

function botQuota(appId: string, now: number): QuotaSnapshot {
  const { config: bot } = getBot(appId);
  const codexBin = bot.cliPathOverride;
  const cwd = expandHomePath(bot.workingDir ?? config.daemon.workingDir);
  const env = bot.env;
  let snapshot = botSnapshots.get(appId);
  if (!snapshot || snapshot.codexBin !== codexBin || snapshot.cwd !== cwd || snapshot.env !== env) {
    snapshot = { codexBin, cwd, env, nextReadAt: 0, windows: [] };
    botSnapshots.set(appId, snapshot);
  }
  refreshQuota(snapshot, now, () => readCodexQuota({ codexBin, cwd, env: { ...process.env, ...env } }));
  return snapshot;
}

export function prewarmSessionCardCodexQuota(dir: string, appId: string): void {
  const prefs = readSessionCardCustomization(dir, appId);
  if (!prefs.codexQuota || !prefs.codexQuotaAllSessions) return;
  const { config: bot } = getBot(appId);
  if (bot.cliId === 'codex-app' && !bot.wrapperCli && bot.env?.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX !== '1') botQuota(appId, Date.now());
}

/** External sessions query their own Codex library, independently of the bot's account. */
export function nativeSessionCardQuota(dir: string, appId: string, threadId: string, owner: string, codexHome: string,
  codexBin: string, cwd: string, locale: Locale, now = Date.now()): { label: string; pending?: boolean } | undefined {
  const prefs = readSessionCardCustomization(dir, appId);
  if (!prefs.codexQuota) return;
  if (!prefs.codexQuotaAllSessions && prefs.codexQuotaSessionOwners?.[threadId] !== owner
    && !getBot(appId).resolvedAllowedUsers.includes(owner)) return;
  const key = JSON.stringify([codexHome, codexBin]);
  let snapshot = nativeSnapshots.get(key);
  if (!snapshot) {
    snapshot = { codexBin, cwd, nextReadAt: 0, windows: [] };
    if (nativeSnapshots.size >= 32) nativeSnapshots.delete(nativeSnapshots.keys().next().value!);
    nativeSnapshots.set(key, snapshot);
  }
  refreshQuota(snapshot, now, async () => (await readOriginalCodexQuota(codexHome)) ??
    readCodexQuota({ codexBin, cwd, env: { ...process.env, CODEX_HOME: codexHome } }));
  return quotaStatus(snapshot, locale, now);
}

/** 当前活动轮的套餐倍率；移到即时卡第一行紧挨模型，不再混在额度行。 */
export function sessionCardCodexFactor(dir: string, id: string, now = Date.now()): string | undefined {
  const session = getSession(id), appId = session?.larkAppId;
  if (!appId) return;
  try {
    const bot = getBot(appId);
    const env = { ...process.env, ...bot.config.env, BOTMUX_LARK_APP_ID: appId };
    if (!dualAccount(env)) return;
    const { runtime, desired } = sessionModelStatus(dir, id);
    const selected = runtime?.phase === 'running' ? runtime.selection : desired ?? runtime?.selection;
    if (selected?.executor !== 'traex' && selected?.executor !== 'agent-plan-codex') return;
    const plan = readByteCloudPlan(appId, env, now, 'cached');
    const execution = seatModelFor(plan?.models, selected.model)?.factor;
    const planning = selected.planExec && seatModelFor(plan?.models, planner.model)?.factor;
    return selected.planExec ? (planning && execution ? planning + ' / ' + execution : undefined) : execution;
  } catch { return; }
}

/** 只有启用该能力的 Codex App 机器人和所属操作者会话才能显示机器人订阅额度。 */
function quotaLabel(dir: string, id: string, locale: Locale, now: number): string | undefined {
  const session = getSession(id);
  const appId = session?.larkAppId;
  if (!appId || session.status !== 'active' || session.adoptedFrom) return;
  const prefs = readSessionCardCustomization(dir, appId);
  if (!prefs.codexQuota) return;
  const owner = session.ownerOpenId;
  const explicitOwner = prefs.codexQuotaSessionOwners?.[session.sessionId];
  const bot = getBot(appId);
  const canDisplay = prefs.codexQuotaAllSessions === true
    || (!!owner && (bot.resolvedAllowedUsers.includes(owner) || explicitOwner === owner));
  if (bot.config.env?.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1' || bot.config.cliId !== 'codex-app' || (session.cliId ?? bot.config.cliId) !== 'codex-app'
    || bot.config.wrapperCli || session.wrapperCli || !canDisplay
    || (session.agentFrozen && session.cliPathOverride !== bot.config.cliPathOverride)) return;

  const env = { ...process.env, ...bot.config.env, BOTMUX_LARK_APP_ID: appId };
  const dual = dualAccount(env);
  if (dual) {
    const { runtime, desired } = sessionModelStatus(dir, id);
    const selected = runtime?.phase === 'running' ? runtime.selection : desired ?? runtime?.selection;
    if (selected?.executor === 'traex' || selected?.executor === 'agent-plan-codex') {
      const plan = readByteCloudPlan(appId, env, now);
      if (selected.executor === 'agent-plan-codex') return byteCloudPlanLines(plan, now, 'ark').headline;
      return byteCloudPlanLines(plan, now, 'tx').headline.replace(/^Tx/, accountPrefix(selected.executor));
    }
  }
  const snapshot = botQuota(appId, now);
  const label = prefs.codexQuotaAllSessions ? quotaStatus(snapshot, locale, now).label : formatCodexCardQuota(snapshot.windows, locale, now);
  if (!dual || !label) return label;
  return locale === 'en' ? 'Cx ' + label.replace(/^Codex /, '') : 'Cx' + label.replace(/^Codex 剩余额度 · /, '额度');
}

/** 记下本次渲染的额度行，以便后台只在内容变化后补刷。 */
export function sessionCardCodexQuota(dir: string, id: string, locale: Locale, card: string, now = Date.now()): string | undefined {
  const label = quotaLabel(dir, id, locale, now);
  const key = `${dir}:${id}:${card}`;
  if (label === undefined) cardLabels.delete(key);
  else {
    if (!cardLabels.has(key) && cardLabels.size >= MAX_CARDS) cardLabels.delete(cardLabels.keys().next().value!);
    cardLabels.set(key, label);
  }
  return label;
}

/** 冷启动时触发后台查询；仅额度行出现、变化或消失时需要 PATCH。 */
export function sessionCardCodexQuotaNeedsRefresh(dir: string, id: string, locale: Locale, card: string, now = Date.now()): boolean {
  return quotaLabel(dir, id, locale, now) !== cardLabels.get(`${dir}:${id}:${card}`);
}
