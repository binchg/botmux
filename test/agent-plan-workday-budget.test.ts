/** 专属预算的官方回执有效期、并发通知幂等和选定话题干预。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const fixture=vi.hoisted(()=>({ root:'', send:vi.fn(), owner:['ou_fixture'] }));
vi.mock('../src/bot-registry.js',()=>({getBot:()=>({config:{env:{ARK_AGENT_PLAN_APP_ID:'cli_scope',
  ARK_AGENT_PLAN_ROOT:fixture.root,ARK_AGENT_PLAN_STICK_TO_MODEL:'1'}},resolvedAllowedUsers:fixture.owner})}));
vi.mock('../src/im/lark/client.js',()=>({sendUserMessage:fixture.send}));
import { notifyWorkdayBudgetCrossing } from '../src/services/agent-plan-budget-notify.js';
import { readWorkdayBudget, workdayBudgetHits } from '../src/services/agent-plan-workday-budget.js';
import { startAppRunnerPlanGuard } from '../src/services/app-runner-plan-guard.js';
import { makeTurn } from '../src/services/app-runner-protocol.js';

const now=Date.parse('2026-12-23T13:30:00+08:00');
const id='00000000-0000-0000-0000-000000000001', other='00000000-0000-0000-0000-000000000002';
const thread='00000000-0000-0000-0000-000000000003';
const budget = { schema:1, appId:'cli_scope', observedAt:now, reset:now+5*86400000, concurrent:3, recipient:id,
  day:{start:now-13.5*3600000,end:now+10.5*3600000,budget:64,used:157},
  hour:{start:now-30*60000,end:now+30*60000,budget:5,used:9} };
beforeEach(()=>{
  fixture.root=mkdtempSync(join(tmpdir(),'plan-workday-budget-'));
  fixture.owner=['ou_fixture'];
  fixture.send.mockReset().mockResolvedValue('om_fixture');
  writeFileSync(join(fixture.root,'workday-budget.json'),JSON.stringify(budget),{mode:0o600});
});
afterEach(()=>{rmSync(fixture.root,{recursive:true,force:true});vi.unstubAllEnvs();vi.useRealTimers();});

it('只接受同机器人、同时间窗口且采集新鲜的官方预算',()=>{
  const current=readWorkdayBudget(fixture.root,'cli_scope',now)!;
  expect(workdayBudgetHits(current,now).map(hit=>hit.kind)).toEqual(['day','hour']);
  expect(workdayBudgetHits(current,budget.hour.end).map(hit=>hit.kind)).toEqual(['day']);
  expect(readWorkdayBudget(fixture.root,'cli_other',now)).toBeUndefined();
  expect(readWorkdayBudget(fixture.root,'cli_scope',now+180001)).toBeUndefined();
});

it('两个同时超限的窗口合并成一条本人通知，回执落盘，后续检查不重发',async()=>{
  await Promise.all([notifyWorkdayBudgetCrossing('cli_scope',now),notifyWorkdayBudgetCrossing('cli_scope',now)]);
  expect(fixture.send).toHaveBeenCalledTimes(1);
  expect(fixture.send).toHaveBeenCalledWith('cli_scope','ou_fixture',expect.stringContaining('今日 $157.00 / $64.00 · 本小时 $9.00 / $5.00'));
  const dir=join(fixture.root,'workday-budget-events');
  const receipts=readdirSync(dir).filter(name=>name.endsWith('.result.json')).map(name=>JSON.parse(readFileSync(join(dir,name),'utf8')));
  expect(receipts).toHaveLength(2);
  expect(receipts.every(row=>row.status==='sent')).toBe(true);
});

it('权限名单不唯一时不发预算通知',async()=>{
  fixture.owner=['ou_a','ou_b'];
  await notifyWorkdayBudgetCrossing('cli_scope',now);
  expect(fixture.send).not.toHaveBeenCalled();
});

it('共享超限只对选定的并行话题在原轮提示，其他话题继续',async()=>{
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('ARK_AGENT_PLAN_APP_ID','cli_scope');
  const request=vi.fn().mockResolvedValue({});
  const parallel=vi.fn().mockResolvedValue({});
  const emit=vi.fn();
  const make=(sessionId:string, fn:typeof request)=>{
    const turn=makeTurn();
    turn.turnId='turn';
    return startAppRunnerPlanGuard({root:fixture.root,sessionId,threadId:thread,model:'sol',
      executor:'agent-plan-codex',turn,client:{request:fn} as any,emit});
  };
  const first=make(id,request), second=make(other,parallel);
  try{
    await vi.advanceTimersByTimeAsync(30_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('turn/steer',expect.objectContaining({threadId:thread,expectedTurnId:'turn'}));
    expect(parallel).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  } finally{first.close();second.close();}
});
