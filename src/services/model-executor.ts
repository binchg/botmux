/** 执行器的进程级隔离与模型目录；方舟配置只注入明确启用的机器人子进程。 */
import { isAbsolute } from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { AppServerClient } from './app-runner-client.js';
import { config } from '../config.js';
import { readSessionCardCustomization } from './session-card-customization.js';
import { agentPlanLaunch, agentPlanRoot, isAgentPlanExecutor } from './agent-plan-provider.js';
import { listCodexAppModels } from './codex-app-threads.js';
import { arkMenuLaunch } from './ark-codex-menu.js';
import { companyEnv, dualAccount, withCompanyChoices } from './company-traex.js';
import type { AvailableSessionModel } from './session-model-selection.js';

export type ModelExecutor = 'codex-app' | 'traex' | 'ark' | 'gateway' | 'agent-plan-codex' | 'deepseek-harness';

/** 方舟使用独立 CODEX_HOME；禁止复用默认目录或把凭据写进共享进程环境。 */
export function modelExecutorEnv(executor: ModelExecutor, env = process.env): NodeJS.ProcessEnv {
  if (executor === 'traex' && dualAccount(env)) return companyEnv(env);
  if (executor !== 'ark' && executor !== 'gateway') return env;
  const home = executor === 'ark' ? env.ARK_CODEX_HOME : env.GATEWAY_CODEX_HOME;
  if (!home || !isAbsolute(home) || !existsSync(home + '/config.toml')) throw new Error(`${executor}_isolated_config_required`);
  const target = realpathSync(home);
  const defaults = [env.CODEX_HOME, `${env.HOME ?? homedir()}/.codex`].filter((path): path is string => !!path);
  if (defaults.some(path => existsSync(path) && realpathSync(path) === target)) {
    throw new Error(`${executor}_global_config_forbidden`);
  }
  return { ...env, CODEX_HOME: home };
}

/** 仅返回已配置的方舟模型；目录不含密钥，也不把公共基础模型当作可调用接入点。 */
export function arkModels(env = process.env): AvailableSessionModel[] {
  return providerModels('ark', env);
}

/** 独立网关与直连分别读取目录，密钥配置不会随模型切换带到其它提供方。 */
export function providerModels(executor: 'ark' | 'gateway', env = process.env): AvailableSessionModel[] {
  modelExecutorEnv(executor, env);
  const file = executor === 'ark' ? env.ARK_MODELS_FILE : env.GATEWAY_MODELS_FILE;
  if (!file || !isAbsolute(file)) throw new Error(`${executor}_model_catalog_required`);
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => !row.model
    || !Array.isArray(row.supportedReasoningEfforts) || !row.supportedReasoningEfforts.length)) {
    throw new Error('invalid_ark_model_catalog');
  }
  return rows.map(row => ({ ...row, executor }));
}

/** 目录探测与实际运行复用同一环境，原生 Codex 和 TraeX 不继承方舟配置。 */
export async function executorModels(executor: ModelExecutor, cwd = process.cwd(), codexBin?: string,
  env = process.env, traexBin = env.TRAEX_APP_SERVER_BIN || 'traex'): Promise<AvailableSessionModel[]> {
  if (dualAccount(env)) {
    if (executor !== 'traex' && executor !== 'codex-app' && executor !== 'agent-plan-codex') throw new Error('unsupported_account');
    const personal = await listCodexAppModels({ cwd, codexBin }).catch(() => []);
    return withCompanyChoices(personal, { ...env, TRAEX_APP_SERVER_BIN: traexBin }, cwd);
  }
  if (isAgentPlanExecutor(executor)) throw new Error('agent_plan_routes_required');
  if (executor === 'codex-app' && (agentPlanRoot(env) || env.ARK_AGENT_PLAN_DENY_PERSONAL_CODEX === '1')) {
    throw new Error('agent_plan_personal_codex_forbidden');
  }
  if (executor === 'ark' || executor === 'gateway') return providerModels(executor, env);
  return listCodexAppModels({ cwd, codexBin: executor === 'traex' ? traexBin : codexBin });
}

/** 套餐执行器从独立入口启动，旧执行器继续使用其既有启动路径。 */
export function createModelAppClient(executor: ModelExecutor, cwd: string, codexBin: string, traexBin: string): AppServerClient {
  if (executor === 'traex' && dualAccount()) {
    return new AppServerClient(traexBin, cwd, modelExecutorEnv(executor),
      ['app-server', '--listen', 'stdio://', '-c', 'personality="pragmatic"', '-c', 'model_verbosity="low"']);
  }
  // 0.180.0 虽有协议定义，但默认没有开启同轮切换。仅对启用该菜单的原生子进程开启。
  if (executor === 'codex-app' && readSessionCardCustomization(config.session.dataDir, process.env.BOTMUX_LARK_APP_ID).codexModelMenu) {
    return new AppServerClient(codexBin, cwd, modelExecutorEnv(executor),
      ['app-server', '--listen', 'stdio://', '-c', 'features.step_model_switching=true']);
  }
  const plan = executor === 'agent-plan-codex' && dualAccount() ? arkMenuLaunch(process.env)
    : isAgentPlanExecutor(executor) ? agentPlanLaunch(executor) : undefined;
  return plan ? new AppServerClient(plan.bin, cwd, plan.env, plan.args, false)
    : new AppServerClient(executor === 'traex' ? traexBin : codexBin, cwd, modelExecutorEnv(executor));
}
