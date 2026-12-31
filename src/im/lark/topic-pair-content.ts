/** 双群消息投影。只复制用户输入和可见答复，不转发终端入口、审批按钮、内部卡片状态或跨租户 @。 */
import { mkdirSync, rmSync, statSync, chmodSync } from 'node:fs';
import { basename, join } from 'node:path';
import { privateCardContent } from './outbound-privacy.js';
import { downloadMessageResource, uploadFile, uploadImage } from './client.js';
import { digest, type PairContent } from '../../services/topic-pair-store.js';

const plain = (text: string): PairContent => ({ type: 'text', body: privateCardContent(JSON.stringify({ text })) });
const withoutTags = (text: string) => text.replace(/<at\b[^>]*>(?:[^<]*)<\/at>/gi, '').trim();

/** 副本绑定原始 message_id，私有资源先按源应用下载，再以目标应用上传。 */
export async function pairedUserContent(dir: string, app: string, message: any): Promise<PairContent> {
  const type = message.message_type;
  const data = JSON.parse(message.content);
  const text = (s: string) => (message.mentions ?? []).reduce((v: string, m: any) =>
    m.key ? v.replaceAll(m.key, '') : v, s).trim();
  if (type === 'text') return plain(text(data.text ?? '') || '收到提及');
  const files: string[] = [];
  const folder = join(dir, digest(message.message_id));
  async function resource(key: string, kind: 'image' | 'file', name = 'image') {
    if (!key || files.length >= 20) throw new Error('pair_invalid_attachment');
    const safe = basename(name).replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(-80);
    const file = join(folder, files.length + '-' + safe);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    await downloadMessageResource(app, message.message_id, key, kind, file);
    chmodSync(file, 0o600);
    if (statSync(file).size > 30 * 1024 * 1024) throw new Error('pair_attachment_size');
    files.push(file);
    return 'pair-resource-' + (files.length - 1);
  }
  try {
    let body: any;
    if (type === 'image') body = { image_key: await resource(data.image_key, 'image') };
    else if (type === 'file') body = { file_key: await resource(data.file_key, 'file', data.file_name) };
    else if (type === 'post') {
      const source = data.zh_cn ?? data.en_us ?? data;
      const content = [];
      for (const line of source.content ?? []) {
        const row = [];
        for (const node of line) {
          if (node.tag === 'img') row.push({ tag: 'img', image_key: await resource(node.image_key, 'image') });
          else if (node.tag === 'a') row.push({ tag: 'a', text: node.text || node.href, href: node.href });
          else if (node.tag !== 'at' && node.text) row.push({ tag: 'text', text: node.text });
        }
        if (row.length) content.push(row);
      }
      body = { zh_cn: { title: source.title || '', content } };
    } else throw new Error('pair_unsupported_message');
    return { type, body: privateCardContent(JSON.stringify(body)), files };
  } catch (error) {
    if (files.length) rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

export async function uploadPairContent(dir: string, app: string, origin: string, content: PairContent) {
  let body = content.body;
  for (const [i, file] of (content.files ?? []).entries()) {
    if (file !== join(dir, digest(origin), basename(file))) throw new Error('pair_resource_path');
    const key = content.type === 'file' ? await uploadFile(app, file) : await uploadImage(app, file);
    body = body.replaceAll('"pair-resource-' + i + '"', JSON.stringify(key));
  }
  return body;
}

/** 保留答复 Markdown，不复制另一应用的回调、收件人、资源键及操作授权。 */
export function answerContent(type: string, body: string): PairContent | undefined {
  if (type === 'text') {
    const text = withoutTags(JSON.parse(body).text ?? '');
    return text ? plain(text) : undefined;
  }
  if (type !== 'interactive') return;
  const card = JSON.parse(body);
  const elements = card.body?.elements ?? card.elements;
  if (!Array.isArray(elements)) return;
  if (body.includes('"new_session_quick_start"')) return { type: 'interactive', body: JSON.stringify(['已接入雪球。']) };
  if (body.includes('"new_session_model_retry"')) return { type: 'interactive', body: JSON.stringify(['尚未启动，请在雪球重试模型配置。']) };
  if (card.schema !== '2.0' || /"action"\s*:\s*"(?:ask_|session_cancel|grant_|approve|session_stop)/u.test(body)) return;
  const lines = elements.flatMap((node: any) => {
    if (node.tag !== 'markdown' || node.text_size?.startsWith('notation') || typeof node.content !== 'string') return [];
    const text = withoutTags(node.content);
    return text ? [text] : [];
  });
  if (!lines.length) return;
  return { type: 'interactive', body: privateCardContent(JSON.stringify(lines)) };
}
