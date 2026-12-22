/** 方舟官方 AFP 账期和独立执行器的原生会话计数。 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { agentPlanProcessEnv } from './agent-plan-provider.js';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { readCodexSessionStatistics } from './codex-session-statistics.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import type { ModelExecutor } from './model-executor.js';

const format = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 4 });
const quantity = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const windows: Record<string, string> = { '5h': '5小时', daily: '日', weekly: '周', monthly: '月' };

interface QuotaIdentity { account: string; profile: string; seat?: string }
/** 仅接受显式绑定的方舟账号、套餐和席位，避开机器上的任何默认账户。 */
export function arkPlanQuotaLines(payload: any, identity: QuotaIdentity, now: number): string[] {
  if (payload?.viewer?.tenant !== 'volc' || String(payload.viewer.account_id) !== identity.account
    || payload.viewer.profile !== identity.profile || !Array.isArray(payload.items)) return [];
  const product = identity.seat ? 'agent-plan-team' : 'agent-plan';
  const records = payload.items.filter((row: any) => row.product === product && row.subscribed === true
    && (identity.seat ? row.seat_id === identity.seat : row.edition === 'personal'));
  if (records.length !== 1 || !Array.isArray(records[0].periods)) return [];
  return records[0].periods.flatMap((row: any) => {
    const label = typeof row.label === 'string' && Object.hasOwn(windows, row.label) ? windows[row.label] : undefined;
    const used = quantity(row.used), total = quantity(row.total), resetAt = Date.parse(row.reset_at);
    if (!label || used === undefined || !total || !Number.isFinite(resetAt) || resetAt <= now) return [];
    const reset = new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return [`${label}额度 · 已用 ${format(used)} · 剩余 ${format(Math.max(0, total - used))} / ${format(total)} AFP · ${reset} 重置`];
  });
}

interface QuotaSnapshot { nextAt: number; updatedAt?: number; pending?: boolean; payload?: unknown }
const quotas = new Map<string, QuotaSnapshot>();
export function readArkPlanQuota(root: string, env: NodeJS.ProcessEnv, now: number): string[] {
  const bin = env.ARK_AGENT_PLAN_ARKCLI_BIN, account = env.ARK_AGENT_PLAN_ACCOUNT;
  const profile = env.ARK_AGENT_PLAN_QUOTA_PROFILE, seat = env.ARK_AGENT_PLAN_SEAT;
  if (!bin || !isAbsolute(bin) || !account || !profile) return [];
  const identity = { account, profile, seat };
  const key = JSON.stringify([root, bin, identity]);
  let state = quotas.get(key);
  if (!state) { state = { nextAt: 0 }; quotas.set(key, state); }
  if (!state.pending && state.nextAt <= now) {
    const target = state;
    target.pending = true;
    target.nextAt = now + 60_000;
    const args = ['usage', 'plan', '--product', seat ? 'agent-plan-team' : 'agent-plan', '--format', 'json', '--profile', profile];
    if (seat) args.push('--seat', seat);
    const home = join(root, 'quota');
    execFile(bin, args, { cwd: home, env: { ...agentPlanProcessEnv(env), HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
      timeout: 12_000, maxBuffer: 128 * 1024 }, (error, stdout) => {
      target.pending = false;
      if (error) return;
      try { target.payload = JSON.parse(stdout); target.updatedAt = Date.now(); } catch { /* 保留仍在有效期的官方回执。 */ }
    });
  }
  if (!state.updatedAt || now - state.updatedAt > 15 * 60_000) return [];
  return arkPlanQuotaLines(state.payload, identity, now);
}

interface Usage { input: number; output: number; cacheRead: number; calls: number; offset: number; inode: number }
const dshStats = new Map<string, Usage>();
function dshUsage(root: string, thread: string): Usage | undefined {
  try {
    const sessions = join(root, 'dsh', 'sessions');
    const path = readdirSync(sessions, { withFileTypes: true }).filter(file => file.isDirectory())
      .map(file => join(sessions, file.name, thread, 'session.v4.jsonl')).find(existsSync);
    if (!path) return;
    const stat = statSync(path);
    let usage = dshStats.get(path);
    if (!usage || usage.inode !== stat.ino || usage.offset > stat.size) {
      usage = { inode: stat.ino, offset: 0, input: 0, output: 0, cacheRead: 0, calls: 0 };
      if (dshStats.size >= 128) dshStats.delete(dshStats.keys().next().value!);
      dshStats.set(path, usage);
    }
    const target = usage;
    if (stat.size > target.offset) {
      const scan = scanJsonlFromOffset(path, target.offset, { endOffset: stat.size, onLine: line => {
        const row = JSON.parse(line);
        if (row.type !== 'assistant/message') return;
        const data = row.data?.usage;
        const input = quantity(data?.inputTokens), output = quantity(data?.outputTokens);
        if (input === undefined || output === undefined) return;
        const cacheRead = quantity(data.cacheReadTokens) ?? 0;
        target.input += input + cacheRead + (quantity(data.cacheWriteTokens) ?? 0);
        target.output += output;
        target.cacheRead += cacheRead;
        target.calls++;
      } });
      if (scan) target.offset = scan.newOffset;
    }
    return target.calls ? target : undefined;
  } catch { return; }
}

const cacheHit = (cache: number | undefined, input: number) => cache !== undefined && input > 0 && cache <= input
  ? ` · 命中率 ${(cache / input * 100).toFixed(1)}%` : '';
const compactCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

interface UsageLines { summary: string; details?: string }

function usageLines(input: number, output: number, cache: number | undefined, compact: boolean): UsageLines {
  const hit = cacheHit(cache, input);
  const details = `当前线程 Token · 输入 ${format(input)} · 输出 ${format(output)}${cache === undefined ? '' : ` · 缓存命中 ${format(cache)}`}`;
  if (compact) return { summary: `入 ${compactCount.format(input)} · 出 ${compactCount.format(output)}${hit.replace('命中率', '命中')}`, details };
  return { summary: details + (cache === undefined ? ' · 缓存命中 —' : '') + hit };
}

export function arkPlanTokenLines(root: string, executor?: ModelExecutor, thread?: string, compact = false): UsageLines {
  if (thread && /^[a-f0-9-]{36}$/i.test(thread)) {
    if (executor === 'deepseek-harness') {
      const usage = dshUsage(root, thread);
      if (usage) return usageLines(usage.input, usage.output, usage.cacheRead, compact);
    }
    if (executor === 'agent-plan-codex') {
      const path = findCodexRolloutBySessionId(thread, join(root, 'codex', 'sessions'));
      const stats = path && readCodexSessionStatistics(path);
      if (stats && stats.inputTokens !== undefined && stats.outputTokens !== undefined) {
        return usageLines(stats.inputTokens, stats.outputTokens, stats.cachedTokens, compact);
      }
    }
  }
  return { summary: compact ? '' : '当前线程 Token · 暂未读取到用量' };
}
