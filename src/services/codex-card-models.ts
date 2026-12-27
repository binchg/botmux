/** 按机器人的原生 Codex 入口共享卡片模型目录，首卡不等待 app-server。 */
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import type { Session } from '../types.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { readMixedPolicy } from './mixed-model-policy.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';

interface Catalog {
  models: AvailableSessionModel[];
  defaults?: ModelSelection;
  expires: number;
  pending?: Promise<void>;
}

const catalogs = new Map<string, Catalog>();

/** 仅面向开启菜单的个人 Codex，排除同名企业路由和接管会话。 */
function launcher(appId: string) {
  if (!readSessionCardCustomization(config.session.dataDir, appId).codexModelMenu) return;
  const bot = getBot(appId).config;
  const env = { ...process.env, ...bot.env };
  if (bot.cliId !== 'codex-app' || bot.wrapperCli || env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1'
      || readMixedPolicy(env)) return;
  return bot.cliPathOverride || 'codex';
}

/** 即时卡、最终回复和回调按同一会话身份及启动器过滤。 */
export function codexMenuSession(session?: Session): session is Session & { larkAppId: string } {
  if (!session?.larkAppId || session.cliId !== 'codex-app' || session.status !== 'active'
      || session.wrapperCli || session.adoptedFrom || session.agentTeam?.role === 'worker') return false;
  try {
    const bin = launcher(session.larkAppId);
    if (bin && getBot(session.larkAppId).config.noCardChats?.includes(session.chatId)) return false;
    return !!bin && (!session.cliPathOverride || session.cliPathOverride === bin);
  } catch { return false; }
}

/** 仅读取本机可用的两个版本系列，不折叠同一版本下的不同变体。 */
export function menuModels(models: AvailableSessionModel[]): AvailableSessionModel[] {
  return models.filter(m => (!m.executor || m.executor === 'codex-app')
    && /^gpt-6\.[23](?:-|$)/.test(m.configName ?? m.model));
}

/** 并发渲染只启动一次探测。失败限频重试，回调仍以真实模型能力为准。 */
export function cardModelCatalog(appId: string): Catalog | undefined {
  let bin: string | undefined;
  try { bin = launcher(appId); } catch { return; }
  if (!bin) return;
  const key = JSON.stringify([appId, bin]);
  const entry: Catalog = catalogs.get(key) ?? { models: [], expires: 0 };
  catalogs.set(key, entry);
  if (!entry.pending && Date.now() >= entry.expires) {
    // 禁用菜单的机器人无需加载 CLI 注册表，也不应在卡片模块初始化时拉起探测。
    entry.pending = import('./codex-app-threads.js').then(api =>
      api.readCodexAppModelSetup({ codexBin: bin, timeoutMs: 2500 })).then(({ models, defaults }) => {
      entry.models = menuModels(models);
      const active = entry.models.find(m => (m.configName ?? m.model) === defaults.model);
      entry.defaults = active && { model: defaults.model!, effort: defaults.model_reasoning_effort ?? active.defaultReasoningEffort,
        serviceTier: defaults.service_tier ?? 'default', executor: 'codex-app' };
      entry.expires = Date.now() + 5 * 60_000;
    }).catch(() => { entry.expires = Date.now() + 60_000; })
      .finally(() => { entry.pending = undefined; });
  }
  return entry;
}
