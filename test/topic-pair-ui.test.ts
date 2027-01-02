/** 用雪球真实的首卡模板验证两端展示完全相同，权限字段和回调留给对应的机器人。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as catalogApi from '../src/services/codex-card-models.js';
import { config } from '../src/config.js';
import { ArkProbeError, cachedArkMenu, refreshArkMenu } from '../src/services/ark-menu-health.js';
import { TopicPairStore } from '../src/services/topic-pair-store.js';
import { writeSessionModel } from '../src/services/session-model-store.js';
import { codexTopicCard } from '../src/im/lark/codex-topic-start.js';
import { answerContent } from '../src/im/lark/topic-pair-content.js';
import { pairedEfforts, peerReplyCard } from '../src/im/lark/topic-pair-card.js';

it('主端探测尚未结束时不发布旧快照，恢复后无需追加消息就能展开新目录', async () => {
  const saveMenu = vi.fn();
  const catalog: NonNullable<ReturnType<typeof catalogApi.cardModelCatalog>> = {
    mode: 'codex', models: [], expires: 0, pending: Promise.resolve(),
  };
  const read = vi.spyOn(catalogApi, 'cardModelCatalog').mockReturnValue(catalog);
  try {
    expect(pairedEfforts('host', { saveMenu } as unknown as TopicPairStore)).toBeUndefined();
    expect(saveMenu).not.toHaveBeenCalled();
    catalog.models = [{ model: 'gpt-6.2-astra', id: 'ark:gpt-6.2-astra', executor: 'agent-plan-codex',
      companyRoute: true, defaultReasoningEffort: 'max', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }];
    await catalog.pending;
    expect(saveMenu).toHaveBeenCalledWith({ 'ark:gpt-6.2-astra': ['max'] });
  } finally { read.mockRestore(); }
});

it('两端首卡文案和全部选项相同，切换和启动确认原位更新，不继承主端回调', async () => {
  const original = config.session.dataDir, dir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'paired-ui-'));
  const pair = { host: { app: 'cli_host', chat: 'oc_host', owner: 'ou_h', users: ['ou_h'] },
    peer: { app: 'cli_peer', chat: 'oc_peer', owner: 'ou_p', users: ['ou_p'] }, since: 1 };
  const store = new TopicPairStore(dir, pair), root = 'om_root', id = 'session-for-host-only';
  try {
    store.enqueue({ side: 'host', kind: 'user', origin: root, anchor: root, sender: pair.host.owner, content: { type: 'text', body: '{}' } });
    const first = store.claim('peer')!;
    store.sent(first, 'om_copy');
    store.finish(first);
    const session = { sessionId: id, rootMessageId: root, larkAppId: pair.host.app, chatId: pair.host.chat,
      status: 'active', pendingRepoSelection: { codexStart: { deadline: Date.now() + 30000 } } };
    writeFileSync(join(dir, 'sessions-cli_host.json'), JSON.stringify({ [id]: session }));
    const native = { executor: 'codex-app' as const, model: 'gpt-6.2-sol', serviceTiers: [{ id: 'priority' }],
      defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] };
    const traex = { ...native, executor: 'traex' as const, id: 'traex:gpt-6.2-sol', companyRoute: true,
      defaultReasoningEffort: 'max', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] };
    function compare(card: object, sent?: string) {
      const content = answerContent('interactive', JSON.stringify(card))!;
      store.enqueue({ kind: 'answer', side: 'host', anchor: root, origin: 'om_setup', content });
      const job = store.claim('peer')!;
      expect(job.sent).toBe(sent ?? null);
      const replica = peerReplyCard(store, job);
      const display = (value: object) => JSON.parse(JSON.stringify(value, (key, v) =>
        key === 'value' && typeof v === 'object' ? undefined : v));
      expect(display(JSON.parse(replica))).toEqual(display(card));
      expect(replica).not.toContain(id);
      expect(replica).not.toContain('om_root');
      if (!sent) store.sent(job, 'om_peer_setup');
      store.finish(job);
      return replica;
    }
    await cachedArkMenu(pair.host.app, 'test', async () => { throw new ArkProbeError('update_required'); });
    for (const model of [native, traex]) {
      writeSessionModel(dir, id, { executor: model.executor, model: model.model, effort: model.defaultReasoningEffort });
      const card = codexTopicCard({ session, larkAppId: pair.host.app } as any, [native, traex]);
      const replica = compare(card, model === native ? undefined : 'om_peer_setup');
      expect(replica.includes('Fast ON')).toBe(model === native);
      expect(replica).toContain('paired_model');
      expect(replica.includes('刷新模型')).toBe(model === native);
      expect(replica.includes('需更新 Ark Connector')).toBe(model === native);
      refreshArkMenu(pair.host.app);
    }
    const done = compare({ config: { wide_screen_mode: true }, header: { template: 'green',
      title: { tag: 'plain_text', content: '已确认并启动' } }, elements: [{ tag: 'div',
      text: { tag: 'plain_text', content: 'TraeX 6.2 Sol · max' } }] }, 'om_peer_setup');
    expect(done).not.toContain('立即开始');
    expect(store.claim('peer')).toBeUndefined();
    writeFileSync(join(dir, 'sessions-cli_host.json'), JSON.stringify({ [id]: { ...session, cliId: 'codex-app', pendingRepoSelection: undefined } }));
    const originalCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: '回复' },
      { tag: 'column_set', columns: [{ elements: [{ content: "<font color='grey'>botmux · Tx 6.2s XH· <at id=ou_h></at></font>" }] },
        { elements: [{ behaviors: [{ value: { surface: 'codex_final' } }] }] }] }] } });
    const content = answerContent('interactive', originalCard, pair.host.owner)!;
    expect(content.mentionOwner).toBe(true);
    expect(JSON.stringify(content)).not.toContain('ou_h');
    expect(answerContent('interactive', originalCard, 'ou_other')?.mentionOwner).toBeUndefined();
    store.enqueue({ kind: 'answer', side: 'host', anchor: root, origin: 'om_final', content });
    const replica = peerReplyCard(store, store.claim('peer')!);
    expect(replica).toContain('botmux · Tx 6.2s XH· <at id=ou_p></at>');
    expect(replica).not.toMatch(/发送给|ou_h|Fast/);
  } finally {
    store.db.close();
    config.session.dataDir = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
