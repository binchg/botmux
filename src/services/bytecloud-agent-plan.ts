/** 只读公司 Agent Plan 席位、额度和倍率。每次刷新核对当前用户自己的席位。 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { agentPlanProbeEnv } from './agent-plan-env.js';
import { formatStatisticsDuration } from './codex-session-statistics.js';

const exec = promisify(execFile);
const month = 'monthly';
const dayMs = 86_400_000;
export interface SeatWindow { label: string; limit: number; spent: number; start: number; reset: number }
export interface SeatModel { factor?: string; load?: number }
export interface ByteCloudPlan {
  observedAt: number;
  windows: SeatWindow[];
  models: Record<string, SeatModel>;
  limits: { rpm?: number; tpm?: number; tokenWindows: string[] };
  groupLimits: { rpm?: number; tpm?: number; tokenWindows: string[] };
}
const amount = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const asTime = (value: unknown) => typeof value === 'number' && value > 0 ? (value < 1e11 ? value * 1000 : value) : NaN;
const optionalLimit = (value: unknown) => { const v = amount(value); return v && v > 0 ? v : undefined; };
const dollar = (value: number) => '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compactDollar = (value: number) => '$' + (Math.floor((value + Number.EPSILON) * 10) / 10)
  .toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const quotaResetDuration = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds / 3600) % 24;
  return [days ? `${days}天` : '', hours ? `${hours}时` : ''].filter(Boolean).join('') || '不足1时';
};
const num = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
const time = (value: number) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(value);

export function parseSeatWindows(items: unknown, now: number): SeatWindow[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (!['monthly', 'weekly', 'daily', 'five_hour', '5h', 'subscribe_window'].includes(item?.Level)) return [];
    const spent = amount(item.UsedAmount), limit = optionalLimit(item.QuotaAmount);
    const reset = asTime(item.ResetTime);
    const subscribe = asTime(item.SubscribeTime), duration = optionalLimit(item.DurationSeconds);
    const start = Number.isFinite(subscribe) && subscribe < reset ? subscribe : duration ? reset - duration * 1000 : NaN;
    if (limit === undefined || spent === undefined || !Number.isFinite(start) || !Number.isFinite(reset)
      || start > now || reset <= now || start >= reset) return [];
    return [{ label: item.Level, limit, spent, start, reset }];
  });
}

/** 席位和 Connector 只接受单个明确的展示倍率，不从价格、负载或额度反推。 */
export function planDisplayFactor(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 32) return;
  const match = /^(\d+(?:\.\d+)?)\s*[xX×倍]?$/.exec(raw.trim());
  if (match) return match[1].replace(/\.0+$/, '') + '×';
}

export function parseSeatModels(rows: unknown): Record<string, SeatModel> {
  if (!Array.isArray(rows)) return {};
  return Object.fromEntries(rows.flatMap(row => {
    if (typeof row?.VirtualModelID !== 'string' || !/^[\w.-]{1,120}$/.test(row.VirtualModelID)) return [];
    const factor = planDisplayFactor(row.DisplayFactor);
    const load = amount(row.Load);
    return [[row.VirtualModelID.toLowerCase(), { factor, load }]];
  }));
}

export function seatModelFor(models: Record<string, SeatModel> | undefined, model: string): SeatModel | undefined {
  const key = model.toLowerCase();
  return models?.[key] ?? (key.endsWith('-ap') ? models?.[key.slice(0, -3)] : undefined);
}

function limits(value: any) {
  const tokenWindows = Array.isArray(value?.TokenWindows) ? value.TokenWindows.flatMap((window: any) => {
    const seconds = optionalLimit(window?.DurationSeconds), tokens = optionalLimit(window?.Token);
    return seconds && tokens ? [`${num(seconds / 3600)} 小时 ${num(tokens)} Token`] : [];
  }) : [];
  return { rpm: optionalLimit(value?.RPM), tpm: optionalLimit(value?.TPM), tokenWindows };
}

interface SeatEndpoints { origin: string; ownSeat: string; seatInfo: string; usage: string; catalog: string }
function readEndpoints(file: string): SeatEndpoints {
  if (!isAbsolute(file) || statSync(file).size > 8192) throw new Error('bytecloud_agent_plan_endpoints_required');
  const value = JSON.parse(readFileSync(file, 'utf8'));
  const origin = new URL(value.origin);
  if (origin.protocol !== 'https:' || !origin.hostname.endsWith('.bytedance.net') || origin.origin !== value.origin
    || !['ownSeat', 'seatInfo', 'usage', 'catalog'].every(key => typeof value[key] === 'string' && /^\/api\/[a-zA-Z0-9/_-]+$/.test(value[key]))) {
    throw new Error('bytecloud_agent_plan_invalid_endpoints');
  }
  return value;
}

async function query(origin: string, path: string, jwt: string, body: object, account?: string) {
  const response = await fetch(origin + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9000),
    headers: { 'Content-Type': 'application/json', 'X-Jwt-Token': jwt, ...(account ? { 'X-Account-ID': account } : {}) },
    body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`bytecloud_agent_plan_http_${response.status}`);
  const json = await response.json();
  if (json.ResponseMetadata?.Error || json.error) throw new Error('bytecloud_agent_plan_api_error');
  return json.Result ?? json.data;
}

async function fetchSeatPlan(bin: string, expectedSeat: string, endpointFile: string, env: NodeJS.ProcessEnv): Promise<ByteCloudPlan> {
  const endpoint = readEndpoints(endpointFile);
  const { stdout } = await exec(bin, ['--no-auto-upgrade', '--json', '--as', 'user', 'auth', 'get-bytecloud-jwt-token'],
    { env: agentPlanProbeEnv(env), timeout: 9000, maxBuffer: 128 * 1024 });
  const jwt = JSON.parse(stdout).data?.jwt;
  if (typeof jwt !== 'string' || !jwt) throw new Error('bytecloud_agent_plan_user_auth_required');
  const seat = (await query(endpoint.origin, endpoint.ownSeat, jwt, {}))?.seat_id;
  if (typeof seat !== 'string' || createHash('sha256').update(seat).digest('hex') !== expectedSeat) {
    throw new Error('bytecloud_agent_plan_seat_mismatch');
  }
  const details = await query(endpoint.origin, endpoint.seatInfo, jwt, { SeatID: seat });
  if (details?.SeatID !== seat || typeof details.AccountID !== 'string' || typeof details.ProjectName !== 'string') {
    throw new Error('bytecloud_agent_plan_seat_details_mismatch');
  }
  const ProjectName = details.ProjectName;
  const [usage, catalog] = await Promise.allSettled([
    query(endpoint.origin, endpoint.usage, jwt, { ProjectName, SeatID: seat }, details.AccountID),
    query(endpoint.origin, endpoint.catalog, jwt,
      { ProjectName, Edition: 'agent_plan_custom', BizInfo: 'custom_internal' }, details.AccountID),
  ]);
  if (usage.status !== 'fulfilled' || usage.value?.PlanType !== 'custom_internal') throw new Error('bytecloud_agent_plan_quota_unavailable');
  const observedAt = Date.now();
  return { observedAt, windows: parseSeatWindows(usage.value.Windows, observedAt),
    models: catalog.status === 'fulfilled' ? parseSeatModels(catalog.value?.Data) : {},
    limits: limits(details.RateLimit), groupLimits: limits(details.GroupRateLimit) };
}

interface Cache { nextAt: number; pending?: boolean; value?: ByteCloudPlan }
const cache = new Map<string, Cache>();
export function readByteCloudPlan(appId: string, env: NodeJS.ProcessEnv, now: number, mode: 'refresh' | 'cached' = 'refresh'): ByteCloudPlan | undefined {
  const expectedSeat = env.ARK_AGENT_PLAN_BYTECLOUD_SEAT_HASH;
  const endpointFile = env.ARK_AGENT_PLAN_BYTECLOUD_ENDPOINTS_FILE;
  if (env.ARK_AGENT_PLAN_BYTECLOUD_APP_ID !== appId || !endpointFile || !expectedSeat || !/^[a-f0-9]{64}$/.test(expectedSeat)) return;
  const bin = env.ARK_AGENT_PLAN_BYTECLOUD_CLI || 'bytedcli';
  const key = `${appId}:${expectedSeat}:${bin}:${endpointFile}`;
  let state = cache.get(key);
  // 展示菜单只借用现有额度快照，避免发起额外的认证或用量查询。
  if (!state && mode === 'cached') return;
  if (!state) { state = { nextAt: 0 }; cache.set(key, state); }
  if (mode === 'refresh' && !state.pending && now >= state.nextAt) {
    const target = state;
    target.pending = true;
    target.nextAt = now + 60_000;
    void fetchSeatPlan(bin, expectedSeat, endpointFile, env).then(value => { target.value = value; }, error => {
      if (String(error?.message).includes('mismatch')) target.value = undefined;
    }).finally(() => { target.pending = false; });
  }
  return state.value && now - state.value.observedAt <= 15 * 60_000 ? state.value : undefined;
}

/** 账期用量是官方累计。线性外推只使用当前窗口里的真实已使用金额和有效持续天数。 */
export function byteCloudPlanLines(snapshot: ByteCloudPlan | undefined, now: number, compact: boolean | 'tx' | 'ark' = false): { headline: string; details: string[] } {
  if (compact === 'tx' || compact === 'ark') {
    const prefix = compact === 'ark' ? 'Ark' : 'Tx';
    const quota = snapshot?.windows.find(item => item.label === month && item.reset > now);
    if (!snapshot || !quota) return { headline: `${prefix}额度待同步`, details: [] };
    const remaining = Math.max(0, quota.limit - quota.spent);
    const reset = compact === 'ark' ? quotaResetDuration(quota.reset - now) : formatStatisticsDuration(quota.reset - now);
    const stale = now - snapshot.observedAt >= 120_000 ? ' · 旧值' : '';
    const money = compact === 'ark' ? compactDollar : dollar;
    return { headline: `${prefix}用${money(quota.spent)}剩${money(remaining)}总${money(quota.limit)} · ${reset}刷新${stale}`, details: [] };
  }
  if (!snapshot) return { headline: compact ? '月额度待同步' : '公司 Agent Plan · 等待本人席位数据', details: [] };
  const quota = snapshot.windows.find(item => item.label === month && item.reset > now);
  const stale = now - snapshot.observedAt >= 120_000;
  const elapsed = quota ? (snapshot.observedAt - quota.start) / dayMs : 0;
  const estimate = quota && !stale && elapsed >= 1 && quota.spent > 0 ? quota.spent / elapsed : undefined;
  if (compact) {
    // 同一金额、起止时间的订阅周期和月额度是同一笔回执，只显示一次。
    const otherWindows = snapshot.windows.filter(item => item.reset > now && item !== quota
      && (!quota || item.limit !== quota.limit || item.spent !== quota.spent || item.start !== quota.start || item.reset !== quota.reset));
    const labels: Record<string, string> = { weekly: '周余', daily: '日余', five_hour: '5 小时余', '5h': '5 小时余', subscribe_window: '订阅余' };
    const details = otherWindows.map(item => `${labels[item.label] ?? '额度'} ${dollar(Math.max(0, item.limit - item.spent))}/${dollar(item.limit)} · ${time(item.reset)} 重置`);
    if (quota && estimate !== undefined) details.unshift(
      `日均 ${dollar(estimate)} · 月末估 ${dollar(estimate * (quota.reset - quota.start) / dayMs)}`);
    const headline = quota ? [
      `月已用 ${dollar(quota.spent)}`,
      `剩余 ${dollar(Math.max(0, quota.limit - quota.spent))}`,
      `总额 ${dollar(quota.limit)}`,
      `${formatStatisticsDuration(quota.reset - now)}刷新${stale ? ' · 旧值' : ''}`,
    ].join(' · ') : '月额度待同步';
    return { headline, details };
  }
  const other = snapshot.windows.filter(item => item !== quota && item.reset > now).map(item =>
    `${item.label === 'subscribe_window' ? '订阅周期' : item.label} · 已用 ${dollar(item.spent)} · 剩余 ${dollar(Math.max(0, item.limit - item.spent))} / ${dollar(item.limit)} · ${time(item.reset)} 重置`);
  const cap = [snapshot.limits.rpm && `席位 ${num(snapshot.limits.rpm)} RPM`, snapshot.limits.tpm && `${num(snapshot.limits.tpm)} TPM`, ...snapshot.limits.tokenWindows].filter(Boolean);
  const group = [snapshot.groupLimits.rpm && `${num(snapshot.groupLimits.rpm)} RPM`, snapshot.groupLimits.tpm && `${num(snapshot.groupLimits.tpm)} TPM`, ...snapshot.groupLimits.tokenWindows].filter(Boolean);
  const details = [`官方席位快照 · 北京时间 ${time(snapshot.observedAt)}${stale ? ' · 上次成功读取' : ''}`,
    ...other, ...(cap.length ? [cap.join(' · ')] : []), ...(group.length ? [`团队共享上限 · ${group.join(' · ')}`] : []),
    ...(estimate && quota ? [`线性估算 · 日均 ${dollar(estimate)} · 账期结束预计 ${dollar(estimate * (quota.reset - quota.start) / dayMs)}`] : [])];
  return { headline: quota ? `官方席位月额度 · 已用 ${dollar(quota.spent)} · 剩余 ${dollar(Math.max(0, quota.limit - quota.spent))} / ${dollar(quota.limit)} · ${time(quota.reset)} 重置` : '公司 Agent Plan · 月度额度暂不可读', details };
}

/** 仅列出显式指定的模型，按用户给出的优先级展现。 */
export function byteCloudPriorityLines(env: NodeJS.ProcessEnv, catalog?: Record<string, SeatModel>): string[] {
  const order = (value?: string) => [...new Set((value ?? '').split(',').map(v => v.trim()).filter(v => /^[\w.-]{1,120}$/.test(v)))].slice(0, 10);
  const primary = order(env.ARK_AGENT_PLAN_QUEUE_PRIORITY);
  const backup = order(env.ARK_AGENT_PLAN_QUEUE_BACKUPS).filter(model => !primary.includes(model));
  if (!primary.length) return [];
  const summary = (id: string) => {
    const model = seatModelFor(catalog, id);
    return `${id}${model?.factor ? ` · ${model.factor}` : ''}${catalog && !model ? ' · 待准入' : ''}`;
  };
  return [`套餐优先级\n${primary.map((id, i) => `${i + 1}. ${summary(id)}`).join('\n')}`,
    ...(backup.length ? [`备选\n${backup.map(summary).join('\n')}`] : [])];
}
