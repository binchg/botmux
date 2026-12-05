import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { CodexThreadProxy } from '../src/services/codex-thread-proxy.js';
import { CodexProxyRoutes } from '../src/services/codex-thread-proxy-routes.js';
import type { FollowupCheckpoint } from '../src/services/external-codex-bridge.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-thread-proxy-'));
  dirs.push(dir);
  const rolloutPath = join(dir, 'history.jsonl');
  writeFileSync(rolloutPath, '');
  const thread = {threadId:'original',rolloutPath,codexHome:dir,cwd:dir,bot:'Nene',title:'Original'};
  const state = join(dir, 'state.json');
  const event = (type: string, turn_id: string, last_agent_message?: string) =>
    JSON.stringify({type:'event_msg',payload:{type,turn_id,last_agent_message}})+'\n';
  return {dir,thread,state,event};
}

it('serializes two clients on the same original and keeps repeat submissions idempotent across restart', async () => {
  const {thread,state,event} = fixture();
  const submit = vi.fn(async (_home: string, id: string, _path: string, _text: string, checkpoint: FollowupCheckpoint, requestId?: string) => {
    expect(id).toBe('original');
    checkpoint();
    const turn = 'turn-' + requestId;
    appendFileSync(thread.rolloutPath, event('task_started', turn));
    checkpoint(true, turn);
    return true;
  });
  const proxy = new CodexThreadProxy([thread], state, submit);
  proxy.enqueue('original','vscode-0001','first');
  proxy.enqueue('original','feishu-0002','second');
  await Promise.all([proxy.tick(), proxy.tick()]);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(proxy.status('original')).toMatchObject({phase:'running',queued:1});
  expect(proxy.enqueue('original','vscode-0001','different')).toEqual({conflict:true});
  const restored = new CodexThreadProxy([thread], state, submit);
  expect(restored.enqueue('original','vscode-0001','first')).toMatchObject({status:'accepted',phase:'running'});
  await restored.tick();
  expect(submit).toHaveBeenCalledTimes(1);
  appendFileSync(thread.rolloutPath, event('task_complete','turn-vscode-0001','done'));
  await restored.tick();
  await restored.tick();
  expect(submit.mock.calls.map(call => call[5])).toEqual(['vscode-0001','feishu-0002']);
  expect(restored.receipt('original','vscode-0001')).toMatchObject({phase:'finished'});
  expect(JSON.parse(readFileSync(state, 'utf8'))[0].text).toBeUndefined();
});

it('recovers a lost acknowledgement only from the exact durable client ID', async () => {
  const {thread,state,event,dir} = fixture();
  const submit = vi.fn(async (_home: string, _id: string, _path: string, _text: string, checkpoint: FollowupCheckpoint) => {
    checkpoint();
    throw Error('lost response');
  });
  let proxy = new CodexThreadProxy([thread], state, submit);
  proxy.enqueue('original','unknown-0001','same text');
  await proxy.tick();
  proxy = new CodexThreadProxy([thread], state, submit);
  const db = new DatabaseSync(join(dir,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_type TEXT, item_json TEXT)');
  const insert = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?)');
  insert.run('original','unrelated','userMessage',JSON.stringify({clientId:'separate-request',content:'same text'}));
  insert.run('original','accepted-turn','userMessage',JSON.stringify({clientId:'unknown-0001'}));
  db.close();
  appendFileSync(thread.rolloutPath, event('task_started','accepted-turn') + event('task_complete','accepted-turn','finished'));
  await proxy.tick();
  expect(proxy.receipt('original','unknown-0001')).toMatchObject({phase:'finished',turnId:'accepted-turn'});
  expect(submit).toHaveBeenCalledTimes(1);
});

it('steers multiple inputs onto one live turn and completes every exact receipt once', async () => {
  const {thread,state,event} = fixture();
  const submit = vi.fn(async (_home: string, _id: string, _path: string, _text: string,
    checkpoint: FollowupCheckpoint, _requestId?: string, steer?: boolean) => {
    checkpoint();
    if (!steer) appendFileSync(thread.rolloutPath, event('task_started', 'active-turn'));
    checkpoint(true, 'active-turn');
    return true;
  });
  const proxy = new CodexThreadProxy([thread], state, submit);
  proxy.enqueue('original','initial-0001','start');
  await proxy.tick();
  proxy.enqueue('original','queued-0002','plain queue');
  proxy.enqueue('original','feishu-0003','steer while active',true);
  proxy.enqueue('original','feishu-0004','another steer',true);
  await Promise.all([proxy.tick(), proxy.tick()]);
  await proxy.tick();
  expect(submit.mock.calls.map(call => [call[5], call[6]])).toEqual([
    ['initial-0001', false], ['feishu-0003', true], ['feishu-0004', true],
  ]);
  expect(proxy.receipt('original','feishu-0004')).toMatchObject({phase:'running',turnId:'active-turn'});
  expect(proxy.receipt('original','queued-0002')).toMatchObject({phase:'queued'});
  expect(proxy.enqueue('original','feishu-0004','another steer',true)).toMatchObject({phase:'running'});
  appendFileSync(thread.rolloutPath, event('task_complete','active-turn','done'));
  await proxy.tick();
  for (const id of ['initial-0001', 'feishu-0003', 'feishu-0004']) {
    expect(proxy.receipt('original',id)).toMatchObject({phase:'finished',turnId:'active-turn'});
  }
  expect(submit).toHaveBeenCalledTimes(4);
});

it('preserves the official IDE turn fields and returns the real Codex acknowledgement', async () => {
  const {thread,state} = fixture();
  const plain = vi.fn(async () => false);
  const nativeResult = { turn: { id:'native-turn', status:'inProgress', items:[] } };
  const native = vi.fn(async (_home: string, id: string, _path: string,
    params: Record<string, unknown>, checkpoint: (submitted?: boolean, turnId?: string, result?: unknown) => void) => {
    expect(id).toBe('original');
    expect(params).toEqual({threadId:'original',clientUserMessageId:'native-request-0001',model:'gpt-6.2-sol',
      input:[{type:'text',text:'**Markdown**',text_elements:[{byteRange:{start:2,end:10}}]},
             {type:'localImage',path:'/example/image.png'}]});
    checkpoint();
    checkpoint(true, 'native-turn', nativeResult);
    return true;
  });
  const proxy = new CodexThreadProxy([thread], state, plain, native);
  proxy.enqueueNative('original','native-request-0001',{
    threadId:'original', model:'gpt-6.2-sol',
    input:[{type:'text',text:'**Markdown**',text_elements:[{byteRange:{start:2,end:10}}]},
           {type:'localImage',path:'/example/image.png'}],
  });
  await proxy.tick();
  expect(plain).not.toHaveBeenCalled();
  expect(native).toHaveBeenCalledTimes(1);
  expect(proxy.receipt('original','native-request-0001')).toMatchObject({phase:'running',nativeResult});
});

it('discovers existing topic bindings as they appear, excluding protected and Botmux-managed sessions', () => {
  const { dir, thread } = fixture();
  const registry = join(dir, 'registry.json');
  const exclude = new Set<string>();
  const cfg = { enabled: true, mode: 'auto', larkAppId: 'nene-app', chatId: 'group',
    codexHomes: [dir], proxyCodexHomes: [dir], protectedThreadIds: ['imported'], retiredThreadIds: ['retired'] };
  const routes = new CodexProxyRoutes(cfg, registry, [{ ...thread, threadId: 'retired' }], () => exclude);
  mkdirSync(join(dir, 'sessions'));
  const add = (id: string, extra: object = {}) => {
    const rolloutPath = join(dir, 'sessions', `${id}.jsonl`);
    writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
    return { ...thread, threadId: id, rolloutPath, rootMessageId: `topic-${id}`, larkAppId: 'nene-app', chatId: 'group', ...extra };
  };
  expect(routes.list()).toEqual([]);
  const original = add('original');
  const imported = add('imported');
  const retired = add('retired');
  const managed = add('managed');
  const other = add('other', { larkAppId: 'chenchen-app' });
  exclude.add('managed');
  writeFileSync(registry, JSON.stringify({ bindings: { original, imported, retired, managed, other } }));
  expect(routes.list().map(route => route.threadId)).toEqual(['original']);
  writeFileSync(registry, JSON.stringify({ bindings: { original, duplicate: add('duplicate', { rootMessageId: original.rootMessageId }) } }));
  expect(routes.list()).toEqual([]);
});

it('steers an IDE follow-up while another topic starts independently', async () => {
  const { thread, state } = fixture();
  const next = { ...thread, threadId: 'another' };
  const plain = vi.fn(async (_home: string, id: string, _path: string, _text: string, checkpoint: FollowupCheckpoint) => {
    checkpoint(true, 'turn-' + id);
    return true;
  });
  const native = vi.fn(async (_home: string, id: string, _path: string, _params: Record<string, unknown>,
    checkpoint: (submitted?: boolean, turnId?: string, result?: unknown) => void, steer?: boolean) => {
    expect(steer).toBe(true);
    checkpoint(true, 'turn-' + id, { turn: { id: 'turn-' + id } });
    return true;
  });
  const proxy = new CodexThreadProxy([thread, next], state, plain, native);
  proxy.enqueue('original', 'feishu-start', 'start');
  await proxy.tick();
  proxy.enqueue('another', 'feishu-other', 'independent');
  proxy.enqueueNative('original', 'vscode-followup', { input: [{ type: 'text', text: 'steer' }] });
  await proxy.tick();
  expect(proxy.receipt('original', 'vscode-followup')).toMatchObject({ phase: 'running', turnId: 'turn-original' });
  expect(proxy.receipt('another', 'feishu-other')).toMatchObject({ phase: 'running', turnId: 'turn-another' });
});

it('continues reading the same rollout after unarchive, before the topic registry is updated', () => {
  const { dir, thread } = fixture();
  const name = 'rollout-2026-12-05T20-00-00-original.jsonl';
  const archive = join(dir, 'archived_sessions', name);
  const sessionDir = join(dir, 'sessions', '2026', '12', '05');
  mkdirSync(join(dir, 'archived_sessions'));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(archive, JSON.stringify({ type: 'session_meta', payload: { id: thread.threadId } }) + '\n');
  const registry = join(dir, 'registry.json');
  const binding = { ...thread, rolloutPath: archive, rootMessageId: 'topic', larkAppId: 'app', chatId: 'chat' };
  writeFileSync(registry, JSON.stringify({ bindings: { original: binding } }));
  const routes = new CodexProxyRoutes({ enabled: true, mode: 'auto', larkAppId: 'app', chatId: 'chat',
    codexHomes: [dir], proxyCodexHomes: [dir] }, registry, [], () => new Set());
  expect(routes.list()[0].rolloutPath).toBe(archive);
  const active = join(sessionDir, name);
  renameSync(archive, active);
  expect(routes.list()[0].rolloutPath).toBe(active);
  writeFileSync(archive, JSON.stringify({ type: 'session_meta', payload: { id: 'unrelated' } }) + '\n');
  expect(routes.list()[0].rolloutPath).toBe(active);
});
