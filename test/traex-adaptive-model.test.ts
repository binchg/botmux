import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTraexDailyQuotaExhausted, nextDailyQuotaResetMs, readTraexAdaptivePolicy, TraexAdaptiveRouter, TraexQueueReader } from '../src/services/traex-adaptive-model.js';
import { TraexAdmission } from '../src/services/traex-admission.js';
import { eligibleTraexModels, parseTraexCatalog, rankTraexCandidates } from '../src/services/traex-model-catalog.js';
import { sessionModelStatus } from '../src/services/session-model-store.js';

const roots: string[] = [];
const temp = () => { const p = mkdtempSync(join(tmpdir(), 'traex-adaptive-')); roots.push(p); return p; };
afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });

describe('TraeX admission routing', () => {
  it('is opt-in and retries the preferred model after the queue cooldown', async () => {
    expect(readTraexAdaptivePolicy({})).toBeUndefined();
    const p = { models: ['top', 'middle', 'low'], cooldownMs: 2000 };
    const router = new TraexAdaptiveRouter(p, join(temp(), 'health.json'));
    expect(router.choose(p.models, new Set(), 100)).toBe('top');
    await router.queued('top', 100);
    expect(router.choose(p.models, new Set(), 200)).toBe('middle');
    expect(router.lower('top', p.models, new Set(['top']))).toBe('middle');
    expect(router.choose(p.models, new Set(), 2100)).toBe('top');
    expect(router.lower('low', p.models, new Set())).toBeUndefined();
    expect(router.choose(['low'], new Set(['low']))).toBeUndefined();
    await router.queued('middle', 100); await router.queued('low', 100);
    expect(router.choose(p.models, new Set(), 200)).toBeUndefined();
  });

  it('只选择已知低于 100% 且无排队或额度耗尽的候选', () => {
    const raw = (slug: string, load: unknown, queue: unknown = null, quota?: any) => ({ slug, visibility: 'list',
      model_provider_id: 'trae', business_metadata: { load: { load_percent: load, queue_size: queue }, ...(quota ? { daily_quota: quota } : {}) },
      supported_reasoning_levels: [{ effort: 'xhigh' }] });
    const catalog = parseTraexCatalog({ models: [raw('top', 100), raw('middle', 99), raw('low', null),
      raw('queued', 25, 3), raw('nan', '12'), raw('negative', -1), raw('zero', 0)] });
    expect(eligibleTraexModels(catalog)).toEqual(['middle', 'zero']);
    expect(eligibleTraexModels(catalog, 'ultra')).toEqual([]);

    const quotaAware = parseTraexCatalog({ models: [
      raw('gpt-6-astra', 362, null, { remaining_percent: 100 }),
      raw('gpt-6.1-sol', 117, null, { exhausted: true }),
      raw('gpt-5.6-sol', 103, null, { remaining_percent: 100 }),
      raw('gpt-5.6-terra', 102), raw('gpt-5.5', 56), raw('gpt-5.4', 10, null, { exhausted: true }),
    ] });
    // 更强模型的能力或剩余额度不能抵消已满负载；低负载但额度耗尽也不能准入。
    expect(rankTraexCandidates(quotaAware, ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5', 'gpt-5.4'])
      .map(candidate => candidate.model.model)).toEqual(['gpt-5.5']);
    expect(readTraexAdaptivePolicy({}, true)?.models).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-sol', 'gpt-5.6-luna', 'gpt-6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.2']);
    expect(readTraexAdaptivePolicy({}, true)?.quotaResetHour).toBe(6);
    expect(() => readTraexAdaptivePolicy({ TRAEX_ADAPTIVE_MODELS: Array.from({ length: 17 }, (_, i) => `model-${i}`).join(',') })).toThrow('invalid_traex_adaptive_models');
    expect(() => readTraexAdaptivePolicy({ TRAEX_ADAPTIVE_MODELS: 'top', TRAEX_ADAPTIVE_QUOTA_RESET_HOUR: '24' })).toThrow('invalid_traex_adaptive_quota_reset_hour');
    expect(readTraexAdaptivePolicy({ TRAEX_ADAPTIVE_ENABLED: '0' }, true)).toBeUndefined();
  });

  it('keeps an explicitly exhausted model out until the next local quota reset', async () => {
    const router = new TraexAdaptiveRouter({ models: ['top', 'low'], cooldownMs: 1000, quotaResetHour: 6 }, join(temp(), 'health.json'));
    const beforeReset = new Date(2026, 10, 6, 5, 59, 0, 0).getTime();
    const resetAt = nextDailyQuotaResetMs(beforeReset, 6);
    expect(new Date(resetAt).getHours()).toBe(6);
    await router.quotaExhausted('top', beforeReset);
    expect(router.choose(['top', 'low'], new Set(), beforeReset + 1)).toBe('low');
    expect(router.choose(['top', 'low'], new Set(), resetAt + 1)).toBe('top');
    expect(isTraexDailyQuotaExhausted('Daily quota exhausted; lower priority when busy')).toBe(true);
    expect(isTraexDailyQuotaExhausted('429 retry limit')).toBe(false);
  });

  it('waits without inference, recovers the best model, and accepts cancellation', async () => {
    const router = new TraexAdaptiveRouter({ models: ['top', 'low'], cooldownMs: 1000 }, join(temp(), 'health.json'));
    let refreshed = 0;
    const admission = new TraexAdmission(router, async () => [{ model: 'top', displayName: 'top',
      loadPercent: ++refreshed < 3 ? 110 : 20, queueSize: refreshed < 3 ? 1 : undefined,
      quota: { state: 'unknown' }, efforts: ['xhigh'] }], 10);
    const notice = vi.fn();
    expect(await admission.select(new Set(), new AbortController().signal, notice)).toBe('top');
    expect(refreshed).toBe(1); expect(notice).not.toHaveBeenCalled();
    const aborted = new AbortController();
    const unavailable = new TraexAdmission(router, async () => { throw new Error('offline'); }, 10000);
    const pending = unavailable.select(new Set(), aborted.signal, () => aborted.abort());
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('merges simultaneous queue reports from separate sessions', async () => {
    const path = join(temp(), 'health.json');
    const a = new TraexAdaptiveRouter({ models: ['top','middle','low'], cooldownMs: 1000 }, path);
    const b = new TraexAdaptiveRouter(a.policy, path);
    await Promise.all([a.queued('top', 100), b.queued('middle', 100)]);
    expect(a.choose(a.policy.models, new Set(), 500)).toBe('low');
  });

  it('requires a new queue event belonging to this thread/process, after the last progress', () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const path = join(temp(), 'logs.sqlite'); const db = new DatabaseSync(path);
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,ts INTEGER,ts_nanos INTEGER,thread_id TEXT,process_uuid TEXT,feedback_log_body TEXT)');
    const insert = (id: number, tid: string | null, pid: string, body: string, ts = 2) => db.prepare('INSERT INTO logs VALUES(?,?,?,?,?,?)').run(id,ts,0,tid,pid,body);
    insert(1, 'mine', 'pid:42:x', 'request_wait_in_queue Your queue position is 90');
    const r = new TraexQueueReader('mine', 42, path);
    insert(2, 'other', 'pid:43:x', 'request_wait_in_queue Your queue position is 91');
    insert(3, 'mine', 'pid:42:x', 'load percent=111');
    insert(4, 'mine', 'pid:42:x', 'request_wait_in_queue Your queue position is 0');
    insert(5, 'mine', 'pid:42:x', 'request_wait_in_queue Your queue position is 10', 1);
    expect(r.poll(1500)).toBeUndefined();
    insert(6, 'mine', 'pid:43:x', 'request_wait_in_queue Your queue position is 99');
    expect(r.poll(1500)).toBeUndefined();
    insert(7, null, 'pid:42:x', 'request_wait_in_queue Your queue position is 8');
    expect(r.poll(1500)).toMatchObject({ id: 7, position: 8 });
    expect(r.poll(1500)).toBeUndefined();
    r.close(); db.close();
  });
});

describe('real runner adaptive protocol', () => {
  it.each(['queue', 'wrapped', 'exhausted', 'quota', 'cancel', 'completion-race', 'tools', 'load', 'waiting', 'coalesced'])('handles %s without replaying work or losing follow-up', async (mode) => {
    const dir = temp(), executable = join(dir, 'fake-traex.cjs'), calls = join(dir, 'calls.jsonl');
    mkdirSync(join(dir, 'cli'));
    writeFileSync(executable, `#!/usr/bin/env node
const fs=require('node:fs'),readline=require('node:readline'),{DatabaseSync}=require('node:sqlite');
if(process.argv[2]==='debug'){
if(process.env.ADAPTIVE_TEST_MODE==='waiting')process.exit(1);
const busy=process.env.ADAPTIVE_TEST_MODE==='load'&&!fs.existsSync(process.env.MODEL_TEST_CALLS);
const quota=process.env.ADAPTIVE_TEST_MODE==='quota'&&fs.existsSync(process.env.MODEL_TEST_CALLS)?{daily_quota:{exhausted:true}}:{};
process.stdout.write(JSON.stringify({models:['top','low'].map(slug=>({slug,visibility:'list',model_provider_id:'trae',supported_reasoning_levels:[{effort:'xhigh'}],business_metadata:{load:{load_percent:process.env.ADAPTIVE_TEST_MODE==='waiting'||busy&&slug==='top'?100:30,queue_size:process.env.ADAPTIVE_TEST_MODE==='waiting'?1:null},...(slug==='top'?quota:{})}}))}));process.exit(0);}
const db=new DatabaseSync(process.env.TRAE_HOME+'/cli/logs_2.sqlite');
db.exec('CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,ts INTEGER,ts_nanos INTEGER,thread_id TEXT,process_uuid TEXT,feedback_log_body TEXT)');
const mode=process.env.ADAPTIVE_TEST_MODE; let n=0; const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
const m=JSON.parse(line);if(!m.id)return; let result={};
if(m.method==='config/read')result={config:{}};
if(m.method==='model/list')result={data:[{model:'top'},{model:'low'}]};
if(m.method==='thread/start'||m.method==='thread/resume')result={thread:{id:'same-thread'}};
if(m.method==='turn/steer'){fs.appendFileSync(process.env.MODEL_TEST_CALLS,JSON.stringify({steer:m.params})+'\\n');result={turnId:'turn-'+n};}
if(m.method==='turn/start'){
const id='turn-'+(++n);fs.appendFileSync(process.env.MODEL_TEST_CALLS,JSON.stringify(m.params)+'\\n');
if(mode==='coalesced')process.stdout.write([{id:m.id,result:{turn:{id}}},{method:'item/completed',params:{threadId:'same-thread',item:{type:'agentMessage',id:'early-'+n,text:'first commentary',phase:'commentary'}}}].map(x=>JSON.stringify(x)).join('\\n')+'\\n');
else send({id:m.id,result:{turn:{id}}});
if(n===1 && mode==='tools'){send({method:'item/started',params:{threadId:'same-thread',item:{type:'commandExecution',id:'cmd-1',command:'fake tool'}}});setTimeout(()=>{send({method:'item/completed',params:{threadId:'same-thread',item:{type:'commandExecution',id:'cmd-1'}}});send({method:'turn/completed',params:{threadId:'same-thread',turn:{id,status:'completed'}}});},1300);}
if(n===1 && mode==='quota'){setTimeout(()=>send({method:'turn/completed',params:{threadId:'same-thread',turn:{id,status:'failed',error:{message:'Daily quota exhausted; lower priority when busy'}}}}),50);}
if(mode==='exhausted'||n===1 && !['load','coalesced','quota'].includes(mode))setTimeout(()=>{const now=Date.now();db.prepare('INSERT INTO logs(ts,ts_nanos,thread_id,process_uuid,feedback_log_body) VALUES(?,?,?,?,?)').run(Math.floor(now/1000),(now%1000)*1e6,mode==='wrapped'?null:'same-thread','pid:'+process.pid+':fake','Trae request_wait_in_queue Your queue position is 71');send({method:'hook/completed',params:{threadId:'same-thread',turnId:id,run:{}}});},600);
else if(!(n===1&&mode==='quota'))setTimeout(()=>{send({method:'item/completed',params:{threadId:'same-thread',item:{type:'agentMessage',id:'answer-'+n,text:'complete',phase:'final_answer'}}});send({method:'turn/completed',params:{threadId:'same-thread',turn:{id,status:'completed'}}});},50);
return;}
if(m.method==='turn/interrupt'){send({id:m.id,result:{}});send({method:'turn/completed',params:{threadId:'same-thread',turn:{id:'turn-'+n,status:mode==='completion-race'?'completed':'interrupted'}}});return;}
send({id:m.id,result});});
`, { mode: 0o700 });
    // 模拟真实 Hook 包装器：被 spawn 的 PID 与写 SQLite 的 app-server PID 不同。
    const wrapper = join(dir, 'wrapper.cjs');
    writeFileSync(wrapper, `#!/usr/bin/env node
const {spawn}=require('node:child_process');
const child=spawn(${JSON.stringify(executable)},process.argv.slice(2),{stdio:'inherit'});
process.on('SIGTERM',()=>child.kill('SIGTERM'));
child.on('exit',code=>process.exit(code??0));
`, { mode: 0o700 });
    const runner = spawn(process.execPath, ['--import','tsx',resolve('src/codex-app-runner.ts'),'--session-id','adaptive-session','--traex-bin',mode==='wrapped'?wrapper:executable,'--cwd',dir], {
      env: { ...process.env, SESSION_DATA_DIR: dir, TRAE_HOME: dir, TRAEX_ADAPTIVE_MODELS: 'top,low', TRAEX_ADAPTIVE_COOLDOWN_MS: '1000', MODEL_TEST_CALLS: calls, ADAPTIVE_TEST_MODE: mode }, stdio: ['pipe','pipe','pipe'],
    });
    let errors = '', output = ''; runner.stderr.on('data', x => { errors += x; }); runner.stdout.on('data', x => { output += x; });
    const state = () => sessionModelStatus(dir, 'adaptive-session');
    const markers = (kind: string) => [...output.matchAll(/\x1b\]777;botmux:(progress|final):([A-Za-z0-9+/=]+)\x07/g)]
      .filter(m => m[1] === kind).map(m => JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')));
    const send = (content: string) => runner.stdin.write('::botmux-codex-app:' + Buffer.from(JSON.stringify({type:'message',content})).toString('base64') + '\n');
    try {
      await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('ready'), { timeout: 15000 });
      send('original task');
      if (mode === 'exhausted') {
        await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('failed'), { timeout: 5000 });
        // 中间候选的 failed 不是整个请求结束；等待候选耗尽的最终消息。
        await vi.waitFor(() => expect(markers('final')).toHaveLength(1), { timeout: 15000 });
        expect(markers('final')[0].content).toContain('已停止自动重试');
        const requests = () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.model);
        expect(requests().map(row => row.model)).toEqual(['top', 'low']);
        // 超过冷却时间也没有第三次自动请求，只有新的用户输入才允许重新尝试。
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(requests()).toHaveLength(2);
        send('retry on explicit new input');
        await vi.waitFor(() => expect(markers('final')).toHaveLength(2), { timeout: 5000 });
        expect(requests().map(row => row.model)).toEqual(['top', 'low', 'top', 'low']);
        expect(new Set(requests().map(row => row.threadId))).toEqual(new Set(['same-thread']));
        return;
      }
      if (mode === 'waiting') {
        await vi.waitFor(() => expect(output).toContain('暂停请求'));
        expect(state().runtime?.selection).toBeUndefined();
        expect(state().runtime?.routing?.state).toBe('waiting');
        await vi.waitFor(() => expect(markers('progress')[0]?.content).toContain('尚未选定模型 · xhigh'));
        expect(markers('progress')[0].content).not.toContain('TraeX · top');
        runner.stdin.write('::botmux-codex-app:' + Buffer.from(JSON.stringify({type:'interrupt'})).toString('base64') + '\n');
        await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('failed'));
        expect(() => readFileSync(calls, 'utf8')).toThrow();
        return;
      }
      if (mode === 'coalesced') {
        await vi.waitFor(() => expect(markers('final')).toHaveLength(1));
        expect(markers('progress')[0].content).toContain('first commentary');
        expect(markers('progress')[0].content).toContain('TraeX · top · xhigh');
        expect(markers('progress')[0].content).not.toContain('尚未选定模型');
        expect(markers('final')[0].content).toContain('TraeX · top · xhigh');
        return;
      }
      if (mode === 'quota') {
        await vi.waitFor(() => expect(state().runtime?.selection?.model, errors).toBe('low'), { timeout: 5000 });
        await vi.waitFor(() => expect(state().runtime?.phase).toBe('completed'));
        const rows = readFileSync(calls, 'utf8').trim().split('\n').map(x => JSON.parse(x));
        expect(rows.filter(x => x.model).map(x => x.model)).toEqual(['top', 'low']);
        expect(markers('progress').some(m => m.content.includes('当日额度已耗尽'))).toBe(true);
        return;
      }
      if (mode === 'load') {
        await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('completed'), { timeout: 5000 });
        expect(state().runtime?.selection?.model).toBe('low');
        send('next question');
        await vi.waitFor(() => expect(state().runtime?.turnId).toBe('turn-2'));
        await vi.waitFor(() => expect(state().runtime?.phase).toBe('completed'));
        expect(state().runtime?.selection).toMatchObject({ model: 'top', effort: 'xhigh' });
        await vi.waitFor(() => expect(markers('final')).toHaveLength(2));
        expect(markers('final').map(m => m.content)).toEqual([
          expect.stringContaining('> **TraeX · low · xhigh'), expect.stringContaining('> **TraeX · top · xhigh'),
        ]);
        expect(markers('progress').map(m => m.content)).toEqual([
          expect.stringContaining('TraeX · low · xhigh'), expect.stringContaining('TraeX · top · xhigh'),
        ]);
        return;
      }
      await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('running'));
      if (mode === 'cancel') {
        runner.stdin.write('::botmux-codex-app:' + Buffer.from(JSON.stringify({type:'interrupt'})).toString('base64') + '\n');
        await vi.waitFor(() => expect(state().runtime?.phase).toBe('failed'));
        await new Promise(r => setTimeout(r, 1100));
        expect(readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1);
        return;
      }
      send('additional constraint');
      if (!['queue', 'wrapped'].includes(mode)) {
        await vi.waitFor(() => expect(state().runtime?.phase, errors).toBe('completed'), { timeout: 5000 });
        expect(state().runtime?.selection?.model).toBe('top');
        expect(readFileSync(calls,'utf8').trim().split('\n').map(x => JSON.parse(x)).filter(x => x.model)).toHaveLength(1);
        return;
      }
      await vi.waitFor(() => expect(state().runtime?.selection?.model, errors).toBe('low'), { timeout: 5000 });
      await vi.waitFor(() => expect(state().runtime?.phase).toBe('completed'));
      expect(state().runtime?.selection?.executor).toBe('traex');
      await new Promise(r => setTimeout(r, 1100)); send('next question');
      await vi.waitFor(() => expect(state().runtime?.turnId).toBe('turn-3'));
      await vi.waitFor(() => expect(state().runtime?.phase).toBe('completed'));
      expect(state().runtime?.selection?.model).toBe('top');
      const rows = readFileSync(calls, 'utf8').trim().split('\n').map(x => JSON.parse(x));
      expect(rows.filter(x => x.model).map(x => [x.threadId,x.model])).toEqual([['same-thread','top'],['same-thread','low'],['same-thread','top']]);
      expect(rows.find(x => x.steer)?.steer.input[0].text).toBe('additional constraint');
      expect(rows.filter(x => x.model)[1].input[0].text).toContain('不要重放');
      expect(rows.filter(x => x.model)[1].input[0].text).not.toContain('模型：');
      expect(markers('progress')[0].content).toContain('TraeX · top · xhigh');
      expect(markers('progress').some(m => m.content.includes('TraeX · low · xhigh'))).toBe(true);
      await vi.waitFor(() => expect(markers('final')).toHaveLength(2));
      expect(markers('final')[0].content).toContain('TraeX · low · xhigh');
      expect(markers('final')[1].content).toContain('TraeX · top · xhigh');
    } finally {
      runner.kill('SIGTERM');
      await new Promise<void>(r => runner.once('exit', () => r()));
    }
  }, 25000);
});
