/** 从正式运行器验证三个通道、独立环境、连续追问和冷却恢复，避免只测试排序函数。 */
import { spawn } from 'node:child_process';
import { copyFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { sessionModelStatus, writeSessionModel } from '../src/services/session-model-store.js';

it('实际队列到方舟429再到Codex，后续追问复用线程且不把方舟环境带给Codex', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mixed-runner-'));
  mkdirSync(join(dir, 'cli')); mkdirSync(join(dir, 'ark-home'));
  writeFileSync(join(dir, 'ark-home/config.toml'), '');
  const calls = join(dir, 'calls.jsonl'), policy = join(dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, maxAttempts: 3, routes: [
    { executor: 'traex', model: 'gpt-6-astra', policyModel: 'gpt-6-astra', effort: 'xhigh' },
    { executor: 'ark', model: 'ep-real', policyModel: 'gpt-6-astra', effort: 'xhigh' },
    { executor: 'codex-app', model: 'gpt-6.1-sol', policyModel: 'gpt-6.1-sol', effort: 'xhigh' },
  ] }));
  for (const name of ['traex', 'codex']) {
    copyFileSync(resolve('test/fixtures/mixed-app-server.cjs'), join(dir, name)); chmodSync(join(dir, name), 0o700);
  }
  const runner = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'mixed', '--codex-bin', join(dir, 'codex'), '--traex-bin', join(dir, 'traex'), '--cwd', dir], {
    env: { ...process.env, HOME: dir, CODEX_HOME: join(dir, 'native-home'), SESSION_DATA_DIR: dir, TRAE_HOME: dir,
      TRAEX_APP_SERVER_DEFAULT: '1', MIXED_MODEL_ROUTES_FILE: policy, ARK_CODEX_HOME: join(dir, 'ark-home'), MIXED_TEST_CALLS: calls },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stdout.on('data', data => { output += data; }); runner.stderr.on('data', data => { output += data; });
  const state = () => sessionModelStatus(dir, 'mixed');
  const rows = () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const send = (content: string) => runner.stdin.write('::botmux-codex-app:' + Buffer.from(JSON.stringify({ type: 'message', content })).toString('base64') + '\n');
  try {
    await vi.waitFor(() => expect(state().runtime?.phase, output).toBe('ready'), { timeout: 10000 });
    send('read the test marker');
    await vi.waitFor(() => expect(state().runtime?.phase, output).toBe('completed'), { timeout: 15000 });
    expect(rows().filter(row => row.method === 'turn/start').map(row => row.name)).toEqual(['traex', 'ark', 'codex-app']);
    expect(rows().find(row => row.name === 'ark')?.home).toBe(join(dir, 'ark-home'));
    expect(rows().filter(row => row.name === 'codex-app').every(row => row.home === join(dir, 'native-home'))).toBe(true);
    expect(state().runtime?.selection).toMatchObject({ executor: 'codex-app', routingMode: 'adaptive' });
    const revision = state().desired?.revision;
    send('recall the marker without repeating previous actions');
    await vi.waitFor(() => expect(rows().filter(row => row.method === 'turn/start')).toHaveLength(4), { timeout: 10000 });
    await vi.waitFor(() => expect(state().runtime?.phase, output).toBe('completed'));
    expect(state().runtime?.threadId).toBe('codex-app-thread');
    expect(state().desired?.revision).toBe(revision);
    expect(rows().filter(row => row.method === 'turn/start').at(-1)?.name).toBe('codex-app');
  } finally {
    const done = new Promise<void>(resolve => runner.once('exit', () => resolve())); runner.kill(); await done;
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);

it('新套餐会话直接用已确认的模型初始化，不先启动默认 Harness', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-runner-start-'));
  const bin = join(dir, 'codex-fixture');
  const policy = join(dir, 'policy.json');
  mkdirSync(join(dir, 'codex'));
  writeFileSync(join(dir, 'api-key'), 'fixture-agent-plan-key', { mode: 0o600 });
  writeFileSync(policy, JSON.stringify({ version: 1, routes: [
    { executor: 'deepseek-harness', model: 'flash', policyModel: 'flash', effort: 'none' },
    { executor: 'agent-plan-codex', model: 'sol', policyModel: 'sol', effort: 'xhigh' },
    { executor: 'agent-plan-codex', model: 'astra', policyModel: 'astra', effort: 'xhigh' },
  ] }));
  // 未安装 Harness。假服务端记录正式运行器提交的 thread/start 参数。
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  let result = {};
  if (request.method === 'config/read') result = { config: { model: 'sol', model_provider: 'ark-agent-plan', model_reasoning_effort: 'xhigh' } };
  if (request.method === 'thread/start') {
    fs.writeFileSync(process.env.HOME + '/args.json', JSON.stringify(request.params));
    result = { thread: { id: 'approved-thread' }, model: request.params.model };
  }
  console.log(JSON.stringify({ id: request.id, result }));
});
`, { mode: 0o700 });
  writeSessionModel(dir, 'new-plan', { executor: 'agent-plan-codex', model: 'astra', effort: 'xhigh', serviceTier: 'default', routingMode: 'fixed' });
  const runner = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'), '--session-id', 'new-plan', '--cwd', dir], {
    env: { ...process.env, HOME: dir, SESSION_DATA_DIR: dir, ARK_AGENT_PLAN_ROOT: dir, ARK_AGENT_PLAN_APP_ID: 'cli_plan',
      BOTMUX_LARK_APP_ID: 'cli_plan', ARK_AGENT_PLAN_STICK_TO_MODEL: '1', ARK_AGENT_PLAN_CODEX_BIN: bin,
      ARK_AGENT_PLAN_CONNECTOR_ENDPOINT: '', MIXED_MODEL_ROUTES_FILE: policy }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stderr.on('data', data => { output += data; });
  const exited = new Promise<void>(resolve => runner.once('exit', () => resolve()));
  try {
    await vi.waitFor(() => expect(sessionModelStatus(dir, 'new-plan').runtime, output).toMatchObject({
      phase: 'ready', threadId: 'approved-thread', selection: { executor: 'agent-plan-codex', model: 'astra' },
    }), { timeout: 10000 });
    expect(JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))).toMatchObject({ model: 'astra', modelProvider: 'ark-agent-plan' });
  } finally {
    runner.kill(); await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it('套餐路线使用 TraeX 时直接从本机 CLI 启动并保持工具环境', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-traex-runner-'));
  const bin = join(dir, 'traex-fixture');
  const policy = join(dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, strictModelOrder: true, executorOrder: ['traex'],
    modelOrder: ['deepseek-v4.1-flash-1214'], routes: [
      { executor: 'traex', model: 'deepseek-v4.1-flash-1214', policyModel: 'deepseek-v4.1-flash-1214',
        effort: 'max', efforts: ['low', 'high', 'max'] }] }));
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  let result = {};
  if (request.method === 'config/read') result = { config: {} };
  if (request.method === 'thread/start') {
    fs.writeFileSync(process.env.HOME + '/traex-args.json', JSON.stringify({ params: request.params,
      home: process.env.HOME, codexHome: process.env.CODEX_HOME ?? null, dshHome: process.env.DSH_HOME ?? null }));
    result = { thread: { id: 'traex-plan-thread' }, model: request.params.model };
  }
  console.log(JSON.stringify({ id: request.id, result }));
});
`, { mode: 0o700 });
  writeSessionModel(dir, 'new-plan-traex', { executor: 'traex', model: 'deepseek-v4.1-flash-1214',
    effort: 'max', serviceTier: 'default', routingMode: 'fixed' });
  const childEnv = { ...process.env, HOME: dir, SESSION_DATA_DIR: dir, ARK_AGENT_PLAN_ROOT: dir,
    ARK_AGENT_PLAN_APP_ID: 'cli_plan', BOTMUX_LARK_APP_ID: 'cli_plan', ARK_AGENT_PLAN_STICK_TO_MODEL: '1',
    MIXED_MODEL_ROUTES_FILE: policy, MIXED_MODEL_HEALTH_FILE: join(dir, 'health.json'),
    ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '1' };
  delete childEnv.CODEX_HOME;
  delete childEnv.DSH_HOME;
  const runner = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'new-plan-traex', '--traex-bin', bin, '--cwd', dir], {
    env: childEnv, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stderr.on('data', data => { output += data; });
  const exited = new Promise<void>(resolve => runner.once('exit', () => resolve()));
  try {
    await vi.waitFor(() => expect(sessionModelStatus(dir, 'new-plan-traex').runtime, output).toMatchObject({
      phase: 'ready', threadId: 'traex-plan-thread',
      selection: { executor: 'traex', model: 'deepseek-v4.1-flash-1214', effort: 'max' },
    }), { timeout: 10000 });
    const started = JSON.parse(readFileSync(join(dir, 'traex-args.json'), 'utf8'));
    expect(started.params).toMatchObject({ model: 'deepseek-v4.1-flash-1214', cwd: dir });
    expect(started.home).toBe(dir);
    expect(started.codexHome).toBeNull();
    expect(started.dshHome).toBeNull();
  } finally {
    runner.kill(); await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
