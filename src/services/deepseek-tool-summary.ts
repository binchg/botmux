import type { JsonObject } from './app-runner-types.js';
import { scrubSecrets } from './insight/scrub.js';

/** ACP 的 bash description 是公开操作说明。命令、输出和推理不走这个通道。 */
export function deepseekToolSummary(update: JsonObject): string | undefined {
  if (update.title === 'apply_patch') return '应用代码补丁';
  if (update.title === 'job_output') return '读取后台任务结果';
  if (update.title !== 'bash') return;
  const description = update.rawInput?.description;
  if (typeof description !== 'string' || description.length > 240 || /[\r\n\x00-\x1f]/.test(description)) return;
  const summary = description.trim().replace(/\s+/g, ' ');
  if (!summary || /<[^>]*>|https?:\/\/|[\x60|;$]|(?:^|\s)(?:~|\.{1,2})?\//i.test(summary)
    || scrubSecrets(summary) !== summary) return;
  return summary.length > 72 ? summary.slice(0, 72) + '…' : summary;
}
