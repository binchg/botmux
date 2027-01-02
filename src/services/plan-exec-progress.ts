/** 仅处理执行模型完整的公开进展，保留文件名和行内 Markdown，拒绝代码块、凭据和内部推理。 */
import { scrubSecrets } from './insight/scrub.js';

/** 与单模型一致按完整消息投递，不把长句截断成残缺的 Markdown。 */
export function planProgressText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const text = raw.trim();
  if (!text || text.includes('```') || /<\/?(?:think|thinking|analysis|reasoning)\b/i.test(text)) return;
  return scrubSecrets(text) === text ? text : undefined;
}
