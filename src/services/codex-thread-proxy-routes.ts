import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { isCodexSubagent, readCodexTopicSource, type CodexTopicSource } from './codex-topic-source.js';
import type { AutoCodexBinding } from './codex-auto-bridge.js';
import type { ProxyThread } from './codex-thread-proxy.js';

export interface CodexProxyRouteConfig {
  enabled?: boolean;
  mode?: string;
  larkAppId?: string;
  chatId?: string;
  codexHomes?: string[];
  proxyCodexHomes?: string[];
  proxiedThreadIds?: string[];
  protectedThreadIds?: string[];
  retiredThreadIds?: string[];
  vscodeSshThreads?: Record<string, unknown>;
}

export function usesCodexThreadProxy(cfg: CodexProxyRouteConfig, thread: { threadId: string; codexHome: string }): boolean {
  if (cfg.protectedThreadIds?.includes(thread.threadId) || cfg.retiredThreadIds?.includes(thread.threadId)) return false;
  return cfg.proxiedThreadIds?.includes(thread.threadId) === true ||
    (cfg.proxyCodexHomes?.includes(thread.codexHome) === true && !Object.hasOwn(cfg.vscodeSshThreads ?? {}, thread.threadId));
}

export function codexRolloutPaths(binding: { codexHome: string; rolloutPath: string }): string[] {
  const name = basename(binding.rolloutPath);
  const paths = new Set([binding.rolloutPath, join(binding.codexHome, 'archived_sessions', name)]);
  const date = /^rollout-(\d{4})-(\d{2})-(\d{2})T/.exec(name);
  if (date) paths.add(join(binding.codexHome, 'sessions', ...date.slice(1), name));
  return [...paths];
}

/** Existing topic bindings are the source of truth. Discovery never creates or rebinds a topic. */
export class CodexProxyRoutes {
  private registryVersion?: string;
  private bindings: AutoCodexBinding[] = [];

  constructor(private cfg: CodexProxyRouteConfig, private registryPath: string,
    private explicit: ProxyThread[], private excluded: () => ReadonlySet<string>) {}

  isProtected(threadId: string): boolean {
    return this.cfg.protectedThreadIds?.includes(threadId) === true;
  }

  isRetired(threadId: string): boolean {
    return this.cfg.retiredThreadIds?.includes(threadId) === true;
  }

  list(): ProxyThread[] {
    const excluded = this.excluded();
    const available = (id: string) => !excluded.has(id) && !this.isProtected(id) && !this.isRetired(id);
    const routes = new Map(this.explicit.filter(thread => available(thread.threadId)).map(thread => [thread.threadId, thread]));
    if (this.cfg.enabled !== true || this.cfg.mode !== 'auto') return [...routes.values()];
    try {
      const stat = statSync(this.registryPath);
      const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      if (version !== this.registryVersion) {
        const registry = JSON.parse(readFileSync(this.registryPath, 'utf8'));
        this.bindings = Object.values(registry.bindings);
        this.registryVersion = version;
      }
    } catch {
      this.bindings = [];
      this.registryVersion = undefined;
    }
    const bindings = this.bindings.filter(b => b.larkAppId === this.cfg.larkAppId && b.chatId === this.cfg.chatId &&
      this.cfg.codexHomes?.includes(b.codexHome) && !b.suppressed && !excluded.has(b.threadId));
    for (const b of bindings) {
      if (!available(b.threadId) || !usesCodexThreadProxy(this.cfg, b) || !b.rootMessageId ||
        bindings.some(other => other !== b && (other.threadId === b.threadId || other.rootMessageId === b.rootMessageId))) continue;
      try {
        const library = realpathSync(b.codexHome);
        let source: CodexTopicSource['meta'];
        const rolloutPath = codexRolloutPaths(b).find(candidate => {
          try {
            const path = realpathSync(candidate);
            if (!['sessions', 'archived_sessions'].includes(relative(library, path).split(sep)[0])) return false;
            const { meta } = readCodexTopicSource(path);
            if (meta?.id !== b.threadId || isCodexSubagent(meta) || /^botmux(?:-|$)/.test(meta.originator ?? '')) return false;
            source = meta;
            return true;
          } catch { return false; }
        });
        if (!rolloutPath) continue;
        routes.set(b.threadId, { threadId: b.threadId, codexHome: b.codexHome, rolloutPath,
          sourceThreadId: typeof source?.forked_from_id === 'string' ? source.forked_from_id : undefined,
          cwd: b.cwd, title: routes.get(b.threadId)?.title ?? b.firstUserMessage?.slice(0, 100) ?? b.threadId,
          bot: routes.get(b.threadId)?.bot ?? 'Nene' });
      } catch { /* A stale path cannot authorize a different conversation. */ }
    }
    return [...routes.values()];
  }
}
