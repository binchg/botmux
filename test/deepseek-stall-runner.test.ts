import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sessionModelStatus } from '../src/services/session-model-store.js';

const DEEPSEEK = 'deepseek-v4.1-flash-1214';
const GPT = 'gpt-6.2-sol';

function decodeMarkers(output: string, kind: string): any[] {
  const pattern = new RegExp(`\\x1b\\]777;botmux:${kind}:([A-Za-z0-9+/=]+)\\x07`, 'g');
  return [...output.matchAll(pattern)].map(match => JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')));
}

/** 真实运行器跨进程验证：DeepSeek 卡死恢复、上限停止、正常退出和 GPT 不干预。 */
it.each([
  { name: 'DeepSeek 无响应后自动恢复并完成', mode: 'recover', model: DEEPSEEK, finalText: '恢复后完成' },
  { name: 'DeepSeek 持续无响应达到上限后停止', mode: 'max', model: DEEPSEEK, finalText: '自动恢复已达上限' },
  { name: 'DeepSeek 持续工具活动但无可见回复时提醒并恢复', mode: 'visible', model: DEEPSEEK, finalText: '可见进展恢复完成' },
  { name: 'DeepSeek 正常完成不触发干预', mode: 'normal', model: DEEPSEEK, finalText: '正常完成' },
  { name: 'GPT 无响应不监控也不干预', mode: 'gpt', model: GPT, finalText: '' },
])('$name', async ({ mode, model, finalText }) => {
  const dir = mkdtempSync(join(tmpdir(), 'deepseek-stall-runner-'));
  const calls = join(dir, 'calls.jsonl');
  const bin = join(dir, 'traex');
  mkdirSync(join(dir, 'cli'));
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline'),{DatabaseSync}=require('node:sqlite');
const MODEL=process.env.TEST_MODEL,MODE=process.env.TEST_MODE;
if(process.argv[2]==='debug'){
  process.stdout.write(JSON.stringify({models:[{config_name:MODEL,slug:MODEL,visibility:'list',model_provider_id:'trae',
    supported_reasoning_levels:[{effort:'xhigh'}],business_metadata:{load:{load_percent:10}}}]}));
  process.exit(0);
}
const db=new DatabaseSync(process.env.TRAE_HOME+'/cli/logs_2.sqlite');
db.exec('CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,ts INTEGER,ts_nanos INTEGER,thread_id TEXT,process_uuid TEXT,feedback_log_body TEXT)');
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const record=x=>fs.appendFileSync(process.env.CALLS,JSON.stringify(x)+'\\n');
let n=0,current='',toolTimer=null;
const stopTools=()=>{if(toolTimer){clearInterval(toolTimer);toolTimer=null;}};
const input=rl.createInterface({input:process.stdin});
input.on('close',()=>process.exit(0));
input.on('line',line=>{
  const m=JSON.parse(line);if(!m.id)return;
  record({method:m.method,params:m.params});let result={};
  if(m.method==='config/read')result={config:{model:MODEL,model_reasoning_effort:'xhigh'}};
  if(m.method==='model/list')result={data:[{model:MODEL,defaultReasoningEffort:'xhigh',supportedReasoningEfforts:[{reasoningEffort:'xhigh'}]}]};
  if(m.method==='thread/start'||m.method==='thread/resume')result={thread:{id:'stall-thread'}};
  if(m.method==='turn/start'){
    const id='turn-'+(++n);current=id;
    send({id:m.id,result:{turn:{id}}});
    if(MODE==='visible'&&n===1){
      let k=0;
      toolTimer=setInterval(()=>send({method:'item/completed',params:{threadId:'stall-thread',turnId:id,item:{type:'commandExecution',id:'tool-'+(++k)}}}),80);
    }
    if(MODE==='normal'||(MODE==='recover'&&n>=2)||(MODE==='visible'&&n>=2)){
      setTimeout(()=>{
        stopTools();
        send({method:'item/completed',params:{threadId:'stall-thread',turnId:id,item:{type:'agentMessage',id:'answer',text:'${finalText || '正常完成'}',phase:'final_answer'}}});
        send({method:'turn/completed',params:{threadId:'stall-thread',turnId:id,turn:{id,status:'completed'}}});
      },50);
    }
    return;
  }
  if(m.method==='turn/steer'){send({id:m.id,result:{turnId:current}});return;}
  if(m.method==='turn/interrupt'){
    stopTools();
    send({id:m.id,result:{}});
    send({method:'turn/completed',params:{threadId:'stall-thread',turnId:current,turn:{id:current,status:'interrupted'}}});
    return;
  }
  send({id:m.id,result});
});
`, { mode: 0o700 });
  const runner = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'stall', '--codex-bin', bin, '--traex-bin', bin, '--cwd', dir, '--locale', 'zh'], {
    env: {
      ...process.env,
      // 保留夹具自己的 TRAE_HOME，防止继承发起测试机器人的双账户入口。
      BOTMUX_LARK_APP_ID: '',
      TRAEX_COMPANY_MENU_APP_ID: '',
      HOME: dir,
      SESSION_DATA_DIR: dir,
      TRAE_HOME: dir,
      CALLS: calls,
      TEST_MODE: mode,
      TEST_MODEL: model,
      TRAEX_ADAPTIVE_MODELS: model,
      TRAEX_APP_SERVER_DEFAULT: '1',
      TRAEX_ADAPTIVE_FALLBACK_EXECUTOR: 'off',
      MIXED_MODEL_ROUTES_FILE: '',
      ARK_AGENT_PLAN_ROOT: '',
      ARK_AGENT_PLAN_APP_ID: '',
      ARK_AGENT_PLAN_STICK_TO_MODEL: '',
      ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '',
      BOT_SHARED_CONTEXT_GROUP: '',
      BOTMUX_DEEPSEEK_STALL_THRESHOLD_MS: '300',
      BOTMUX_DEEPSEEK_STALL_VISIBLE_THRESHOLD_MS: '450',
      BOTMUX_DEEPSEEK_STALL_INTERVAL_MS: '50',
      BOTMUX_DEEPSEEK_STALL_RECOVERY_MS: '700',
      BOTMUX_DEEPSEEK_STALL_TOOL_RECOVERY_MS: '1500',
      BOTMUX_DEEPSEEK_STALL_REQUEST_TIMEOUT_MS: '500',
      BOTMUX_DEEPSEEK_STALL_MAX_STEERS: '1',
      BOTMUX_DEEPSEEK_STALL_MAX_RECOVERIES: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stdout.on('data', data => { output += data; });
  runner.stderr.on('data', data => { output += data; });
  const rows = () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const methods = () => rows().map(row => row.method);
  const send = (content: string) => runner.stdin.write('::botmux-codex-app:'
    + Buffer.from(JSON.stringify({ type: 'message', content })).toString('base64') + '\n');
  try {
    await vi.waitFor(() => expect(sessionModelStatus(dir, 'stall').runtime?.phase, output).toBe('ready'), { timeout: 10000 });
    send('继续完成原任务并验证');
    if (mode === 'gpt') {
      await vi.waitFor(() => expect(methods()).toContain('turn/start'), { timeout: 10000 });
      await new Promise(done => setTimeout(done, 1200));
      expect(methods(), JSON.stringify(rows())).not.toContain('turn/steer');
      expect(methods(), JSON.stringify(rows())).not.toContain('turn/interrupt');
      expect(output).not.toContain('[deepseek-stall]');
      return;
    }
    await vi.waitFor(() => expect(decodeMarkers(output, 'final').some(marker =>
      String(marker.content).includes(finalText)), { timeout: 12000 }).toBe(true), { timeout: 15000 });
    const starts = rows().filter(row => row.method === 'turn/start');
    const steers = rows().filter(row => row.method === 'turn/steer');
    const interrupts = rows().filter(row => row.method === 'turn/interrupt');
    if (mode === 'recover') {
      expect(starts).toHaveLength(2);
      expect(steers.length).toBeGreaterThanOrEqual(1);
      expect(interrupts).toHaveLength(1);
      expect(starts[1].params.input[0].text).toContain('上一轮因 DeepSeek 模型长时间无新进展已被中断并自动恢复');
      expect(output).toContain('[auto continue]');
      expect(decodeMarkers(output, 'progress').some(marker => String(marker.content).includes('自动继续（1/1）'))).toBe(true);
    } else if (mode === 'visible') {
      expect(starts).toHaveLength(2);
      expect(steers.length).toBeGreaterThanOrEqual(1);
      expect(steers[0].params.input[0].text).toContain('可见进展检查');
      expect(interrupts).toHaveLength(1);
      expect(decodeMarkers(output, 'progress').some(marker => String(marker.content).includes('可见进展'))).toBe(true);
    } else if (mode === 'max') {
      expect(starts).toHaveLength(2);
      expect(interrupts).toHaveLength(2);
      expect(steers).toHaveLength(2);
    } else {
      expect(starts).toHaveLength(1);
      expect(steers).toHaveLength(0);
      expect(interrupts).toHaveLength(0);
    }
  } finally {
    const exited = new Promise<void>(done => runner.once('exit', () => done()));
    if (runner.exitCode === null) { runner.kill(); await exited; }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 临时目录清理失败不掩盖断言 */ }
  }
}, 20000);
