/** 两端短指令和飞书控件的兼容性，不将语义讨论、代码片段或普通任务误识别为切模。 */
import { expect, it } from 'vitest';
import { pairedCommand } from '../src/im/lark/topic-pair-switch.js';
import { normalizeCardSelection } from '../src/im/lark/topic-pair-menu.js';

const parse = (text: string) => pairedCommand({ type: 'text', body: JSON.stringify({ text }) });

it('保留六个模型的执行器、推理档位和速度', () => {
  expect(parse('切换到 TraeX 6.2 Sol XH')).toMatchObject({ value: 'traex:gpt-6.2-sol', effort: 'xhigh' });
  expect(parse('切换模型为 treax 6.2sol max')).toMatchObject({ value: 'traex:gpt-6.2-sol', effort: 'max' });
  expect(parse('切换到 Codex 6.2 Sol XH Fast ON')).toMatchObject({ value: 'gpt-6.2-sol', serviceTier: 'priority' });
  expect(parse('切换 Codex 6.3a')).toMatchObject({ value: 'gpt-6.3-astra' });
  expect(parse('切换模型 GLM max')).toMatchObject({ value: 'glm-5.4-ap', effort: 'max' });
  expect(parse('切换到 Kimi Max')).toMatchObject({ value: 'kimi-k3.1-pro-ap', effort: 'max' });
  expect(parse('切换到 deepseek max')).toMatchObject({ value: 'deepseek-v4.1-flash-1214', effort: 'max' });
  expect(parse('关闭 Fast')).toMatchObject({ field: 'serviceTier', value: 'default' });
});

it('不截断正常任务、不从引用或疑问推断切换', () => {
  for (const text of ['切换模型也失败 追加修复发布', '切换模型失败', '切换到 GLM 吗', '切换到 Codex 6.2 Sol，然后编译',
    '切换到 Kimi Max\n继续执行', '> 切换到 GLM', '如何切换模型', 'codex', 'traex', 'Kimi Max', '/close']) {
    expect(parse(text)).toBeUndefined();
  }
});

it('还原单选包裹字段，保留平台校验的操作者且拒绝从多个选项猜选', () => {
  const value = { action: 'paired_model', field: 'model', open_id: 'ou_fake' };
  const evt = { operator: { open_id: 'ou_actual' }, action: { value: JSON.stringify(value), options: [{ value: 'glm-5.4-ap' }] } };
  expect(normalizeCardSelection(evt)).toMatchObject({ operator: evt.operator, action: { value, option: 'glm-5.4-ap' } });
  expect(normalizeCardSelection({ action: { value, options: ['a', 'b'] } }).action.option).toBeUndefined();
});
