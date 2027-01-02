/** 强弱协同的公开进展：只保留单行、无代码块、无凭据的短摘要。 */
import { scrubSecrets } from './insight/scrub.js';

const MAX_CHARS = 180;

export function planProgressText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const line = raw.replace(/\s+/g, ' ').trim();
  if (!line || line.includes('`') || /<\/?(?:think|thinking|analysis|reasoning)\b/i.test(line)) return;
  const text = line.length > MAX_CHARS ? `${line.slice(0, MAX_CHARS - 1).trimEnd()}…` : line;
  return scrubSecrets(text) === text ? text : undefined;
}

/** 两个模型共用同一格式，方便用户区分当前是哪一路进展。 */
export function planProgressLine(label: string, raw: unknown): string | undefined {
  const text = planProgressText(raw);
  return text ? `Cx Ark · ${label} · ${text}` : undefined;
}
