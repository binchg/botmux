/** Ark 目录只复用同一机器人、同一绑定的短期校验结果。探测失败不能冒充未配置。 */
import type { AvailableSessionModel } from './session-model-selection.js';

type Issue = 'update_required' | 'unavailable' | 'seat' | 'empty';
const notices: Record<Issue, string> = {
  update_required: 'Ark 暂不可用，需更新 Ark Connector',
  unavailable: 'Ark 目录暂不可用，请稍后刷新',
  seat: 'Ark 席位或代理未就绪，请检查连接',
  empty: 'Ark 当前没有可选模型，请检查目录',
};

export class ArkProbeError extends Error {
  constructor(readonly issue: Issue) { super(notices[issue]); }
}

/** 官方工具出错时也通过 stdout 返回 JSON。只取固定错误码，禁止传递命令输出和账号数据。 */
export function connectorFailure(error: unknown): ArkProbeError {
  try {
    const out = (error as { stdout?: unknown })?.stdout;
    if (typeof out === 'string' && JSON.parse(out)?.error?.code === 'update_required') return new ArkProbeError('update_required');
  } catch { /* 超时、非 JSON 及其它错误统一按暂不可用处理。 */ }
  return new ArkProbeError('unavailable');
}

type Entry = {
  key: string;
  issue?: Issue;
  expires: number;
  result: Promise<AvailableSessionModel[]>;
};

const cache = new Map<string, Entry>();
export const arkMenuIssue = (app: string) => cache.get(app)?.issue;
export function arkMenuNotice(app: string) {
  const issue = arkMenuIssue(app);
  return issue && notices[issue];
}

/** 异常时短暂合并并发请求，手动刷新可立即重试，旧探测结果不会覆盖新绑定。 */
export function cachedArkMenu(app: string, key: string, probe: () => Promise<AvailableSessionModel[]>) {
  const old = cache.get(app);
  if (old?.key === key && Date.now() < old.expires) return old.result;
  const entry: Entry = { key, expires: Infinity, result: Promise.resolve().then(probe).then(rows => {
    entry.issue = rows.length ? undefined : 'empty';
    return rows;
  }).catch((error: unknown) => {
    entry.issue = error instanceof ArkProbeError ? error.issue : 'unavailable';
    return [];
  }).finally(() => { entry.expires = Date.now() + (entry.issue ? 5_000 : 45_000); }) };
  cache.set(app, entry);
  return entry.result;
}

export function refreshArkMenu(app: string) {
  const entry = cache.get(app);
  if (entry?.issue) cache.delete(app);
}
