/** 方舟 Agent Plan 专属执行器。配置和凭据只进入指定机器人的对应子进程。 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ModelExecutor } from './model-executor.js';

export const agentPlanExecutors = ['agent-plan-codex', 'deepseek-harness'] as const;
type PlanExecutor = typeof agentPlanExecutors[number];
/** 套餐路线可用的执行器；TraeX 直接复用本机 CLI，不进入隔离目录。 */
export const agentPlanRouteExecutors = [...agentPlanExecutors, 'traex'] as const;
export type PlanRouteExecutor = typeof agentPlanRouteExecutors[number];
export const agentPlanProviderId = 'ark-agent-plan';
const baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3';

export function isAgentPlanExecutor(executor?: ModelExecutor): executor is PlanExecutor {
  return executor === 'agent-plan-codex' || executor === 'deepseek-harness';
}

export function isAgentPlanRouteExecutor(executor?: ModelExecutor): executor is PlanRouteExecutor {
  return isAgentPlanExecutor(executor) || executor === 'traex';
}

export function agentPlanRoot(env = process.env): string | undefined {
  const root = env.ARK_AGENT_PLAN_ROOT;
  if (!root) return;
  if (!isAbsolute(root) || !/^cli_[a-z0-9]+$/.test(env.ARK_AGENT_PLAN_APP_ID ?? '')
    || env.BOTMUX_LARK_APP_ID && env.BOTMUX_LARK_APP_ID !== env.ARK_AGENT_PLAN_APP_ID) {
    throw new Error('agent_plan_bot_scope_mismatch');
  }
  return root;
}

/** 仅选定的套餐机器人启用保留模型和轻量上下文。 */
export function stableAgentPlanRoot(env = process.env): string | undefined {
  return env.ARK_AGENT_PLAN_STICK_TO_MODEL === '1' ? agentPlanRoot(env) : undefined;
}

export function executorLabel(executor?: ModelExecutor): string {
  switch (executor) {
    case 'agent-plan-codex': return 'Codex（方舟套餐）';
    case 'deepseek-harness': return 'DeepSeek Harness';
    case 'ark': return '方舟';
    case 'gateway': return '网关';
    case 'traex': return 'TraeX';
    default: return 'Codex';
  }
}

/** 子进程仅继承基础运行环境。个人登录、代理模型配置与 PM2 IPC 不进入套餐进程。 */
export function agentPlanProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => /^(PATH|HOME|USER|SHELL|LANG|LC_[A-Z_]+|TZ|TERM|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy)$/i.test(key)));
}

export function agentPlanKey(root: string, name = 'api-key'): string {
  const file = join(root, name);
  if (!existsSync(file)) throw new Error('agent_plan_key_required');
  const stat = statSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) || realpathSync(file) !== join(realpathSync(root), name)) {
    throw new Error('agent_plan_key_file_must_be_private');
  }
  const key = readFileSync(file, 'utf8').trim();
  if (!/^[\w.-]{16,512}$/.test(key)) throw new Error('agent_plan_key_invalid');
  return key;
}

export const agentPlanShell = { inherit: 'all', exclude: ['BOTMUX_ARK_PLAN_KEY'] };

export function agentPlanLaunch(executor: PlanExecutor, env = process.env): { bin: string; args: string[]; env: NodeJS.ProcessEnv } {
  const root = agentPlanRoot(env);
  if (!root) throw new Error('agent_plan_isolated_root_required');
  const connector = env.ARK_AGENT_PLAN_CONNECTOR_ENDPOINT;
  if (connector && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(connector)) throw new Error('agent_plan_connector_must_be_loopback');
  const key = agentPlanKey(root, connector ? executor === 'agent-plan-codex' ? 'connector-codex.key' : 'connector-deepseek.key' : 'api-key');
  const bypass = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  // 只共享明确的 KMP 效率开关文件，执行器的 HOME 和模型认证仍指向公司目录。
  const efficiency = join(homedir(), '.config', 'kmp-cli', 'efficiency.json');
  const childEnv = { ...agentPlanProcessEnv(env), HOME: root,
    ...(env.ARK_AGENT_PLAN_STICK_TO_MODEL === '1' && existsSync(efficiency) ? { KMP_CLI_EFFICIENCY_CONFIG: efficiency } : {}),
    ...(connector ? { NO_PROXY: bypass, no_proxy: bypass } : {}) };
  if (executor === 'deepseek-harness') {
    const node = join(root, 'runtime/node_modules/node/bin/node');
    const dsh = join(root, 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');
    const patch = join(root, connector ? 'connector-dsh.patch.json' : 'dsh-plan.patch.json');
    if (![node, dsh, patch].every(existsSync)) throw new Error('official_deepseek_harness_required');
    return { bin: node, args: [fileURLToPath(new URL('../deepseek-harness-app.js', import.meta.url)), dsh, patch],
      env: { ...childEnv, DSH_HOME: join(root, 'dsh'), DSH_ARK_PLAN_KEY: key, BOTMUX_DSH_DEFAULT_MODEL: env.ARK_AGENT_PLAN_DEFAULT_MODEL } };
  }
  const bin = env.ARK_AGENT_PLAN_CODEX_BIN;
  const home = join(root, 'codex');
  if (!bin || !isAbsolute(bin) || !existsSync(bin) || !existsSync(home) || realpathSync(home) !== join(realpathSync(root), 'codex')) {
    throw new Error('agent_plan_isolated_codex_required');
  }
  return { bin, args: ['app-server', '--listen', 'stdio://', '-c', 'model_provider="ark-agent-plan"',
    '-c', 'cli_auth_credentials_store="file"', '-c', `model_providers.ark-agent-plan.base_url="${connector ?? baseUrl}"`,
    '-c', 'model_providers.ark-agent-plan.name="Ark Agent Plan"', '-c', 'model_providers.ark-agent-plan.wire_api="responses"',
    '-c', 'model_providers.ark-agent-plan.env_key="BOTMUX_ARK_PLAN_KEY"', '-c', 'model_providers.ark-agent-plan.requires_openai_auth=false'],
    env: { ...childEnv, CODEX_HOME: home, BOTMUX_ARK_PLAN_KEY: key } };
}
