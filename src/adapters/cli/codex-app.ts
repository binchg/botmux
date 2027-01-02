import { fileURLToPath } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { resolveCommand } from './registry.js';
import type { CliAdapter, PtyHandle } from './types.js';
import { writeRunnerControl, writeRunnerInput } from './runner-input.js';
import { sessionModelStatus } from '../../services/session-model-store.js';

function runnerPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiledSibling = resolve(here, '..', '..', 'codex-app-runner.js');
  if (existsSync(compiledSibling)) return compiledSibling;
  const builtFromSourceTree = resolve(here, '..', '..', '..', 'dist', 'codex-app-runner.js');
  if (existsSync(builtFromSourceTree)) return builtFromSourceTree;
  return compiledSibling;
}

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

export function canonicalCodexAppWorkingDir(workingDir: string | undefined): string | undefined {
  if (!workingDir) return workingDir;
  try {
    // Codex hook trust is keyed by the exact hooks.json source path. Resolve a
    // symlinked cwd (for example /home -> /data00/home) so the same repository
    // cannot alternate between distinct trust records across app-server runs.
    return realpathSync(workingDir);
  } catch {
    // Preserve the previous behavior for paths that do not exist yet. Codex
    // remains responsible for reporting an invalid cwd at spawn time.
    return workingDir;
  }
}

export function createCodexAppAdapter(pathOverride?: string): CliAdapter {
  // Resolve the wrapped `codex` binary lazily, on first buildArgs (spawn time),
  // so constructing the adapter during `botmux setup` doesn't shell out via
  // resolveCommand. resolvedBin is the node runner, not codex itself.
  const rawCodexBin = pathOverride ?? 'codex';
  let cachedCodexBin: string | undefined;
  return {
    id: 'codex-app',
    // Whole ~/.codex kept REAL (see codex.ts): its SQLite state/log DBs can't get
    // fcntl locks on the sandbox home overlay, so codex hangs ~57s then exits 1.
    authPaths: ['~/.codex', '~/.trae'],
    resolvedBin: process.execPath,

    // resolvedBin is node-running-the-runner; the REAL codex is spawned later for
    // the app-server (codex-app-runner.ts). Declare it so the file sandbox can
    // re-expose its bin dir when it lives under /run (fnm/nvm) — else --tmpfs /run
    // masks it and the in-sandbox app-server spawn ENOENTs into a crash-loop. Same
    // lazy resolve+cache as buildArgs; only an executable path, never the cwd.
    sandboxExtraExecPaths() {
      const paths = [(cachedCodexBin ??= resolveCommand(rawCodexBin))];
      try { paths.push(resolveCommand('traex')); } catch { /* 未安装时由切换能力探测明确拒绝。 */ }
      return paths;
    },

    buildArgs({ sessionId, resume, resumeSessionId, workingDir, sessionTitle, botName, botOpenId, locale }) {
      const args = [
        runnerPath(),
        '--session-id', sessionId,
        '--codex-bin', (cachedCodexBin ??= resolveCommand(rawCodexBin)),
      ];
      if (resume && resumeSessionId) args.push('--thread-id', resumeSessionId);
      pushOpt(args, '--cwd', canonicalCodexAppWorkingDir(workingDir));
      pushOpt(args, '--title', sessionTitle);
      pushOpt(args, '--bot-name', botName);
      pushOpt(args, '--bot-open-id', botOpenId);
      pushOpt(args, '--locale', locale);
      return args;
    },

    buildResumeCommand() {
      // Codex App threads are resumed through the app-server protocol by
      // botmux. There is not yet a stable user-facing CLI deeplink for a
      // precise desktop thread.
      return null;
    },

    async writeInput(pty: PtyHandle, content: string) {
      // Chunked + throttled stdin injection — a single send-keys of the whole
      // (potentially ~20KB) control line overruns the pane pty input buffer and
      // gets dropped. See runner-input.ts.
      return writeRunnerInput(pty, '::botmux-codex-app:', content);
    },

    async interrupt(pty: PtyHandle) {
      return writeRunnerControl(pty, '::botmux-codex-app:', 'interrupt');
    },

    completionPattern: undefined,
    // 只认最后一个非空行的独立提示符。tmux 重连会在光标后保留整屏空行，不裁剪供终端回放的原始数据。
    readyPattern: /(?:^|[\r\n])› ?[\r\n]*$/u,
    // 重连时没有新的终端输出，旧版提示符还可能紧贴上一行。仅在同会话存活且已空闲时
    // 允许 worker 用屏幕末尾的提示符确认空闲，真正重载前仍会检查待处理输入。
    get busyPattern() {
      const { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: id } = process.env;
      if (!dir || !id) return;
      try {
        const { runtime, runnerAlive } = sessionModelStatus(dir, id);
        if (!runnerAlive || runtime?.sessionId !== id || !['ready', 'completed', 'failed'].includes(runtime.phase)) return;
        return /^(?![\s\S]*›\s*$)/u;
      } catch { return; }
    },
    systemHints: [],
    injectsSessionContext: true,
    altScreen: false,
    // Busy follow-ups are handed to codex-app-runner, which converts them to
    // app-server turn/steer requests and falls back to next-turn queueing if the
    // current turn cannot accept same-turn guidance.
    supportsTypeAhead: true,
  };
}

export const create = createCodexAppAdapter;
