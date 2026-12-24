import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readSessionExecutor, readSessionModel, readSessionModelRuntime, writeSessionExecutor, writeSessionModel } from '../src/services/session-model-store.js';

const planEnvKeys = ['ARK_AGENT_PLAN_ROOT', 'ARK_AGENT_PLAN_APP_ID', 'ARK_AGENT_PLAN_STICK_TO_MODEL',
  'ARK_AGENT_PLAN_DENY_PERSONAL_CODEX', 'MIXED_MODEL_ROUTES_FILE', 'MIXED_MODEL_HEALTH_FILE',
  'BOTMUX_LARK_APP_ID', 'CODEX_HOME', 'DSH_HOME'];

function cleanEnv(dir: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, HOME: dir, SESSION_DATA_DIR: dir, TRAEX_ADAPTIVE_MODELS: '',
    TRAEX_APP_SERVER_DEFAULT: '', BOT_SHARED_CONTEXT_GROUP: '', ...extra };
  for (const key of planEnvKeys) if (!(key in extra)) delete env[key];
  return env;
}

const send = (child: ReturnType<typeof spawn>, content: string) => child.stdin!.write('::botmux-codex-app:'
  + Buffer.from(JSON.stringify({ type: 'message', content })).toString('base64') + '\n');

it('starts a fresh TraeX thread only on the next message when a stored thread has no rollout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traex-empty-thread-'));
  const calls = join(dir, 'calls.jsonl'), bin = join(dir, 'server');
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(!m.id)return;
 fs.appendFileSync(process.env.CALLS,JSON.stringify(m)+'\\n');
 const send=x=>console.log(JSON.stringify(x));let result={};
 if(m.method==='initialize')result={userAgent:'traex/1.0.0'};
 if(m.method==='config/read')result={config:{model:'deepseek-v4.1-flash-1214',model_reasoning_effort:'max'}};
 if(m.method==='hooks/list')result={data:[]};
 if(m.method==='thread/resume'){
  send({id:m.id,error:{code:-32600,message:'no rollout found for thread id '+m.params.threadId}});return;
 }
 if(m.method==='thread/start')result={thread:{id:'fresh-thread'},model:'deepseek-v4.1-flash-1214'};
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'fake-turn',status:'inProgress'}}});
  setTimeout(()=>send({method:'turn/completed',params:{turn:{id:'fake-turn',status:'completed'}}}),10);return;
 }
 send({id:m.id,result});
});
`, { mode: 0o700 });
  writeSessionExecutor(dir, { sessionId: 'empty', executor: 'traex', threadId: 'empty-thread',
    handoff: '<botmux_executor_handoff>\nKEEP_HANDOFF_MARKER\n</botmux_executor_handoff>\n', hookTrust: 'always' });
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'empty', '--traex-bin', bin, '--cwd', dir], {
    env: cleanEnv(dir, { CALLS: calls }), stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const rows = () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    await vi.waitFor(() => expect(readSessionModelRuntime(dir, 'empty')?.phase, output).toBe('ready'), { timeout: 10000 });
    expect(rows().filter(row => row.method === 'thread/resume').map(row => row.params.threadId)).toEqual(['empty-thread']);
    expect(rows().filter(row => row.method === 'thread/start')).toHaveLength(0);
    expect(readSessionExecutor(dir, 'empty')).toMatchObject({ threadId: 'empty-thread', executor: 'traex' });
    send(child, '继续');
    await vi.waitFor(() => expect(rows().some(row => row.method === 'turn/start')).toBe(true), { timeout: 10000 });
    expect(rows().filter(row => row.method === 'thread/start')).toHaveLength(1);
    const turn = rows().find(row => row.method === 'turn/start')!;
    expect(turn.params.threadId).toBe('fresh-thread');
    expect(turn.params.input[0].text).toContain('KEEP_HANDOFF_MARKER');
    expect(readSessionExecutor(dir, 'empty')).toMatchObject({ threadId: 'fresh-thread', executor: 'traex' });
  } finally {
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    if (child.exitCode === null) { child.kill(); await exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it('keeps an old executor binding until the next follow-up, then migrates the session to TraeX', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-lazy-migration-'));
  const calls = join(dir, 'calls.jsonl'), bin = join(dir, 'traex-fixture'), policy = join(dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, strictModelOrder: true, executorOrder: ['traex'],
    modelOrder: ['deepseek-v4.1-flash-1214'], routes: [
      { executor: 'traex', model: 'deepseek-v4.1-flash-1214', policyModel: 'deepseek-v4.1-flash-1214',
        effort: 'max', efforts: ['low', 'high', 'max'] }] }));
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(!m.id)return;
 fs.appendFileSync(process.env.CALLS,JSON.stringify(m)+'\\n');
 const send=x=>console.log(JSON.stringify(x));let result={};
 if(m.method==='initialize')result={userAgent:'traex/1.0.0'};
 if(m.method==='config/read')result={config:{}};
 if(m.method==='hooks/list')result={data:[]};
 if(m.method==='thread/start')result={thread:{id:'traex-fresh'},model:m.params.model};
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'fake-turn',status:'inProgress'}}});
  setTimeout(()=>send({method:'turn/completed',params:{turn:{id:'fake-turn',status:'completed'}}}),10);return;
 }
 send({id:m.id,result});
});
`, { mode: 0o700 });
  writeSessionExecutor(dir, { sessionId: 'old-plan', executor: 'deepseek-harness', threadId: 'old-dsh-thread',
    handoff: '<botmux_executor_handoff>\n[{"role":"user","text":"KEEP_OLD_HANDOFF"}]\n</botmux_executor_handoff>\n',
    hookTrust: 'always' });
  writeSessionModel(dir, 'old-plan', { executor: 'deepseek-harness', model: 'deepseek-v4.1-flash-1214',
    effort: 'max', serviceTier: 'default', routingMode: 'fixed' });
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'old-plan', '--traex-bin', bin, '--cwd', dir], {
    env: cleanEnv(dir, { CALLS: calls, ARK_AGENT_PLAN_ROOT: dir, ARK_AGENT_PLAN_APP_ID: 'cli_plan',
      BOTMUX_LARK_APP_ID: 'cli_plan', ARK_AGENT_PLAN_STICK_TO_MODEL: '1',
      ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '1', MIXED_MODEL_ROUTES_FILE: policy,
      MIXED_MODEL_HEALTH_FILE: join(dir, 'health.json') }), stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const rows = () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    await vi.waitFor(() => expect(readSessionModelRuntime(dir, 'old-plan')?.phase, output).toBe('ready'), { timeout: 10000 });
    expect(rows().some(row => ['thread/start', 'thread/resume', 'turn/start'].includes(row.method))).toBe(false);
    expect(readSessionExecutor(dir, 'old-plan')).toMatchObject({ executor: 'deepseek-harness', threadId: 'old-dsh-thread' });
    expect(readSessionModel(dir, 'old-plan')?.executor).toBe('deepseek-harness');
    send(child, '继续');
    await vi.waitFor(() => expect(rows().some(row => row.method === 'turn/start')).toBe(true), { timeout: 10000 });
    const turn = rows().find(row => row.method === 'turn/start')!;
    expect(turn.params.threadId).toBe('traex-fresh');
    expect(turn.params.model).toBe('deepseek-v4.1-flash-1214');
    expect(turn.params.input[0].text).toContain('KEEP_OLD_HANDOFF');
    expect(readSessionExecutor(dir, 'old-plan')).toMatchObject({ executor: 'traex', threadId: 'traex-fresh' });
    expect(readSessionModel(dir, 'old-plan')?.executor).toBe('traex');
  } finally {
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    if (child.exitCode === null) { child.kill(); await exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
