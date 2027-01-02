/** 按机器人的原生 Codex 或方舟套餐入口共享卡片模型目录，首卡不等待 app-server。 */
import { getBot } from '../bot-registry.js';
import { dualAccount, withCompanyChoices } from './company-traex.js';
import { arkMenuIssue } from './ark-menu-health.js';
import { config } from '../config.js';
import type { Session } from '../types.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { mixedModels, readMixedPolicy } from './mixed-model-policy.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';

interface Catalog {
  dual?: boolean;
  arkIssue?: ReturnType<typeof arkMenuIssue>;
  models: AvailableSessionModel[];
  defaults?: ModelSelection;
  mode: 'codex' | 'mixed';
  expires: number;
  pending?: Promise<void>;
}
interface MenuSource {
  env?: NodeJS.ProcessEnv;
  mode: 'codex' | 'mixed';
  bin?: string;
  models?: AvailableSessionModel[];
  defaults?: ModelSelection;
}

const catalogs = new Map<string, Catalog>();

/** 仅面向开启菜单的个人 Codex 或显式配置的方舟套餐机器人，排除同名企业路由和接管会话。 */
function menuSource(appId: string): MenuSource | undefined {
  if (!readSessionCardCustomization(config.session.dataDir, appId).codexModelMenu) return;
  const bot = getBot(appId).config;
  if (bot.cliId !== 'codex-app' || bot.wrapperCli) return;
  const env: NodeJS.ProcessEnv = { ...process.env, ...bot.env };
  let policy: ReturnType<typeof readMixedPolicy>;
  try { policy = readMixedPolicy(env); } catch { policy = undefined; }
  if (policy) {
    const models = mixedModels(policy);
    if (!models.length) return;
    const first = policy.routes.find(route => route.automatic !== false) ?? policy.routes[0];
    return { mode: 'mixed', models, defaults: { executor: first.executor, model: first.model,
      effort: first.effort, serviceTier: 'default' } };
  }
  if (env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1') return;
  return { mode: 'codex', bin: bot.cliPathOverride || 'codex', env: { ...env, BOTMUX_LARK_APP_ID: appId } };
}

/** 即时卡、最终回复和回调按同一会话身份及入口过滤。 */
export function codexMenuSession(session?: Session): session is Session & { larkAppId: string } {
  if (!session?.larkAppId || session.cliId !== 'codex-app' || session.status !== 'active'
      || session.wrapperCli || session.adoptedFrom || session.agentTeam?.role === 'worker') return false;
  try {
    const source = menuSource(session.larkAppId);
    if (!source) return false;
    if (getBot(session.larkAppId).config.noCardChats?.includes(session.chatId)) return false;
    if (source.mode === 'mixed') return true;
    return !session.cliPathOverride || session.cliPathOverride === source.bin;
  } catch { return false; }
}

/** 仅读取本机可用的两个版本系列，不折叠同一版本下的不同变体。 */
export function menuModels(models: AvailableSessionModel[]): AvailableSessionModel[] {
  return models.filter(m => m.companyRoute || ((!m.executor || m.executor === 'codex-app')
    && /^gpt-6\.[23](?:-|$)/.test(m.configName ?? m.model)));
}

/** 并发渲染只启动一次探测。失败限频重试，回调仍以真实模型能力为准。 */
export function cardModelCatalog(appId: string): Catalog | undefined {
  let source: MenuSource | undefined;
  try { source = menuSource(appId); } catch { return; }
  if (!source) return;
  if (source.mode === 'mixed') return { mode: 'mixed', models: source.models ?? [],
    defaults: source.defaults, expires: Date.now() + 60_000 };
  const key = JSON.stringify([appId, source.bin, source.env?.TRAEX_COMPANY_MENU_APP_ID]);
  const entry: Catalog = catalogs.get(key) ?? { mode: 'codex', dual: dualAccount(source.env), models: [], expires: 0 };
  catalogs.set(key, entry);
  if (entry.dual && entry.arkIssue !== arkMenuIssue(appId)) entry.expires = 0;
  if (!entry.pending && Date.now() >= entry.expires) {
    // 禁用菜单的机器人无需加载 CLI 注册表，也不应在卡片模块初始化时拉起探测。
    entry.pending = import('./codex-app-threads.js').then(api =>
      api.readCodexAppModelSetup({ codexBin: source!.bin, timeoutMs: 2500 })).then(async ({ models, defaults }) => {
      entry.models = menuModels(await withCompanyChoices(models, source!.env!));
      const active = entry.models.find(m => !m.companyRoute && (m.configName ?? m.model) === defaults.model);
      entry.defaults = active && { model: defaults.model!, effort: defaults.model_reasoning_effort ?? active.defaultReasoningEffort,
        serviceTier: defaults.service_tier ?? 'default', executor: 'codex-app' };
      entry.arkIssue = entry.dual ? arkMenuIssue(appId) : undefined;
      entry.expires = Date.now() + (entry.arkIssue ? 5_000 : 5 * 60_000);
    }).catch(() => { entry.expires = Date.now() + 60_000; })
      .finally(() => { entry.pending = undefined; });
  }
  return entry;
}
