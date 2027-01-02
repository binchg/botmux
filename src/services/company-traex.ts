/** 原生 Codex、Ark Codex 和 TraeX 手动选模。模型目录和凭据按机器人隔离，不参与自动降级。 */
import { readFileSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getBot, loadBotConfigs } from '../bot-registry.js';
import { agentPlanProcessEnv, executorLabel } from './agent-plan-provider.js';
import { arkMenu, arkName, checkArkChoice, visibleArkModel } from './ark-codex-menu.js';
import { readByteCloudPlan, seatModelFor, type SeatModel } from './bytecloud-agent-plan.js';
import { fetchTraexCatalog, type TraexCatalogModel } from './traex-model-catalog.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';
import { planExecKey, planExecLabel, planExecOption } from './plan-exec-mode.js';

export const nativeModels = ['gpt-6.2-sol', 'gpt-6.3-astra'];
const sol = 'gpt-6.2-sol';
const names = new Map([
  ['deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'],
  [sol, '6.2s'],
  ['kimi-k3.1-pro-ap', 'Kimi K3.1 Pro'],
  ['glm-5.4-ap', 'GLM 5.4'],
]);

/** 显式绑定当前 AppID，不能给只允许公司套餐的机器人打开个人入口。 */
export function dualAccount(env = process.env): boolean {
  return !!env.BOTMUX_LARK_APP_ID && env.TRAEX_COMPANY_MENU_APP_ID === env.BOTMUX_LARK_APP_ID
    && !env.MIXED_MODEL_ROUTES_FILE && !env.ARK_AGENT_PLAN_ROOT && env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX !== '1';
}

/** 只根据当前机器人自己的开关启用双账户卡片，避免继承进程中其它机器人的设置。 */
export function dualCardEnv(appId?: string) {
  if (!appId) return;
  try {
    const bot = getBot(appId).config;
    const env = { ...bot.env, BOTMUX_LARK_APP_ID: appId };
    if (bot.cliId === 'codex-app' && !bot.wrapperCli && dualAccount(env)) return env;
  } catch { return; }
}

/** 旧 worker 空闲重载时可能仍带着原环境。只回读同一机器人自己的菜单开关，绝不合并凭据。 */
export function restoreCompanyMenu(): void {
  const env = process.env, id = env.BOTMUX_LARK_APP_ID;
  if (!id || env.TRAEX_COMPANY_MENU_APP_ID || env.ARK_AGENT_PLAN_ROOT || env.MIXED_MODEL_ROUTES_FILE) return;
  try {
    const bot = loadBotConfigs().find(row => row.larkAppId === id);
    if (bot?.cliId === 'codex-app' && !bot.wrapperCli && dualAccount({ ...bot.env, BOTMUX_LARK_APP_ID: id })) {
      env.TRAEX_COMPANY_MENU_APP_ID = id;
    }
  } catch { /* 未配置或配置失效时保留原执行器。 */ }
}

/** 只给公司进程继承必要的基础环境和会话标识，避免个人 OpenAI 变量覆盖公司认证。 */
export function companyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = agentPlanProcessEnv(env);
  for (const key of ['BOTMUX', 'BOTMUX_LARK_APP_ID', 'BOTMUX_SESSION_ID', 'BOTMUX_BOT_INDEX', 'BOTMUX_CHAT_ID', 'BOTMUX_ROOT_MESSAGE_ID']) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}

/** 从实际目录取出允许的型号和档位。没有 max 的型号不伪造高档能力。 */
export function companyChoices(rows: TraexCatalogModel[]): AvailableSessionModel[] {
  return [...names.keys()].flatMap(id => {
    const row = rows.find(r => (r.configName ?? r.model) === id);
    if (!row) return [];
    const model = row.configName ?? row.model;
    if (!names.has(model) || row.internalQuotaApplies !== false || !row.efforts.includes('max')) return [];
    return [{ model, ...(model === sol ? { id: 'traex:' + sol } : {}), executor: 'traex' as const, companyRoute: true,
      displayName: shortModelName(model, 'traex'), defaultReasoningEffort: 'max',
      supportedReasoningEfforts: row.efforts.filter(e => e === 'max' || (model === sol && e === 'xhigh'))
        .map(reasoningEffort => ({ reasoningEffort })), serviceTiers: [{ id: 'default' }] }];
  });
}

/** TraeX 优先使用本席位目录。仅在 Connector 已按相同席位校验时，才用它补齐冷启动倍率。 */
export function traexPlanChoices(company: AvailableSessionModel[], seat?: Record<string, SeatModel>, ark: AvailableSessionModel[] = []) {
  const shared = Object.fromEntries(ark.map(row => [row.model, { factor: row.planFactor }]));
  return company.map(row => {
    if (!row.companyRoute || row.executor !== 'traex') return row;
    const planFactor = seatModelFor(seat, row.model)?.factor ?? seatModelFor(shared, row.model)?.factor;
    return planFactor ? { ...row, planFactor } : row;
  });
}

/** 个人入口保留原能力。公司目录探测失败只隐藏企业选项，不替用户改选另一账户。 */
export async function withCompanyChoices(models: AvailableSessionModel[], env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  if (!dualAccount(env)) return models;
  const app = env.BOTMUX_LARK_APP_ID!;
  const sharedSeat = env.ARK_AGENT_PLAN_BYTECLOUD_APP_ID === app && /^[a-f0-9]{64}$/.test(env.ARK_AGENT_PLAN_BYTECLOUD_SEAT_HASH ?? '');
  const [ark, company] = await Promise.all([arkMenu(env),
    fetchTraexCatalog(env.TRAEX_APP_SERVER_BIN, cwd, companyEnv(env)).then(companyChoices, () => [])]);
  const native = models.filter(m => nativeModels.includes(m.configName ?? m.model));
  const tx = sharedSeat ? traexPlanChoices(company, readByteCloudPlan(app, env, Date.now(), 'cached')?.models, ark) : company;
  return [...ark.filter(m => visibleArkModel(m.model)), ...planExecOption(ark),
    ...native.map(m => ({ ...m, executor: 'codex-app' as const, id: m.configName ?? m.model,
    displayName: shortModelName(m.configName ?? m.model, 'codex-app'),
    defaultReasoningEffort: m.supportedReasoningEfforts.some(e => e.reasoningEffort === 'xhigh') ? 'xhigh' : m.defaultReasoningEffort })), ...tx];
}

/** 运行前再次核验执行器、模型和速度。拒绝非本套餐型号以及跨账户自动接续。 */
export function checkAccountChoice(choice?: ModelSelection, env = process.env) {
  if (!dualAccount(env) || !choice) return;
  if (choice.executor === 'agent-plan-codex') return checkArkChoice(choice, env);
  if (choice.executor === 'traex') {
    if (!names.has(choice.model) || !(choice.effort === 'max' || (choice.model === sol && choice.effort === 'xhigh'))
      || choice.serviceTier === 'priority' || choice.routingMode !== 'fixed') throw new Error('模型或推理档位不可用');
  } else if ((choice.executor && choice.executor !== 'codex-app') || (names.has(choice.model) && choice.model !== sol)) {
    throw new Error('模型与账户不匹配');
  }
}

/** 仅加载机器人专属、用户私有的工作偏好。禁止自动转发个人记忆库、聊天记录和认证配置。 */
export function companyInstructions(env = process.env): string {
  if (!dualAccount(env) || !/^cli_[a-z0-9]+$/.test(env.BOTMUX_LARK_APP_ID!)) return '';
  const file = join(homedir(), '.botmux', 'providers', env.BOTMUX_LARK_APP_ID!, 'work-preferences.md');
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) return '';
    return readFileSync(file, 'utf8').trim();
  } catch { return ''; }
}

/** 启动和切回公司线程时都应用同一份显式工作偏好，原生 Codex 仍读原配置。 */
export function runnerInstructions(base: string, executor: ModelSelection['executor']) {
  const identity = `Botmux executor: ${executorLabel(executor)}`;
  return [identity, base, (executor === 'traex' || executor === 'agent-plan-codex') && companyInstructions()].filter(Boolean).join('\n\n');
}

/** 老线程可能保留切换前的说明。只附上本次 turn/start 的路由参数，不读取期望值和账户信息。 */
export function turnRouteHint(executor: ModelSelection['executor'], model?: string, effort?: string): string {
  if (!dualAccount() || (executor !== 'traex' && executor !== 'codex-app' && executor !== 'agent-plan-codex')) return '';
  const fields = [`executor=${executorLabel(executor)}`];
  if (model && /^[\w.-]{1,120}$/.test(model)) fields.push(`model=${model}`);
  if (effort && /^[a-z]{1,15}$/.test(effort)) fields.push(`effort=${effort}`);
  return `<botmux_runtime>本轮 ${fields.join(' ')}。app-server 仅为协议，额度需单独核实。</botmux_runtime>\n`;
}

/** 只有在双入口中才用执行器和套餐组合区分同名型号。 */
export function accountPrefix(executor?: string) {
  return executor === 'agent-plan-codex' ? 'Cx Ark' : executor === 'traex' ? 'Tx' : 'Cx';
}

export function nativeModelName(id: string) {
  return id.replace(/^gpt-/, 'Codex ').replace(/-(astra|sol)$/, (_, variant: string) =>
    ' ' + variant[0].toUpperCase() + variant.slice(1));
}

/** 回调保留真实选项键，已确认的执行器优先于同名型号。 */
export function shortModelName(id: string, executor?: string, separator = ' '): string {
  if (id === planExecKey) return planExecLabel;
  const key = id.toLowerCase().replace(/^(?:traex|ark):/, '');
  const route = executor ?? (id.startsWith('ark:') ? 'agent-plan-codex'
    : id.startsWith('traex:') || (key !== sol && names.has(key)) ? 'traex' : 'codex-app');
  const model = route === 'agent-plan-codex' ? arkName(key)
    : key === 'gpt-6.3-astra' ? '6.3a' : names.get(key) ?? names.get(key + '-ap');
  return accountPrefix(route) + separator + (model ?? key.replace(/[^\w.-]/g, ''));
}

/** 同名 Sol 用界面专属键区分，写入运行器时仍用上游原始型号。 */
export function optionKey(model: AvailableSessionModel): string {
  return (model.companyRoute ? model.id : undefined) ?? model.configName ?? model.model;
}

export function accountOption(models: AvailableSessionModel[], key: string) {
  if (!models.some(m => m.companyRoute)) return key;
  const factor = models.find(m => m.companyRoute && optionKey(m) === key)?.planFactor;
  return shortModelName(key) + (factor ? ' ' + factor : '');
}

/** 必须按真实执行器和原始型号匹配，避免同名 Codex 显示套餐倍率。 */
export function accountFactor(selection: ModelSelection, models?: AvailableSessionModel[]) {
  if (selection.executor !== 'traex' && selection.executor !== 'agent-plan-codex') return;
  return models?.find(row => row.companyRoute && row.executor === selection.executor
    && row.model.toLowerCase() === selection.model.toLowerCase())?.planFactor;
}

/** 确认页和目录页不向没有速度档位的模型展示 Fast。 */
export function selectionSummary(selection: ModelSelection) {
  if (selection.planExec) return planExecLabel;
  const name = shortModelName(selection.model, selection.executor);
  const tier = selection.executor === 'traex' || selection.executor === 'agent-plan-codex' ? '' : ' · Fast ' + (selection.serviceTier === 'priority' ? 'ON' : 'OFF');
  return name + ' · ' + selection.effort + tier;
}

/** 状态行和回复页脚共用短名，保留同名型号的执行器区别。菜单值与真实请求使用原始 ID。 */
export function compactAccountModel(selection: ModelSelection, footer = false, models?: AvailableSessionModel[]): string {
  if (selection.planExec) return planExecLabel;
  const ark = selection.executor === 'agent-plan-codex';
  const tx = selection.executor === 'traex';
  const arkDeepSeek = ark && selection.model.toLowerCase().replace(/^ark:/, '') === 'deepseek-v4.1-flash-1214';
  const levels: Record<string, string> = { xhigh: 'XH', high: 'H', medium: 'M', low: 'L', max: 'Max', ultra: 'U' };
  const level = levels[selection.effort] ?? selection.effort.replace(/[^a-z]/gi, '');
  const fast = selection.serviceTier === 'priority' ? '√' : selection.serviceTier === 'default' ? '×' : '?';
  const name = arkDeepSeek && footer
    ? accountPrefix(selection.executor) + ' DS4.1'
    : shortModelName(selection.model, selection.executor ?? 'codex-app', footer ? ' ' : ' · ');
  const factor = footer && !arkDeepSeek && accountFactor(selection, models);
  return name + (level ? ' ' + level : '') + (tx || ark ? '' : ' F' + fast)
    + (factor ? ' ' + factor : '');
}
