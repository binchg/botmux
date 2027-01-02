import * as globals from '../src/global-config.js';
import * as registry from '../src/bot-registry.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import * as sessions from '../src/services/session-store.js';
import * as workers from '../src/core/worker-pool.js';
import * as probe from '../src/services/codex-app-threads.js';
import * as cards from '../src/services/session-model-card-refresh.js';
import { registerSessionModelApi } from '../src/core/session-model-api.js';
import { startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { readSessionModel, writeSessionModel, writeSessionModelRuntime } from '../src/services/session-model-store.js';
let dir: string, previous: string, server: IpcServerHandle;
beforeEach(async () => {
  // 测试目录由夹具提供，不继承启动本测试的机器人路由候选池。
  vi.stubEnv('MIXED_MODEL_ROUTES_FILE', '');
  previous = config.session.dataDir; dir = mkdtempSync(join(tmpdir(), 'botmux-model-api-')); config.session.dataDir = dir;
  sessions.init('model-test'); workers.setActiveSessionsRegistry(new Map()); registerSessionModelApi('model-test');
  vi.spyOn(probe, 'listCodexAppModels').mockResolvedValue([{ model: 'synthetic-a', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' },{ reasoningEffort: 'xhigh' }], serviceTiers: [{ id: 'priority' }] }]);
  server = await startIpcServer(0);
});
afterEach(async () => { await server?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); sessions.init(); workers.setActiveSessionsRegistry(new Map()); config.session.dataDir = previous; rmSync(dir, { recursive: true, force: true }); });
function session() { const s = sessions.createSession('chat', 'root', 'synthetic'); Object.assign(s, {larkAppId:'model-test',cliId:'codex-app',workingDir:dir}); sessions.updateSession(s); return s; }
it('混合目录只从目标会话的机器人环境读取，守护进程无需共享提供方环境', async () => {
  const a = session(), path = join(dir, 'mixed.json');
  writeFileSync(path, JSON.stringify({ version: 1, routes: [
    { executor: 'ark', model: 'ep-real', policyModel: 'gpt-6-astra', effort: 'xhigh' },
  ] }));
  vi.spyOn(workers, 'findActiveBySessionId').mockReturnValue({ session: a,
    initConfig: { env: { MIXED_MODEL_ROUTES_FILE: path } } } as any);
  const response = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${a.sessionId}/model/list`);
  expect(response.status).toBe(200);
  expect((await response.json()).models).toMatchObject([{ model: 'ark:ep-real', executor: 'ark' }]);
  expect(probe.listCodexAppModels).not.toHaveBeenCalled();
});
async function update(id: string, body: unknown) { const r = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${id}/model`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}); return { code:r.status, body:await r.json() }; }
it('休眠会话可读套餐队列和模型，个人 Codex 选择失败且不探测个人目录', async () => {
  const appId = 'cli_agentplan', a = session(), path = join(dir, 'plan-routes.json');
  a.larkAppId = appId;
  sessions.updateSession(a);
  registerSessionModelApi(appId);
  writeFileSync(path, JSON.stringify({ version: 1, routes: [
    { executor: 'deepseek-harness', model: 'flash', policyModel: 'flash', effort: 'none' },
    { executor: 'agent-plan-codex', model: 'sol', policyModel: 'sol', effort: 'high' },
  ] }));
  vi.spyOn(registry, 'getAllBots').mockReturnValue([{ config: { larkAppId: appId, env: {
    ARK_AGENT_PLAN_ROOT: dir, ARK_AGENT_PLAN_APP_ID: appId, ARK_AGENT_PLAN_DENY_PERSONAL_CODEX: '1',
    MIXED_MODEL_ROUTES_FILE: path, MIXED_MODEL_HEALTH_FILE: join(dir, 'health.json'),
  } } } as ReturnType<typeof registry.getAllBots>[number]]);
  const url = `http://127.0.0.1:${server.port}/api/sessions/${a.sessionId}/model`;
  expect(await (await fetch(`${url}/routes`)).json()).toMatchObject({ ok: true, selected: 'deepseek-harness:flash' });
  expect(await (await fetch(`${url}/list?executor=codex-app`)).json()).toMatchObject({ ok: true, mixed: true,
    models: [{ executor: 'deepseek-harness' }, { executor: 'agent-plan-codex' }] });
  expect((await update(a.sessionId, { executor: 'codex-app', model: 'synthetic-a' })).code).toBe(409);
  expect((await update(a.sessionId, { executor: 'agent-plan-codex', model: 'agent-plan-codex:sol', effort: 'high' })).code).toBe(200);
  expect(probe.listCodexAppModels).not.toHaveBeenCalled();
});
it('only queues the legacy target for safe idle reload, without changing other session records', async () => {
  const a = session(), b = session(), send = vi.fn(); vi.spyOn(workers,'findActiveBySessionId').mockImplementation(id => id===a.sessionId ? {session:a,worker:{send,killed:false}} as any : undefined);
  const r = await update(a.sessionId,{model:'synthetic-a',effort:'xhigh',serviceTier:'priority'});
  expect(r.code).toBe(200); expect(r.body.status).toBe('pending_runner_reload'); expect(send).toHaveBeenCalledExactlyOnceWith({type:'reload_app_runner_when_idle'});
  expect(readSessionModel(dir,b.sessionId)).toBeUndefined(); expect(sessions.getSession(a.sessionId)).toEqual(a);
  writeSessionModelRuntime(dir,{sessionId:a.sessionId,pid:process.pid,phase:'ready'}); send.mockClear();
  expect((await update(a.sessionId,{effort:'high'})).body.status).toBe('pending_next_turn'); expect(send).not.toHaveBeenCalled(); expect(readSessionModel(dir,a.sessionId)?.serviceTier).toBe('priority');
});
it.each(['foreign','closed','adopted','other-cli','bad-effort'])('rejects %s before persisting a change', async kind => {
  const a=session(); if(kind==='foreign')a.larkAppId='another'; if(kind==='closed')a.status='closed'; if(kind==='other-cli')a.cliId='codex'; sessions.updateSession(a);
  if(kind==='adopted')vi.spyOn(workers,'findActiveBySessionId').mockReturnValue({session:a,adoptedFrom:{}} as any);
  const r=await update(a.sessionId,{model:'synthetic-a',effort:kind==='bad-effort'?'unsupported':'xhigh'});
  expect(r.code).toBe(409); expect(readSessionModel(dir,a.sessionId)).toBeUndefined();
});
it('rejects a session closed while the model catalog was being read', async () => {
  const a=session(); vi.mocked(probe.listCodexAppModels).mockImplementation(async()=>{sessions.closeSession(a.sessionId);return [{model:'synthetic-a',defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}];});
  expect((await update(a.sessionId,{model:'synthetic-a'})).code).toBe(409); expect(readSessionModel(dir,a.sessionId)).toBeUndefined();
});
it('uses the requested executor catalog and current runtime for executor-only and speed-only changes', async () => {
  vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_other');
  vi.stubEnv('TRAEX_COMPANY_MENU_APP_ID', 'cli_other');
  const a=session();
  writeSessionModelRuntime(dir,{sessionId:a.sessionId,pid:process.pid,phase:'completed',selection:{model:'synthetic-a',effort:'xhigh',serviceTier:'priority',executor:'codex-app'}});
  const r=await update(a.sessionId,{executor:'traex'});
  expect(r.code).toBe(200);
  expect(probe.listCodexAppModels).toHaveBeenLastCalledWith({codexBin:'traex',cwd:dir});
  expect(readSessionModel(dir,a.sessionId)).toMatchObject({executor:'traex',model:'synthetic-a',effort:'xhigh',serviceTier:'default'});
  vi.mocked(probe.listCodexAppModels).mockResolvedValue([{model:'synthetic-a',defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'xhigh'}],serviceTiers:[]}]);
  expect((await update(a.sessionId,{serviceTier:'priority'})).code).toBe(409);
  expect(readSessionModel(dir,a.sessionId)?.serviceTier).toBe('default');
});

it('reloads only owned active Codex-family sessions for explicit global consent', async () => {
  vi.spyOn(globals,'readGlobalConfig').mockReturnValue({hookTrust:'always'});
  const live = ['codex-app','codex','traex','claude-code'].map(cliId=>({session:{...session(),cliId},worker:{send:vi.fn(),killed:false}}));
  const foreign={session:{...session(),larkAppId:'foreign'},worker:{send:vi.fn(),killed:false}};
  const adopted={session:session(),worker:{send:vi.fn(),killed:false},adoptedFrom:{}};
  vi.spyOn(workers,'listActiveSessions').mockReturnValue([...live,foreign,adopted] as any);
  const r=await fetch(`http://127.0.0.1:${server.port}/api/hooks/reload`,{method:'POST'});
  expect(r.status).toBe(200);expect((await r.json()).queued).toHaveLength(3);
  for(const target of live.slice(0,3)) expect(target.worker.send).toHaveBeenCalledExactlyOnceWith({type:'reload_app_runner_when_idle'});
  for(const target of [live[3],foreign,adopted]) expect(target.worker.send).not.toHaveBeenCalled();
  for(const target of live) expect(readSessionModel(dir,target.session.sessionId)).toBeUndefined();
});

it('定向恢复旧运行器升级时，已生效且运行中的会话不会收到重复消息或提前重载', async () => {
  vi.spyOn(globals,'readGlobalConfig').mockReturnValue({ hookTrust: 'always' });
  const s = session(), worker = { send: vi.fn(), killed: false };
  const live = { session: s, larkAppId: s.larkAppId, worker };
  vi.spyOn(workers,'listActiveSessions').mockReturnValue([live] as any);
  writeFileSync(join(dir, 'session-card-customization.json'), '{"bots":{"model-test":{"codexModelMenu":true}}}');
  const wanted = writeSessionModel(dir, s.sessionId, { executor: 'codex-app', hookTrust: 'always',
    model: 'gpt-6.3-astra', effort: 'ultra', serviceTier: 'priority' });
  writeSessionModelRuntime(dir, { sessionId: s.sessionId, threadId: 't', turnId: 'r', pid: process.pid,
    selection: wanted, phase: 'running', revision: wanted.revision });
  const r = await fetch(`http://127.0.0.1:${server.port}/api/hooks/reload?sessionId=${s.sessionId}`, { method: 'POST' });
  expect((await r.json()).queued).toEqual([s.sessionId]);
  expect(worker.send).not.toHaveBeenCalled();
  worker.killed = true;
});

it('定向重载只排队指定会话，拒绝跨机器人目标', async () => {
  const refresh = vi.spyOn(cards, 'requestSessionModelCardRefresh').mockImplementation(() => {});
  vi.spyOn(globals,'readGlobalConfig').mockReturnValue({hookTrust:'always'});
  const first = {session:session(),worker:{send:vi.fn(),killed:false}};
  const second = {session:session(),worker:{send:vi.fn(),killed:false}};
  vi.spyOn(workers,'listActiveSessions').mockReturnValue([first,second] as any);
  const result = await fetch(`http://127.0.0.1:${server.port}/api/hooks/reload?sessionId=${first.session.sessionId}`,{method:'POST'});
  expect(result.status).toBe(200);
  expect((await result.json()).queued).toEqual([first.session.sessionId]);
  expect(first.worker.send).toHaveBeenCalledExactlyOnceWith({type:'reload_app_runner_when_idle'});
  expect(second.worker.send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith('model-test', first.session.sessionId),
    { timeout: 5000, interval: 100 });
  const foreign = session();
  foreign.larkAppId = 'foreign';
  sessions.updateSession(foreign);
  const rejected = await fetch(`http://127.0.0.1:${server.port}/api/hooks/reload?sessionId=${foreign.sessionId}`,{method:'POST'});
  expect(rejected.status).toBe(409);
});
