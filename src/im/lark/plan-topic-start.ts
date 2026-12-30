/** 套餐新话题的模型默认值、一次性启动和可恢复的确认时限。 */
import { config } from '../../config.js';
import { effectiveDefaultWorkingDir, findOncallChat, getBot } from '../../bot-registry.js';
import { stableAgentPlanRoot } from '../../services/agent-plan-provider.js';
import { mixedRouteEfforts, mixedRouteId, readMixedPolicy, retainedPlanRoute, type MixedPolicy } from '../../services/mixed-model-policy.js';
import { readLastUsedPlanModel, readSessionModel, writeSessionModel } from '../../services/session-model-store.js';
import { listSessions } from '../../services/session-store.js';
import { sessionAnchorId, sessionKey, type DaemonSession } from '../../core/types.js';
import { getActiveSessionsRegistry } from '../../core/worker-pool.js';
import { validateWorkingDir } from '../../core/working-dir.js';
import { logger } from '../../utils/logger.js';
import { commitRepoSelection } from './card-action-repo-selection.js';
import { updateMessage } from './client.js';

const timers = new WeakMap<DaemonSession, ReturnType<typeof setTimeout>>();

export function planTopicPolicy(ds: DaemonSession): MixedPolicy | undefined {
  const cfg = getBot(ds.larkAppId).config;
  if (!cfg.requireWorkingDirSelection) return;
  const env = { ...cfg.env, BOTMUX_LARK_APP_ID: ds.larkAppId };
  if (stableAgentPlanRoot(env)) return readMixedPolicy(env);
}

function previousRoute(ds: DaemonSession, policy: MixedPolicy) {
  const owner = ds.session.ownerOpenId ?? ds.ownerOpenId;
  if (!owner) return;
  return listSessions().filter(row => row.larkAppId === ds.larkAppId && row.ownerOpenId === owner
      && row.sessionId !== ds.session.sessionId && !row.adoptedFrom)
    .flatMap(row => {
      const receipt = readLastUsedPlanModel(config.session.dataDir, row.sessionId);
      return receipt && Number.isFinite(receipt.usedAt) ? [receipt] : [];
    })
    .sort((a, b) => b.usedAt - a.usedAt)
    .map(row => policy.routes.find(route => route.executor === row.executor && route.model === row.model))
    .find(Boolean);
}

export function preparePlanTopic(ds: DaemonSession, policy: MixedPolicy) {
  const pending = ds.session.pendingRepoSelection;
  if (pending?.planStart) return;
  // 仅新话题采用机器人显式指定的套餐默认项。未配置或型号下架时保留原有最近使用逻辑。
  const preferredModel = getBot(ds.larkAppId).config.env?.ARK_AGENT_PLAN_DEFAULT_MODEL;
  const pinned = policy.routes.find(row => row.model === preferredModel && row.automatic !== false);
  const recent = pinned ? undefined : previousRoute(ds, policy);
  const route = pinned ?? recent ?? retainedPlanRoute(policy);
  if (!route) throw new Error('没有可用于新话题的套餐模型');
  const preferred = ds.workingDir ?? findOncallChat(ds.larkAppId, ds.chatId)?.workingDir ?? effectiveDefaultWorkingDir(getBot(ds.larkAppId).config);
  // 带目录参数的 /repo 必须让用户完成目录选择，不能在默认目录中开始。
  const directory = preferred && !/^\/repo\s+\S/u.test(ds.session.title ?? '') ? validateWorkingDir(preferred) : undefined;
  writeSessionModel(config.session.dataDir, ds.session.sessionId, { executor: route.executor, model: route.model,
    effort: route.effort, routingMode: 'fixed', serviceTier: 'default' });
  ds.session.pendingRepoSelection = { ...pending, planStart: { routeId: mixedRouteId(route), effort: route.effort, recent: !!recent,
    workingDir: directory?.ok ? directory.resolvedPath : undefined } };
}

const plain = (content: string) => ({ tag: 'plain_text', content });
function card(title: string, elements: unknown[], template = 'blue') {
  return { config: { wide_screen_mode: true }, header: { template, title: plain(title) }, elements };
}

export function renderPlanTopicCard(ds: DaemonSession, rootId: string, policy: MixedPolicy) {
  const pending = ds.session.pendingRepoSelection?.planStart;
  const chosen = !pending?.workingDir ? readSessionModel(config.session.dataDir, ds.session.sessionId) : undefined;
  const selectedId = chosen?.executor ? mixedRouteId({ executor: chosen.executor, model: chosen.model }) : pending?.routeId;
  const selected = policy.routes.find(route => mixedRouteId(route) === selectedId);
  const selectedEffort = chosen?.effort ?? pending?.effort ?? selected?.effort;
  const base = { root_id: rootId, session_id: ds.session.sessionId, cli_id: 'codex-app' };
  const label = (route: MixedPolicy['routes'][number]) => route.displayName ?? route.model;
  const quick = { ...base, action: 'new_session_quick_start' };
  const ready = !!pending?.workingDir && !!selected;
  return card('新话题 · 选择模型', [
    { tag: 'div', text: plain(selected ? `${chosen && (selectedId !== pending?.routeId || selectedEffort !== pending?.effort) ? '当前选择' : pending?.recent ? '最近使用' : '套餐默认'} · ${label(selected)} · ${selectedEffort}` : '请从当前套餐选择可用模型') },
    { tag: 'div', text: plain(ready ? '可选任一模型的推理档位直接开始。1 分钟后按当前默认选项开始。' : '请确认模型和推理档位，再选择可用的工作目录。') },
    { tag: 'action', actions: [{ tag: 'button', type: 'primary', text: plain(ready ? `用 ${label(selected!)} · ${selectedEffort} 开始` : '确认模型并选择目录'),
      value: ready ? quick : { ...base, action: 'new_session_model_next' } }] },
    ...policy.routes.flatMap(route => {
      const id = mixedRouteId(route);
      return [{ tag: 'div', text: plain(`${label(route)} · 默认 ${route.effort}`) },
        { tag: 'action', actions: [{ tag: 'select_static', placeholder: plain(ready ? '选择推理档位并开始' : '选择推理档位'),
          options: mixedRouteEfforts(route).map(effort => ({ text: plain(effort === route.effort ? `${effort}（默认）` : effort), value: effort })),
          value: ready ? { ...quick, route_id: id } : { ...base, action: 'new_session_model_set', field: 'effort', route_id: id } }] }];
    }),
  ]);
}

export async function startPlanTopic(ds: DaemonSession, activeSessions: Map<string, DaemonSession>, option?: string, explicitEffort?: string) {
  const state = ds.session.pendingRepoSelection;
  const setup = state?.planStart;
  const rootId = sessionAnchorId(ds);
  if (!setup || !ds.pendingRepo || state.modelConfirmed || ds.session.status !== 'active' || ds.worker
    || activeSessions.get(sessionKey(rootId, ds.larkAppId)) !== ds) return;
  const automatic = !!setup.deadline && Date.now() >= setup.deadline;
  const policy = planTopicPolicy(ds);
  const route = policy?.routes.find(item => mixedRouteId(item) === (automatic ? setup.routeId : option ?? setup.routeId));
  if (!route) throw new Error('该套餐模型当前不可用，请重新选择');
  const effort = automatic || !option ? setup.effort ?? route.effort : explicitEffort ?? route.effort;
  if (!mixedRouteEfforts(route).includes(effort)) throw new Error('该推理档位不可用，请重新选择');
  const directory = setup.workingDir ? validateWorkingDir(setup.workingDir) : undefined;
  if (!directory?.ok) throw new Error('工作目录不可用，请重新选择目录');

  // 手动和定时共用一个同步认领点，模型落盘之后才提交首轮启动。
  writeSessionModel(config.session.dataDir, ds.session.sessionId, { executor: route.executor, model: route.model,
    effort, serviceTier: 'default', routingMode: 'fixed' });
  state.modelConfirmed = true;
  state.modelSetupPending = false;
  const timer = timers.get(ds);
  if (timer) clearTimeout(timer);
  timers.delete(ds);
  await commitRepoSelection({ ds, rootId, larkAppId: ds.larkAppId, activeSessions, sessionReply: async () => '' },
    directory.resolvedPath, directory.resolvedPath, { suppressConfirmReply: true });
  if (activeSessions.get(sessionKey(rootId, ds.larkAppId)) !== ds || ds.session.status !== 'active') return;
  return card(automatic ? '已按默认模型开始' : '已确认模型并开始',
    [{ tag: 'div', text: plain(`${route.displayName ?? route.model} · ${effort}`) }], 'green');
}

export function armPlanTopicStart(ds: DaemonSession): void {
  const setup = ds.session.pendingRepoSelection?.planStart;
  const messageId = ds.repoCardMessageId;
  if (!setup?.deadline || !setup.workingDir || !messageId || timers.has(ds) || ds.session.pendingRepoSelection?.modelConfirmed) return;
  const timer = setTimeout(async () => {
    timers.delete(ds);
    const active = getActiveSessionsRegistry();
    if (!active) return;
    try {
      const receipt = await startPlanTopic(ds, active);
      if (receipt) await updateMessage(ds.larkAppId, ds.repoCardMessageId ?? messageId, JSON.stringify(receipt));
    } catch (error) {
      logger.warn(`[plan-topic-start] ${ds.session.sessionId}: ${(error as Error).message}`);
      if (!ds.pendingRepo || active.get(sessionKey(sessionAnchorId(ds), ds.larkAppId)) !== ds) return;
      const retry = { action: 'new_session_model_retry', root_id: sessionAnchorId(ds), session_id: ds.session.sessionId, cli_id: 'codex-app' };
      await updateMessage(ds.larkAppId, ds.repoCardMessageId ?? messageId, JSON.stringify(card('会话尚未开始', [
        { tag: 'action', actions: [{ tag: 'button', type: 'primary', text: plain('重新选择模型与目录'), value: retry }] },
      ], 'orange'))).catch(() => {});
    }
  }, Math.max(0, setup.deadline - Date.now()));
  timer.unref();
  timers.set(ds, timer);
}
