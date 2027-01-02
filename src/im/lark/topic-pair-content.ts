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

/** 只取即时卡模型菜单之前的统计行。截断目录前缀，不读取终端、按钮、链接、图片或审批区。 */
export function instantSummary(body: string) {
  if (!body.includes('"codex_instant"')) return;
  const card = JSON.parse(body), nodes = card.elements;
  if (!Array.isArray(nodes) || !card.header) return;
  const index = nodes.findIndex(row => row?.columns?.[1]?.elements?.[0]?.value?.surface === 'codex_instant');
  if (index < 0) return;
  const row = nodes[index], binding = row.columns[1].elements[0].value;
  if (binding.action !== 'session_model_open' || !binding.root_id || !binding.session_id) return;
  const rows = [...nodes.slice(0, index), row.columns[0]?.elements?.[0]]
    .filter(node => node?.tag === 'div' && node.text?.tag === 'plain_text' && typeof node.text.content === 'string')
    .map(node => node.text.content.replace(/^📁 (.+?) · /u, (_: string, path: string) => '📁 ' + basename(path) + ' · '));
  if (!rows.length || !rows[0].startsWith('📁 ')) return;
  const template = card.header.template;
  const title = withoutTags(String(card.header.title?.content ?? '')).split(' — ').at(-1)?.slice(0, 40) || '会话状态';
  return { root: binding.root_id, session: binding.session_id,
    content: { type: 'interactive', surface: 'instant', body: privateCardContent(JSON.stringify({ title, template, rows })) } as PairContent };
}

/** 保留答复 Markdown，不复制另一应用的回调、收件人、资源键及操作授权。 */
export function answerContent(type: string, body: string, owner?: string): PairContent | undefined {
  if (type === 'text') {
    const text = withoutTags(JSON.parse(body).text ?? '');
    return text ? plain(text) : undefined;
  }
  if (type !== 'interactive') return;
  const card = JSON.parse(body);
  const elements = card.body?.elements ?? card.elements;
  if (!Array.isArray(elements)) return;
  const title = card.header?.title?.content;
  if (body.includes('"new_session_quick_start"') || ['已按所选配置启动', '已确认并启动', '已快速启动'].includes(title)) {
    // 启动卡沿用主端文案、选项、排版和确认态。白名单重建回调，丢弃所有主端 ID 与其它动作。
    const rows = [];
    for (const row of elements) {
      if (row.tag === 'div' && row.text?.tag === 'plain_text') {
        rows.push({ tag: 'div', text: { tag: 'plain_text', content: withoutTags(row.text.content) } });
      } else if (row.tag === 'action') {
        const actions = [];
        for (const node of row.actions ?? []) {
          const field = node.value?.field;
          if (node.tag === 'select_static' && node.value?.action === 'new_session_model_set'
              && ['model', 'effort', 'serviceTier'].includes(field)) {
            actions.push({ tag: node.tag, initial_option: node.initial_option, placeholder: node.placeholder,
              options: node.options.map((o: any) => ({ text: { tag: 'plain_text', content: o.text.content }, value: o.value })), value: { field } });
          } else if (node.tag === 'button' && node.value?.action === 'new_session_model_set' && field === 'refresh') {
            actions.push({ tag: 'button', text: { tag: 'plain_text', content: '刷新模型' }, type: 'default', value: { field } });
          } else if (node.tag === 'button' && node.value?.action === 'new_session_quick_start') {
            actions.push({ tag: 'button', text: { tag: 'plain_text', content: '立即开始' }, type: 'primary', value: { field: 'start' } });
          }
        }
        if (actions.length) rows.push({ tag: 'action', actions });
      }
    }
    if (rows.length && title) return { type: 'interactive', surface: 'setup',
      body: privateCardContent(JSON.stringify({ config: { wide_screen_mode: true },
        header: { template: card.header.template, title: { tag: 'plain_text', content: title } }, elements: rows })) };
    return { type: 'interactive', surface: 'setup', body: JSON.stringify(['已接入雪球。']) };
  }
  if (body.includes('"new_session_model_retry"')) return { type: 'interactive', body: JSON.stringify(['尚未启动，请在雪球重试模型配置。']) };
  if (card.schema !== '2.0' || /"action"\s*:\s*"(?:ask_|session_cancel|grant_|approve|session_stop)/u.test(body)) return;
  const lines = elements.flatMap((node: any) => {
    if (node.tag !== 'markdown' || node.text_size?.startsWith('notation') || typeof node.content !== 'string') return [];
    const text = withoutTags(node.content);
    return text ? [text] : [];
  });
  if (!lines.length) return;
  const final = elements.some(node => node?.columns?.[1]?.elements?.[0]?.behaviors?.[0]?.value?.surface === 'codex_final'
    || node?.text_size === 'notation_small_v2');
  // 旧进程仍会为每次固定模型调用上报请求阶段；真实排队、失败和模型回复照常保留。
  if (!final && lines.length === 1 && lines[0] === '已按指定模型发送请求，等待上游准入；本会话保持指定模型。') return;
  const footer = elements.find(node => node?.columns?.[1]?.elements?.[0]?.behaviors?.[0]?.value?.surface === 'codex_final')
    ?.columns?.[0]?.elements?.[0]?.content;
  // 保留原卡的品牌和模型标记；接收人及跨应用 @ 不能复制。仅允许公开的 Botmux 品牌链接。
  const mentionOwner = owner && typeof footer === 'string' && footer.endsWith(`· <at id=${owner}></at></font>`);
  const label = typeof footer === 'string' ? footer.split(/(?:发送给|Sent to)\s*[:：]|<at\s/i)[0]
    .replace(/<[^>]+>/g, '').replace(/\s*·\s*$/, '').trim() : '';
  const safe = label.replace('[botmux](https://github.com/binchg/botmux/tree/dev)', '');
  return { type: 'interactive', surface: final ? 'final' : 'progress', body: privateCardContent(JSON.stringify(lines)),
    ...(mentionOwner ? { mentionOwner: true } : {}),
    ...(label && label.length < 180 && !/[\[\]@]|https?:|ou_|om_|oc_/i.test(safe) ? { footer: label } : {}) };
}
