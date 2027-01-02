/** 用模拟公司目录检验手动选模、账户隔离和线程恢复，不连线上账户。 */
import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAccountChoice, companyChoices, companyEnv, dualAccount, withCompanyChoices } from '../src/services/company-traex.js';
import { planReturnThread, rememberPlanThread } from '../src/services/agent-plan-context.js';
import { parseSessionModelIntent } from '../src/services/session-model-intent.js';
import { validateModelSelection } from '../src/services/session-model-selection.js';

const env = { BOTMUX_LARK_APP_ID: 'cli_unit', TRAEX_COMPANY_MENU_APP_ID: 'cli_unit' };
const ids = ['deepseek-v4.1-flash-1214', 'kimi-k3.1-pro-ap', 'glm-5.4-ap'];
const rows = ids.map(model => ({ model, displayName: model, internalQuotaApplies: false,
  efforts: ['low', 'high', 'max'], quota: { state: 'unknown' as const } }));
const personal = { executor: 'codex-app' as const, model: 'gpt-6.3-astra', effort: 'high', serviceTier: 'priority' };
const choices = [...companyChoices(rows), { model: personal.model, executor: personal.executor, defaultReasoningEffort: 'xhigh',
  supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] }];

it('专属开关不改变其它机器人、混合策略和仅公司套餐，子进程不继承个人认证变量', () => {
  expect(dualAccount(env)).toBe(true);
  for (const flags of [{ BOTMUX_LARK_APP_ID: 'cli_other' }, { MIXED_MODEL_ROUTES_FILE: '/policy' },
    { ARK_AGENT_PLAN_ROOT: '/plan' }, { ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '1' }]) {
    expect(dualAccount({ ...env, ...flags })).toBe(false);
  }
  expect(companyEnv({ ...env, CODEX_HOME: '/private', OPENAI_API_KEY: 'test', LARK_APP_SECRET: 'test', HOME: '/home/test' }))
    .toEqual({ HOME: '/home/test', BOTMUX_LARK_APP_ID: 'cli_unit' });
});

it('目录不符、缺少 max 或探测失败时不冒充企业型号', async () => {
  expect(companyChoices([{ ...rows[0], efforts: ['high'] }, { ...rows[0], internalQuotaApplies: true },
    { ...rows[1], internalQuotaApplies: undefined }, { ...rows[2], model: 'unknown' }])).toEqual([]);
  const catalog = await withCompanyChoices([choices[3]], { ...env, TRAEX_APP_SERVER_BIN: '/missing/company-cli' });
  expect(catalog).toEqual([{ ...choices[3], id: choices[3].model, displayName: 'Cx 6.3a' }]);
  expect(() => validateModelSelection({ model: ids[0] }, catalog, personal)).toThrow('unsupported_model');
});

it('切换三款公司模型默认 max，保持可手动调档，拒绝个人速度和自动改投', () => {
  for (const model of ids) {
    const current = validateModelSelection({ model }, choices, personal);
    expect(current).toMatchObject({ executor: 'traex', model, effort: 'max', serviceTier: 'default', routingMode: 'fixed' });
    checkAccountChoice(current, env);
    expect(() => validateModelSelection({ effort: 'low' }, choices, current)).toThrow();
    expect(validateModelSelection({ model: personal.model }, choices, current)).toMatchObject({ executor: 'codex-app', effort: 'xhigh' });
    expect(() => validateModelSelection({ serviceTier: 'priority' }, choices, current)).toThrow();
    expect(() => validateModelSelection({ routingMode: 'adaptive' }, choices, current)).toThrow();
    expect(() => checkAccountChoice({ ...current, executor: 'codex-app' }, env)).toThrow();
    expect(() => checkAccountChoice({ ...current, model: personal.model }, env)).toThrow();
  }
});

it('只识别明确指令，普通讨论、引用和非目标机器人不切账户', () => {
  for (const [i, brand] of ['DeepSeek', 'Kimi', 'GLM'].entries()) {
    expect(parseSessionModelIntent('切换到 ' + brand, false, true)).toMatchObject({ executor: 'traex', model: ids[i], effort: 'max' });
    expect(parseSessionModelIntent('切换到 ' + brand)).toBeUndefined();
  }
  expect(parseSessionModelIntent('切回 Codex', false, true)).toMatchObject({ executor: 'codex-app', effort: 'xhigh', serviceTier: 'default' });
  expect(parseSessionModelIntent('切到 TraeX 6.2sol XH', false, true)).toMatchObject({ executor: 'traex', model: 'gpt-6.2-sol', effort: 'xhigh' });
  expect(parseSessionModelIntent('切换到 Codex 6.3a Fast', false, true)).toMatchObject({ executor: 'codex-app', model: 'gpt-6.3-astra', serviceTier: 'priority' });
  for (const text of ['用 Kimi 和 GLM 对比', '用 DeepSeek 还是 Kimi？', '> 切换到 Kimi', '举例：切换到 GLM']) {
    expect(parseSessionModelIntent(text, false, true)).toBeUndefined();
  }
});

it('切回按会话、目录和账户分别查找线程，不跨目录或跨会话恢复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'separate-threads-'));
  try {
    rememberPlanThread(dir, 'one', 'codex-app', dir, 'native');
    rememberPlanThread(dir, 'one', 'traex', dir, 'company');
    expect(planReturnThread(dir, 'one', 'codex-app', dir)).toBe('native');
    expect(planReturnThread(dir, 'one', 'traex', dir)).toBe('company');
    expect(planReturnThread(dir, 'two', 'traex', dir)).toBeUndefined();
    expect(planReturnThread(dir, 'one', 'traex', '/other')).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
