/** 双端的纯选模指令。只处理整条命令，带任务、引用和疑问的内容继续走正常会话。 */
import { arkCommand, arkKey } from '../../services/ark-codex-menu.js';
import { planExecKey } from '../../services/plan-exec-mode.js';
import { normalizeAccountCommand, parseSessionModelIntent } from '../../services/session-model-intent.js';
import { digest, type PairContent, type TopicPairStore } from '../../services/topic-pair-store.js';
import { activePairSelection, applyPairedChoice, sessionFor } from './topic-pair-card.js';
import { selectedKey } from './topic-pair-menu.js';

export function pairedCommand(content: PairContent) {
  if (content.type !== 'text') return;
  const raw = JSON.parse(content.body).text;
  if (typeof raw !== 'string' || raw.length > 100 || /[\r\n]/u.test(raw)) return;
  const line = raw.trim().replace(/[。！!]$/u, '').trim();
  const match = /^(?:请\s*)?(?:(?:切换|切|换|更换|设置)(?:到|成|为)?\s*(?:模型(?:到|为)?\s*)?|模型\s*[:：]?\s*|\/model\s+)(.+)$/iu.exec(line);
  const speed = /^(?:开[启]?|关闭|打开)\s*fast$|^fast\s+(?:on|off)$/iu.test(line);
  if (!match && !speed) return;
  if (speed) return { field: 'serviceTier', value: /off|关闭/iu.test(line) ? 'default' : 'priority' };
  const target = normalizeAccountCommand(match![1].trim().replace(/^treax/iu, 'traex'));
  if (/^(?:ark\s*)?(?:强弱协同|plan-exec)$/iu.test(target)) return { field: 'model', value: planExecKey };
  const ark = arkCommand(target);
  if (ark) return { field: 'model', value: arkKey(ark.model), effort: ark.effort, serviceTier: ark.serviceTier };
  // 不能让宽松的模型意图识别消耗包含后续任务的消息。
  if (!/^(?:(?:traex|codex)\s*)?(?:(?:gpt-?)?6\.2[ -]*sol|(?:gpt-?)?6\.3[ -]*(?:astra|a)|kimi(?:[ -]*k?3\.1[ -]*pro)?|glm(?:[ -]*5\.4)?|deepseek(?:[ -]*v4\.1[ -]*flash)?|codex)(?:\s*(?:xhigh|xh|max|high|medium|low|最高档?))?(?:\s+fast(?:\s+(?:on|off))?)?$/iu.test(target)) return;
  const intent = parseSessionModelIntent('切换到 ' + target.replace(/(sol|astra|6\.3a|kimi|glm|deepseek)(xh|max)$/iu, '$1 $2'), false, true);
  if (!intent?.model || !intent.executor) return;
  const value = intent.executor === 'traex' && intent.model === 'gpt-6.2-sol' ? 'traex:' + intent.model : intent.model;
  return { field: 'model', value, effort: intent.effort, serviceTier: intent.serviceTier };
}

/** 已有会话由主端直接写选项，不把纯切换当作一条模型任务。首条业务消息仍由启动流程处理。 */
export async function switchByText(store: TopicPairStore, topic: string, command: ReturnType<typeof pairedCommand>) {
  if (!command) return;
  const session = sessionFor(store, topic);
  const old = session && activePairSelection(store, topic);
  if (!session || !old) return;
  const pending = session.pendingRepoSelection?.codexStart ? digest(session.sessionId) : undefined;
  const content = { type: 'text' as const, body: JSON.stringify({ ...command, pending, current: selectedKey(old) }) };
  try {
    const status = await applyPairedChoice(store, { topic, content });
    return status ?? '已更新本轮启动配置。';
  } catch {
    return '切换未生效，请核对当前模型支持的档位。';
  }
}
