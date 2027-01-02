/** 通过本机 Ark Connector 使用 Codex。只有当前机器人显式绑定的席位可用，不修改全局提供方。 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { ArkProbeError, arkMenuNotice, cachedArkMenu, connectorFailure } from './ark-menu-health.js';
import { planDisplayFactor } from './bytecloud-agent-plan.js';
import { planner, worker } from './plan-exec-mode.js';
import { agentPlanLaunch, agentPlanProcessEnv } from './agent-plan-provider.js';
import type { AvailableSessionModel } from './session-model-selection.js';
import type { ModelSelection } from './session-model-store.js';

const names = new Map([
  ['gpt-6.2-astra', '6.2a'], ['gpt-6.2-sol', '6.2s'],
  ['kimi-k3.1-pro', 'Kimi K3.1 Pro'], ['glm-5.4', 'GLM 5.4'], ['deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'],
  ['ark-code-latest', 'Code Latest'], ['doubao-seed-2.2-turbo', '豆包 2.2 Turbo'], ['coze-2.2-turbo', 'Coze 2.2 Turbo'],
  ['doubao-seed-evolving', '豆包 Evolving'], ['doubao-seed-2.1-lite', '豆包 2.1 Lite'],
  ['gpt-6.1-sol', '6.1s'], ['gpt-6-astra', '6a'],
]);
const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const arkName = (id: string) => names.get(id.replace(/^ark:/, ''));
export const arkKey = (id: string) => 'ark:' + id;
/** 精简双入口的选项，保留历史模型识别和已运行会话的席位校验。 */
export const visibleArkModel = (id: string) => !/^(?:doubao-|coze-|ark-code-)/i.test(id);
export const arkHome = (app: string) => join(homedir(), '.botmux', 'providers', app, 'ark-codex');

interface Binding { appId: string; root: string; bin: string; endpoint: string; seatHash: string; models: string[] }
interface Row { id: string; selectable: boolean; retiring?: boolean; reasoningLevels: string[]; displayFactor?: unknown }

/** 私有绑定只保存目标与白名单。凭据仍由既有驱动在启动子进程时读取。 */
function binding(env: NodeJS.ProcessEnv): Binding | undefined {
  const id = env.BOTMUX_LARK_APP_ID;
  if (!id || !/^cli_[a-z0-9]+$/.test(id) || env.TRAEX_COMPANY_MENU_APP_ID !== id
    || env.ARK_AGENT_PLAN_ROOT || env.MIXED_MODEL_ROUTES_FILE || env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1') return;
  try {
    const file = join(arkHome(id), '..', 'ark-menu.json');
    const stat = lstatSync(file), home = lstatSync(arkHome(id));
    if (!stat.isFile() || stat.size > 8192 || !home.isDirectory()
      || [stat, home].some(s => s.uid !== process.getuid?.() || (s.mode & 0o077))) return;
    const b: Binding = JSON.parse(readFileSync(file, 'utf8'));
    if (b.appId === id && isAbsolute(b.root) && isAbsolute(b.bin) && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(b.endpoint)
      && Array.isArray(b.models) && /^[a-f0-9]{64}$/.test(b.seatHash)
      && (!env.ARK_AGENT_PLAN_BYTECLOUD_SEAT_HASH || env.ARK_AGENT_PLAN_BYTECLOUD_SEAT_HASH === b.seatHash)) return b;
  } catch { return; }
}

/** 不把自动路由或同名原生型号当成套餐型号。最高档只取当前目录真实声明的值。 */
export function arkChoices(rows: Row[], allowed: string[]): AvailableSessionModel[] {
  return [...names].flatMap(([model, label]) => {
    const row = rows.find(r => r.id === model && r.selectable && !r.retiring);
    if (!allowed.includes(model) || !Array.isArray(row?.reasoningLevels)) return [];
    const efforts = levels.filter(e => row.reasoningLevels.includes(e));
    if (!efforts.length) return [];
    return [{ model, id: arkKey(model), displayName: 'Cx Ark ' + label, executor: 'agent-plan-codex' as const, companyRoute: true,
      planFactor: planDisplayFactor(row.displayFactor),
      supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
      defaultReasoningEffort: efforts[efforts.length - 1], serviceTiers: [{ id: 'default' }] }];
  });
}

async function inspect(args: string[]) {
  // Connector 通过当前用户的服务总线查找代理。只给探测进程补齐这两项，模型和工具不继承。
  const env = { ...agentPlanProcessEnv(process.env), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS };
  const { stdout } = await promisify(execFile)('/usr/bin/ark-connector', [...args, '--json', '--no-input'],
    { timeout: 4500, env, maxBuffer: 1024 * 1024 }).catch(error => { throw connectorFailure(error); });
  const result = JSON.parse(stdout);
  if (result.ok === false) throw connectorFailure({ stdout });
  return result.data;
}

/** 限时并行核验席位、代理及目录。失败时不回显工具输出，也不切换扣费来源。 */
async function probe(b: Binding) {
  const [plan, proxy, rows] = await Promise.all([inspect(['plan', 'get']), inspect(['proxy', 'status']), inspect(['models', 'codex'])]);
  if (!plan.granted || plan.status !== 'Running' || !plan.seatId
    || createHash('sha256').update(String(plan.seatId)).digest('hex') !== b.seatHash
    || proxy.endpoint !== b.endpoint || [proxy.proxyState, proxy.authorizationState, proxy.keysState, proxy.healthState].some(s => s !== 'ready')) {
    throw new ArkProbeError('seat');
  }
  return arkChoices(rows, b.models);
}

export async function arkMenu(env: NodeJS.ProcessEnv) {
  const b = binding(env);
  if (!b) return [];
  return cachedArkMenu(b.appId, JSON.stringify(b), () => probe(b));
}

export function checkArkChoice(choice: ModelSelection, env: NodeJS.ProcessEnv) {
  validateChoice(choice, binding(env));
}

function validateChoice(choice: ModelSelection, b?: Binding) {
  if (!b?.models.includes(choice.model) || !names.has(choice.model) || choice.routingMode !== 'fixed'
    || choice.serviceTier === 'priority' || !levels.includes(choice.effort)) throw new Error('Ark 模型或档位不可用');
}

/** 两个档位必须来自同一次核验的目录。仅向协同层返回机器人与席位的组合摘要。 */
export async function verifyArkChoice(choice: ModelSelection, env = process.env) {
  const b = binding(env);
  if (!b) throw new Error('Ark 模型或档位不可用');
  if (choice.planExec && (choice.executor !== worker.executor || choice.model !== worker.model || choice.effort !== worker.effort)) {
    throw new Error('协同模型配置无效');
  }
  const choices = choice.planExec ? [planner, choice] : [choice];
  for (const selected of choices) validateChoice(selected, b);
  const menu = await cachedArkMenu(b.appId, JSON.stringify(b), () => probe(b));
  for (const selected of choices) {
    const row = menu.find(m => m.model === selected.model);
    if (!row?.supportedReasoningEfforts.some(e => e.reasoningEffort === selected.effort)) {
      throw new Error(arkMenuNotice(b.appId) ?? 'Ark 席位、代理或档位不可用');
    }
  }
  return createHash('sha256').update(JSON.stringify([b.appId, b.seatHash])).digest('hex');
}

export function arkMenuLaunch(env: NodeJS.ProcessEnv) {
  const b = binding(env);
  if (!b) throw new Error('ark_menu_binding_required');
  const launch = agentPlanLaunch('agent-plan-codex', { ...agentPlanProcessEnv(env), BOTMUX_LARK_APP_ID: b.appId,
    ARK_AGENT_PLAN_APP_ID: b.appId, ARK_AGENT_PLAN_CONNECTOR_ENDPOINT: b.endpoint, ARK_AGENT_PLAN_CODEX_BIN: b.bin, ARK_AGENT_PLAN_ROOT: b.root });
  return { ...launch, env: { ...launch.env, HOME: homedir(), CODEX_HOME: arkHome(b.appId) } };
}

/** 严格匹配完整短名，避免把讨论或带 Fast 的指令误选成其它账户。 */
export function arkCommand(text: string) {
  const match = /^(?:ark|方舟)\s*:?\s*(.+?)(?:\s+(xh|xhigh|max|high|medium|low|minimal|最高档?))?[!！.]?$/iu.exec(text.trim());
  if (!match) return;
  const normalize = (s: string) => s.toLowerCase().replace(/^gpt-?/, '').replace(/[\s_-]/g, '');
  const key = normalize(match[1]);
  for (const [model, label] of names) {
    const aliases = [label, model];
    if (/^(kimi|glm|deepseek)-/.test(model)) aliases.push(model.split('-')[0]);
    if (!aliases.some(alias => normalize(alias) === key)) continue;
    const effort = match[2]?.toLowerCase();
    return { executor: 'agent-plan-codex' as const, model, routingMode: 'fixed' as const, serviceTier: 'default' as const,
      effort: effort && !effort.startsWith('最高') ? effort === 'xh' ? 'xhigh' : effort : model.endsWith('-lite') ? 'high' : 'max' };
  }
}
