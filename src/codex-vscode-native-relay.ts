import { createInterface } from 'node:readline';
import { existsSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { codexThreadProxySocket, requestCodexThreadProxy } from './services/codex-thread-proxy-client.js';
import { CodexProxyRoutes } from './services/codex-thread-proxy-routes.js';
import { collectBotmuxSessionIdentities } from './services/session-store.js';
import { logger } from './utils/logger.js';

type Rpc = { id?: string | number; method?: string; params?: Record<string, unknown> };
type ThreadMetadata = { id?: string; name?: string | null; preview?: string };

logger.setSilent(true);
const home = homedir();
const control = realpathSync(join(home, '.codex/app-server-control/app-server-control.sock'));
const stat = statSync(control);
if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
  throw new Error('The 5090 Codex control socket is not private');
}
const configFile = join(home, '.config/botmux/codex-thread-proxy.json');
const externalConfig = join(home, '.config/botmux/external-codex.json');
const routes = new CodexProxyRoutes(existsSync(externalConfig) ? JSON.parse(readFileSync(externalConfig, 'utf8')) : {},
  join(home, '.local/state/botmux/codex-auto/registry.json'),
  existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')).threads : [],
  () => collectBotmuxSessionIdentities());
const socket = new WebSocket(`ws+unix://${control}:/`, { handshakeTimeout: 5000 });
socket.on('error', error => { process.stderr.write(`Codex 5090 connection: ${error.message}\n`); });
await new Promise<void>((resolve, reject) => {
  socket.once('open', resolve);
  socket.once('error', reject);
});
process.stderr.write('Codex IDE connected to the persistent Codex process on 5090.\n');

function write(value: unknown) {
  if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(value) + '\n');
}

let going = true;
const threadTitles = new Map<string, string>();
const metadataRequests = new Set<string | number>();
const retiredWrites = new Set(['turn/start', 'turn/steer', 'thread/unarchive', 'thread/fork']);

function showThread(thread: ThreadMetadata): void {
  if (!thread || typeof thread.id !== 'string') return;
  if (thread.name) threadTitles.set(thread.id, thread.name);
  const label = routes.isRetired(thread.id) ? '已停用' : routes.isProtected(thread.id) ? '原档只读' : undefined;
  if (!label) return;
  const name = thread.name || thread.preview?.slice(0, 48) || 'Codex 会话';
  thread.name = `${name} · ${label}`;
}

socket.on('message', bytes => {
  if (process.stdout.destroyed) return;
  const wire = bytes.toString();
  if (metadataRequests.size) {
    try {
      const message = JSON.parse(wire);
      if (metadataRequests.delete(message.id) && message.result) {
        if (message.result.thread) showThread(message.result.thread);
        if (Array.isArray(message.result.data)) message.result.data.forEach(showThread);
        write(message);
        return;
      }
    } catch { /* Keep unrelated protocol messages byte-for-byte intact. */ }
  }
  process.stdout.write(wire + '\n');
});
socket.on('close', () => {
  going = false;
  process.stdin.destroy();
});
process.stdout.on('error', () => socket.terminate());

async function submit(rpc: Rpc, threadId: string): Promise<void> {
  const clientId = rpc.params?.clientUserMessageId;
  const requestId = typeof clientId === 'string' && /^[\w-]{8,100}$/.test(clientId) ? clientId : randomUUID();
  const prefix = `/api/codex-sync/${threadId}`;
  const socketPath = codexThreadProxySocket();
  try {
    let receipt = await requestCodexThreadProxy(socketPath, prefix + '/native-start',
      { requestId, params: rpc.params });
    const deadline = Date.now() + 15 * 60_000;
    while (going && Date.now() < deadline) {
      if (receipt.nativeResult !== undefined) {
        write({ id: rpc.id, result: receipt.nativeResult });
        return;
      }
      if (receipt.phase === 'aborted' || (receipt.phase === 'finished' && !receipt.nativeResult)) break;
      await delay(1000);
      receipt = await requestCodexThreadProxy(socketPath, prefix + '/receipt?requestId=' + encodeURIComponent(requestId));
    }
    if (going) write({ id: rpc.id, error: { code: -32000, message: '5090 retained your message. Open this chat again to check the original turn.' } });
  } catch {
    if (going) write({ id: rpc.id, error: { code: -32000, message: '5090 could not confirm this message. Check the original chat before retrying.' } });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  for await (const line of lines) {
    if (!going || !line.trim()) continue;
    let rpc: Rpc;
    try { rpc = JSON.parse(line); } catch { continue; }
    const thread = rpc.params?.threadId;
    if (rpc.id !== undefined && typeof thread === 'string' && retiredWrites.has(rpc.method ?? '') && routes.isRetired(thread)) {
      write({ id: rpc.id, error: { code: -32000, message: '此归档副本已停用，只保留历史。' } });
    } else if (rpc.id !== undefined && (rpc.method === 'turn/start' || rpc.method === 'turn/steer') &&
      typeof thread === 'string' && routes.isProtected(thread)) {
      const copies = routes.list().filter(route => route.sourceThreadId === thread && route.codexHome === join(home, '.codex'));
      const title = copies.length === 1 ? threadTitles.get(copies[0].threadId) : undefined;
      const message = title ? `导入原档只读，请打开「${title}」继续。` : '导入原档只读，请打开已有的续聊会话。';
      write({ id: rpc.id, error: { code: -32000, message } });
    } else if (rpc.id !== undefined && rpc.method === 'turn/start' && typeof thread === 'string' &&
      routes.list().some(route => route.threadId === thread && route.codexHome === join(home, '.codex'))) {
      void submit(rpc, thread);
    } else {
      if (rpc.id !== undefined && ['thread/list', 'thread/read', 'thread/resume'].includes(rpc.method ?? '')) metadataRequests.add(rpc.id);
      await new Promise<void>((resolve, reject) => socket.send(line, error => error ? reject(error) : resolve()));
    }
  }
} finally {
  going = false;
  lines.close();
  socket.close();
}
