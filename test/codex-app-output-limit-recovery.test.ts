import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';

it.each([
  { name: '单次输出上限后沿原线程自动续跑并只回复一次', failures: 1, turns: 2, final: '恢复成功' },
  { name: '连续达到输出上限时按预算停止并只提示一次', failures: 99, turns: 4, final: '自动继续已达上限（3 次）' },
])('$name', async ({ failures, turns, final }) => {
  const dir = mkdtempSync(join(tmpdir(), 'output-limit-recovery-'));
  const calls = join(dir, 'calls.jsonl');
  const countFile = join(dir, 'turns');
  const bin = join(dir, 'server');
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline');
const send=value=>console.log(JSON.stringify(value));
rl.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(!m.id)return;
 fs.appendFileSync(process.env.CALLS,JSON.stringify({method:m.method,params:m.params})+'\\n');
 let result={};
 if(m.method==='initialize')result={userAgent:'botmux-codex-app/0.169.1 (Linux Unknown; x86_64)'};
 if(m.method==='config/read')result={config:{model:'gpt-test',model_reasoning_effort:'high'}};
 if(m.method==='hooks/list')result={data:[]};
 if(m.method==='thread/start'||m.method==='thread/resume')result={thread:{id:'original-thread'}};
 if(m.method==='turn/start'){
  const generation=fs.existsSync(process.env.COUNT_FILE)
   ? Number(fs.readFileSync(process.env.COUNT_FILE,'utf8'))+1 : 1;
  fs.writeFileSync(process.env.COUNT_FILE,String(generation));
  const id='turn-'+generation;
  send({id:m.id,result:{turn:{id,status:'inProgress'}}});
  if(generation<=Number(process.env.FAILURES)){
   if(generation===1){
    send({method:'item/started',params:{threadId:'original-thread',turnId:id,
     item:{id:'tool-1',type:'commandExecution',command:'echo noop'}}});
    send({method:'item/completed',params:{threadId:'original-thread',turnId:id,
     item:{id:'tool-1',type:'commandExecution',command:'echo noop'}}});
   }
   const failed={method:'turn/completed',params:{threadId:'original-thread',turn:{id,status:'failed',
    error:{message:'Incomplete response returned, reason: max_output_tokens'}}}};
   setTimeout(()=>send(failed),5);
   if(process.env.DUPLICATE==='true')setTimeout(()=>send(failed),7);
  }else{
   setTimeout(()=>send({method:'item/completed',params:{threadId:'original-thread',turnId:id,
    item:{id:'answer-'+generation,type:'agentMessage',phase:'final_answer',text:'恢复成功'}}}),5);
   setTimeout(()=>send({method:'turn/completed',params:{threadId:'original-thread',turn:{id,status:'completed'}}}),10);
  }
  return;
 }
 send({id:m.id,result});
});
`, { mode: 0o700 });

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/codex-app-runner.ts'),
    '--session-id', 'output-limit', '--codex-bin', bin, '--cwd', dir, '--locale', 'zh'], {
    env: {
      ...process.env,
      HOME: dir,
      CODEX_HOME: dir,
      SESSION_DATA_DIR: dir,
      CALLS: calls,
      COUNT_FILE: countFile,
      FAILURES: String(failures),
      DUPLICATE: 'true',
      TRAEX_ADAPTIVE_MODELS: '',
      TRAEX_APP_SERVER_DEFAULT: '',
      BOT_SHARED_CONTEXT_GROUP: '',
      BOTMUX_OUTPUT_LIMIT_BASE_DELAY_MS: '5',
      BOTMUX_OUTPUT_LIMIT_MAX_DELAY_MS: '10',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const send = (content: string) => child.stdin.write('::botmux-codex-app:'
    + Buffer.from(JSON.stringify({ type: 'message', content })).toString('base64') + '\n');
  try {
    await vi.waitFor(() => expect(output).toContain('Codex App connected.'), { timeout: 10_000 });
    send('只执行一次');
    await vi.waitFor(() => expect(output).toContain('\u001b]777;botmux:final:'), { timeout: 10_000 });
    const finals = [...output.matchAll(/\u001b]777;botmux:final:([^\u0007]+)\u0007/g)];
    expect(finals).toHaveLength(1);
    expect(JSON.parse(Buffer.from(finals[0][1], 'base64').toString('utf8')).content).toContain(final);
    expect(output.match(/\[user\]/g)).toHaveLength(1);
    expect(output.match(/\[auto continue\]/g) ?? []).toHaveLength(turns - 1);
    expect(output.match(/\[codex-app\] 单轮输出达到上限，\d+ 秒后自动继续/g) ?? []).toHaveLength(turns - 1);
    expect(output).not.toContain('Codex App turn failed:');
    expect(output.match(/\$ echo noop/g) ?? []).toHaveLength(1);
    const rows = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.filter(row => row.method === 'thread/start')).toHaveLength(1);
    expect(rows.filter(row => row.method === 'thread/resume')).toHaveLength(0);
    const attempts = rows.filter(row => row.method === 'turn/start');
    expect(attempts).toHaveLength(turns);
    expect(attempts.every(row => row.params.threadId === 'original-thread' && row.params.model === 'gpt-test'
      && row.params.effort === 'high')).toBe(true);
    expect(attempts[0].params.input[0].text).toContain('只执行一次');
    for (const attempt of attempts.slice(1)) {
      expect(attempt.params.input[0].text).toContain('max_output_tokens');
      expect(attempt.params.input[0].text).not.toContain('只执行一次');
      expect(attempt.params.input[0].text).toContain('先核对已完成操作和未落盘结果');
    }
  } finally {
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    if (child.exitCode === null) { child.kill(); await exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
