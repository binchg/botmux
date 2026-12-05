import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { FollowupCheckpoint } from './external-codex-bridge.js';
import { parseCodexQuota } from './codex-quota.js';
import { CodexAppServerProbe } from './codex-app-threads.js';

interface OriginalThread {
  id?: string;
  path?: string;
  status?: { type?: string };
}

class CodexRpcError extends Error {}

export function sameOriginalThread(value: OriginalThread | undefined, threadId: string, rolloutPath: string): boolean {
  try {
    return matchesFile(value, threadId, statSync(rolloutPath, { bigint: true }));
  } catch { return false; }
}

function matchesFile(value: OriginalThread | undefined, threadId: string, expected: { dev: bigint; ino: bigint }): boolean {
  if (value?.id !== threadId || typeof value.path !== 'string') return false;
  const actual = statSync(value.path, { bigint: true });
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

async function reopenCodexArchive(client: DurableCodexConnection, home: string, threadId: string, archivedPath: string): Promise<OriginalThread> {
  try {
    return (await client.request('thread/unarchive', { threadId })).thread;
  } catch (error) {
    if (!(error instanceof CodexRpcError) || !/must be in archived directory/i.test(error.message)) throw error;
    // Codex compares archive directory names lexically. Reopen through the
    // official metadata API under the alias in the verified thread record.
    const archiveHome = dirname(dirname(archivedPath));
    const canonical = statSync(home, { bigint: true });
    const alias = statSync(archiveHome, { bigint: true });
    if (canonical.dev !== alias.dev || canonical.ino !== alias.ino) throw error;
    const binary = join(home, 'packages', 'app-server-daemon', 'current', 'bin', 'codex');
    const metadata = new CodexAppServerProbe(binary, process.cwd(), { ...process.env, CODEX_HOME: archiveHome });
    try {
      await metadata.initialize(5000);
      return (await metadata.withTimeout(metadata.request('thread/unarchive', { threadId }), 10000, 'unarchive')).thread;
    } finally { metadata.close(); }
  }
}

class DurableCodexConnection {
  private nextId = 1;

  constructor(private socket: WebSocket) {}

  request(method: string, params?: object, timeoutMs = 8000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const dispose = () => {
        clearTimeout(timer);
        this.socket.off('message', onMessage);
        this.socket.off('close', onClose);
      };
      const onClose = () => { dispose(); reject(new Error('Codex durable connection closed')); };
      const onMessage = (data: WebSocket.RawData) => {
        let response: any;
        try { response = JSON.parse(data.toString()); } catch { return; }
        if (response.id !== id) return;
        dispose();
        if (response.error) reject(new CodexRpcError(`Codex durable ${method}: ${response.error.message ?? 'request rejected'}`));
        else resolve(response.result);
      };
      const timer = setTimeout(() => { dispose(); reject(new Error(`Codex durable ${method} timed out`)); }, timeoutMs);
      this.socket.on('message', onMessage);
      this.socket.once('close', onClose);
      this.socket.send(JSON.stringify({ id, method, params }), error => {
        if (error) { dispose(); reject(error); }
      });
    });
  }

  notify(method: string): void {
    this.socket.send(JSON.stringify({ method }));
  }
}

/** Reuse the official per-library daemon for an explicitly authorized original. */
export async function submitToOriginalCodexDaemon(home: string, threadId: string, rolloutPath: string, text: string,
  checkpoint: FollowupCheckpoint, clientUserMessageId?: string, steer = false): Promise<boolean> {
  return submitNativeTurnToOriginalCodexDaemon(home, threadId, rolloutPath,
    { threadId, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId: clientUserMessageId ?? randomUUID() },
    (submitted, turnId) => submitted === undefined ? checkpoint() : checkpoint(submitted, turnId), steer);
}

async function withOriginalCodex<T>(home: string, run: (client: DurableCodexConnection) => Promise<T>): Promise<T | undefined> {
  let path: string;
  try {
    path = realpathSync(join(home, 'app-server-control', 'app-server-control.sock'));
    const stat = statSync(path);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const socket = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: 4000 });
  socket.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const client = new DurableCodexConnection(socket);
    await client.request('initialize', {
      clientInfo: { name: 'botmux-original-thread', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized');
    return await run(client);
  } finally { socket.close(); }
}

/** Query only quota windows from the same desktop account as the original thread. */
export function readOriginalCodexQuota(home: string) {
  return withOriginalCodex(home, async client =>
    parseCodexQuota(await client.request('account/rateLimits/read', undefined, 5000)));
}

export async function submitNativeTurnToOriginalCodexDaemon(home: string, threadId: string, rolloutPath: string,
  params: Record<string, unknown>, checkpoint: (submitted?: boolean, turnId?: string, result?: unknown) => void, steer = false): Promise<boolean> {
  if (params.threadId !== threadId || !Array.isArray(params.input) || typeof params.clientUserMessageId !== 'string') return false;
  return (await withOriginalCodex(home, async client => {
    const file = statSync(rolloutPath, { bigint: true });
    const read = await client.request('thread/read', { threadId, includeTurns: false });
    let thread: OriginalThread = read?.thread;
    if (!matchesFile(thread, threadId, file)) return false;
    // An explicit new message can reopen a working copy without changing its
    // thread ID. Protected imports never reach this submitter.
    if (basename(dirname(rolloutPath)) === 'archived_sessions') {
      thread = await reopenCodexArchive(client, home, threadId, thread.path!);
      if (!matchesFile(thread, threadId, file)) return false;
    }
    let status = thread.status?.type;
    if (status === 'notLoaded') {
      const resumed = await client.request('thread/resume', { threadId, excludeTurns: true, persistExtendedHistory: true }, 45_000);
      if (!matchesFile(resumed?.thread, threadId, file)) return false;
      status = resumed.thread.status?.type;
    }
    if (steer && status === 'active') {
      const latest = await client.request('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' });
      const active = latest?.data?.[0];
      if (active?.status !== 'inProgress' || typeof active.id !== 'string') return false;
      checkpoint();
      try {
        const result = await client.request('turn/steer', {
          threadId, expectedTurnId: active.id, input: params.input, clientUserMessageId: params.clientUserMessageId,
        });
        if (result?.turnId !== active.id) throw new Error('Codex did not confirm the active turn');
        // The IDE called turn/start and expects the turn itself in its reply.
        checkpoint(true, active.id, { turn: active });
        return true;
      } catch (error) {
        // A precondition rejection guarantees this input did not enter the turn.
        if (error instanceof CodexRpcError && /no active turn to steer|expected active turn id/i.test(error.message)) {
          checkpoint(false);
          return false;
        }
        throw error;
      }
    }
    if (status !== 'idle') throw new Error('Codex original thread is not idle; follow-up retained');
    checkpoint();
    const started = await client.request('turn/start', params, 90_000);
    if (typeof started?.turn?.id !== 'string') throw new Error('Codex did not confirm the original turn; follow-up retained');
    checkpoint(true, started.turn.id, started);
    return true;
  })) ?? false;
}
