#!/usr/bin/env node
/** 生成机器人独立的套餐目录配置；由部署操作者在验证套餐专属凭据后绑定。 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
const [root, appId, defaultModel, ...fallbackModels] = process.argv.slice(2);
const models = [...new Set([defaultModel, ...fallbackModels])];
if (!root || !isAbsolute(root) || !/^cli_[a-z0-9]+$/.test(appId) || !models.every(model => typeof model === 'string' && /^[a-z0-9.-]{1,120}$/.test(model))) {
  throw new Error('用法：node scripts/stage-agent-plan.mjs <绝对目录> <AppID> <主模型> [降级模型...]');
}
mkdirSync(root, { recursive: true, mode: 0o700 });
for (const subdir of ['dsh', 'codex']) mkdirSync(join(root, subdir), { mode: 0o700, recursive: true });
const provider = 'ark-agent-plan';
const executors = ['deepseek-harness', 'agent-plan-codex'];
const routes = models.flatMap(model => executors.map(executor => ({ executor, model, policyModel: model,
  effort: executor === 'deepseek-harness' ? 'none' : 'medium' })));
const patch = [
  { id: 'llm-pi-ai', config: { providers: { [provider]: { displayName: 'Ark Agent Plan', apiKeyEnv: 'DSH_ARK_PLAN_KEY',
    api: 'openai-responses', baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    models: models.map(id => ({ id, name: id, input: ['text'] })) } } } },
  { id: 'agent-default-model', config: { provider, model: defaultModel } },
  { id: 'acp', config: { provider, model: defaultModel } },
  { id: 'session-persistence-jsonl', config: { root: join(root, 'dsh', 'sessions'), compression: 'none' } },
  { id: 'session-title-llm', disabled: true },
];
const files = [
  ['routes.json', JSON.stringify({ version: 1, maxAttempts: Math.min(3, routes.length), cooldownMs: 120000,
    executorOrder: executors, modelOrder: models, keepSessionRoute: true, routes }, null, 2)],
  ['dsh-plan.patch.json', JSON.stringify(patch, null, 2)],
  ['codex/config.toml', `model = "${defaultModel}"\nmodel_reasoning_effort = "medium"\ncheck_for_update_on_startup = false\nweb_search = "disabled"\n`],
  ['bot-env.json', JSON.stringify({ ARK_AGENT_PLAN_APP_ID: appId, ARK_AGENT_PLAN_ROOT: root,
    ARK_AGENT_PLAN_DEFAULT_MODEL: defaultModel, MIXED_MODEL_ROUTES_FILE: join(root, 'routes.json'),
    MIXED_MODEL_HEALTH_FILE: join(root, 'health.json'), ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '1', TRAEX_ADAPTIVE_FALLBACK_EXECUTOR: 'off' }, null, 2)],
];
for (const [name] of files) if (existsSync(join(root, name))) throw new Error(`专项配置已存在，需按差异更新：${name}`);
for (const [name, body] of files) writeFileSync(join(root, name), body + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ appId, root, models, routeCount: routes.length, keyPresent: existsSync(join(root, 'api-key')) }));
