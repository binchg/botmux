import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { JsonObject, PendingRequest } from './app-runner-types.js';
import { asError } from './app-runner-protocol.js';

/** app-server 子进程的 JSON-RPC 传输；来自原运行器传输层。 */
export class AppServerClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private stdoutBuffer = '';
  private pending = new Map<number, PendingRequest>();
  private notificationHandlers: Array<(msg: JsonObject) => void> = [];
  private requestHandlers: Array<(msg: JsonObject) => boolean> = [];
  private lastStderr = '';
  private fatalError?: Error;
  private serverVersion?: string;
  private closeHandlers = new Set<() => void>();

  constructor(private readonly codexBin: string, private readonly cwd: string, env: NodeJS.ProcessEnv = process.env,
    private readonly argv = ['app-server', '--listen', 'stdio://'], private readonly stderrInErrors = true) {
    this.child = spawn(codexBin, argv, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.setEncoding('utf8').on('data', chunk => this.onStdout(chunk));
    this.child.stdin.on('error', err => this.failAll(new Error(`Codex app-server stdin error: ${err.message}`)));
    this.child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      this.lastStderr = (this.lastStderr + text).slice(-8000);
      if (this.stderrInErrors && process.env.BOTMUX_CODEX_APP_DEBUG === '1') process.stderr.write(text);
    });
    this.child.on('error', err => {
      const hint = (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? '\nHint: install the Codex CLI, or set cliPathOverride to the Codex App bundled binary, for example /Applications/Codex.app/Contents/Resources/codex.'
        : '';
      this.failAll(new Error(`Failed to start Codex app-server with "${codexBin}": ${err.message}${hint}`));
    });
    this.child.on('exit', (code, signal) => {
      const err = this.fatalError ?? new Error(`Codex app-server exited (code=${code}, signal=${signal})${this.stderrInErrors && this.lastStderr ? `\n${this.lastStderr}` : ''}`);
      this.failAll(err);
    });
  }

  get pid(): number | undefined { return this.child.pid; }
  get connected(): boolean { return !this.fatalError; }

  /** 当前轮可以立即获知连接结束，退出监听不会驻留到后续轮次。 */
  onClose(handler: () => void): () => void {
    if (this.fatalError) { handler(); return () => {}; }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onNotification(handler: (msg: JsonObject) => void): void {
    this.notificationHandlers.push(handler);
  }

  onRequest(handler: (msg: JsonObject) => boolean): void {
    this.requestHandlers.push(handler);
  }

  async initialize(): Promise<void> {
    const initialized = await this.request('initialize', {
      clientInfo: { name: 'botmux-codex-app', version: '0.0.0' },
      capabilities: { experimentalApi: true },
    });
    if (typeof initialized?.userAgent === 'string') {
      this.serverVersion = /^[^/\s]+\/(\d+\.\d+\.\d+[^\s]*)/.exec(initialized.userAgent)?.[1];
    }
    this.notify('initialized');
  }

  /** 只有启动器确实加载了不同版本，才交接现有线程。 */
  async openUpdated(env: NodeJS.ProcessEnv): Promise<AppServerClient | undefined> {
    if (!this.serverVersion) return undefined;
    const next = new AppServerClient(this.codexBin, this.cwd, env, this.argv, this.stderrInErrors);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([next.initialize(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex app-server initialize timed out')), 5_000);
      })]);
      if (next.serverVersion && next.serverVersion !== this.serverVersion) return next;
    } catch { /* 保留原连接，由原失败信息反馈。 */ }
    finally { clearTimeout(timer); }
    next.close();
    return undefined;
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<any> {
    const id = this.nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      if (timeoutMs) timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('app_server_request_timeout'));
      }, timeoutMs);
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(asError(err));
      }
    });
    return timeoutMs ? result.finally(() => clearTimeout(timer)) : result;
  }

  respond(id: number, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  notify(method: string, params?: unknown): void {
    const msg: JsonObject = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.write(msg);
  }

  close(): void {
    try { this.child.kill(); } catch { /* 子进程已退出 */ }
  }

  /** 等待旧进程退出并释放线程写锁，随后新连接才能恢复原线程。 */
  async closeAndWait(): Promise<boolean> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return true;
    return new Promise(resolve => {
      const finish = (exited: boolean) => {
        clearTimeout(timer);
        this.child.off('exit', onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), 5_000);
      this.child.once('exit', onExit);
      this.close();
    });
  }

  private write(msg: JsonObject): void {
    if (this.fatalError) throw this.fatalError;
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  private failAll(err: Error): void {
    const notify = !this.fatalError;
    this.fatalError = this.fatalError ?? err;
    const fatal = this.fatalError;
    for (const pending of this.pending.values()) pending.reject(fatal);
    this.pending.clear();
    if (notify) {
      for (const handler of this.closeHandlers) handler();
      this.closeHandlers.clear();
    }
  }

  private onStdout(data: string): void {
    this.stdoutBuffer += data;
    for (;;) {
      const nl = this.stdoutBuffer.indexOf('\n');
      if (nl < 0) return;
      const line = this.stdoutBuffer.slice(0, nl).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (!line) continue;
      let msg: JsonObject;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: JsonObject): void {
    if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(`${pending.method}: ${JSON.stringify(msg.error)}`));
      else pending.resolve(msg.result);
      return;
    }

    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      for (const handler of this.requestHandlers) {
        if (handler(msg)) return;
      }
      this.respond(msg.id, { decision: 'decline' });
      return;
    }

    if (typeof msg.method === 'string') {
      for (const handler of this.notificationHandlers) handler(msg);
    }
  }
}
