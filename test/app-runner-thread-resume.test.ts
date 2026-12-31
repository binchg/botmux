import { describe, expect, it, vi } from 'vitest';
import { isMissingThreadRolloutError, resumeStoredAppThread } from '../src/services/app-runner-thread-resume.js';
import { codexStartupBinding, openRunnerThread } from '../src/services/app-runner-thread-setup.js';
import { appDeveloperInstructions } from '../src/services/app-runner-protocol.js';
import { turnRouteHint } from '../src/services/company-traex.js';
import type { SessionModelRequest } from '../src/services/session-model-store.js';

/** 检验恢复前旧模型、目标配置与原生回执不一致时，卡片不会提前确认切换。 */
describe('个人 Codex 原线程启动选模', () => {
  const wanted: SessionModelRequest = {
    sessionId: 'session', revision: 'new', updatedAt: '2026-12-26', executor: 'codex-app',
    model: 'gpt-6.3-astra', effort: 'xhigh', serviceTier: 'default', routingMode: 'fixed', hookTrust: 'always',
  };
  const options = {
    args: { sessionId: 'session', cwd: '/tmp', codexBin: 'codex', traexBin: 'traex' },
    threadId: 'old', model: 'gpt-6.2-sol', plan: false, executor: 'codex-app' as const,
    hookTrust: 'always' as const, instructions: 'same', allowEmptyThreadRecovery: false,
  };
  const result = { thread: { id: 'old' }, model: wanted.model, reasoningEffort: 'xhigh', serviceTier: 'default' };

  it('同名 Sol 恢复 TraeX 后以原生回执为准，旧协议说明和旧执行器不得覆盖当前身份', async () => {
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_test');
    vi.stubEnv('TRAEX_COMPANY_MENU_APP_ID', 'cli_test');
    try {
      const sol = { ...wanted, model: 'gpt-6.2-sol', executor: 'traex' as const };
      const instructions = appDeveloperInstructions({ ...options.args, locale: 'zh' });
      for (const effort of ['xhigh', 'max', undefined]) {
        const binding = codexStartupBinding(sol, 'traex', false, 'always')!;
        const request = vi.fn().mockResolvedValue({ thread: result.thread, model: 'GPT-6.2-Sol', reasoningEffort: effort });
        await openRunnerThread({ ...options, executor: 'traex', instructions, binding, request });
        const params = request.mock.calls[0][1];
        expect(params.developerInstructions).toContain('Botmux executor: TraeX');
        expect(params.developerInstructions).not.toContain('Codex App 的 app-server');
        expect(params.config.model_reasoning_effort).toBe('xhigh');
        expect(params.serviceTier).toBeUndefined();
        expect(binding.revision).toBe(effort === 'xhigh' ? 'new' : undefined);
        expect(binding.selection?.executor).toBe(effort ? 'traex' : undefined);
      }
      expect(turnRouteHint('traex', sol.model, 'max')).toContain('executor=TraeX model=gpt-6.2-sol effort=max');
      expect(turnRouteHint('codex-app', sol.model, 'xhigh')).toContain('executor=Codex model=gpt-6.2-sol effort=xhigh');
    } finally { vi.unstubAllEnvs(); }
  });

  it('仅恢复原线程，不触发新推理，确认三项参数和原权限', async () => {
    const binding = codexStartupBinding(wanted, 'codex-app', false, 'always')!;
    const request = vi.fn().mockResolvedValue(result);
    expect(await openRunnerThread({ ...options, binding, request })).toBe('old');
    expect(request).toHaveBeenCalledExactlyOnceWith('thread/resume', expect.objectContaining({
      threadId: 'old', model: wanted.model, serviceTier: 'default',
      config: expect.objectContaining({ model_reasoning_effort: 'xhigh', service_tier: 'default', bypass_hook_trust: true }),
    }));
    expect(binding.revision).toBe('new');
    expect(binding.selection).toMatchObject({ model: wanted.model, effort: 'xhigh', serviceTier: 'default' });
  });

  it.each([{ model: 'gpt-6.2-sol' }, { reasoningEffort: 'ultra' }, { serviceTier: 'priority' },
    { serviceTier: undefined }])('收到不匹配的返回值时保留待生效状态 %j', async override => {
    const binding = codexStartupBinding(wanted, 'codex-app', false, 'always')!;
    const request = vi.fn().mockResolvedValue({ ...result, ...override });
    await openRunnerThread({ ...options, binding, request });
    expect(binding.revision).toBeUndefined();
    if ('model' in override) expect(binding.selection?.model).toBe(override.model);
  });

  it('混合路由、不同执行器及权限变更均不预先确认', () => {
    expect(codexStartupBinding(wanted, 'traex', false, 'always')).toBeUndefined();
    expect(codexStartupBinding(wanted, 'codex-app', true, 'always')).toBeUndefined();
    expect(codexStartupBinding(wanted, 'codex-app', false, 'review')).toBeUndefined();
    expect(codexStartupBinding({ ...wanted, executor: 'traex' }, 'codex-app', false, 'always')).toBeUndefined();
  });

  it.each([['old', '原会话', 'bot雪球 原会话'], [undefined, '', 'bot雪球 session']])(
    '直接为线程设置本地标题，不发送命名请求给模型 %s', async (threadId, title, name) => {
      const request = vi.fn().mockResolvedValue(result);
      const args = { ...options.args, botName: '雪球', title };
      await openRunnerThread({ ...options, args, threadId, request });
      expect(request.mock.calls.map(call => call[0])).toEqual([threadId ? 'thread/resume' : 'thread/start', 'thread/name/set']);
      expect(request.mock.calls[1][1]).toEqual({ threadId: 'old', name });
    });
});

describe('stored conversation recovery', () => {
  it('returns the same thread and forwards resume options', async () => {
    const result = { thread: { id: 'original' } };
    const request = vi.fn().mockResolvedValue(result);
    await expect(resumeStoredAppThread(request, 'original', { excludeTurns: true })).resolves.toBe(result);
    expect(request).toHaveBeenCalledExactlyOnceWith('thread/resume', { threadId: 'original', excludeTurns: true });
  });

  it.each(['migration 1 was previously applied but has been modified', 'thread owned by another process',
    'modelProviderMismatch', 'connection closed'])('preserves the binding on %s', async message => {
    const request = vi.fn().mockRejectedValue(new Error(message));
    await expect(resumeStoredAppThread(request, 'original', {})).rejects.toThrow(`original binding preserved. ${message}`);
    expect(request).toHaveBeenCalledExactlyOnceWith('thread/resume', { threadId: 'original' });
  });

  it.each([{ thread: { id: 'replacement' } }, { thread: {} }, {}])('rejects a mismatched resume response %j', async response => {
    const request = vi.fn().mockResolvedValue(response);
    await expect(resumeStoredAppThread(request, 'original', {})).rejects.toThrow('original binding preserved');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('can retry the same thread after recovery without creating another one', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce({ thread: { id: 'original' } });
    await expect(resumeStoredAppThread(request, 'original', {})).rejects.toThrow('database unavailable');
    await expect(resumeStoredAppThread(request, 'original', {})).resolves.toEqual({ thread: { id: 'original' } });
    expect(request.mock.calls.map(call => call[0])).toEqual(['thread/resume', 'thread/resume']);
  });

  it('only treats missing TraeX rollout errors as recoverable empty threads', async () => {
    const wrapped = new Error('Cannot resume stored conversation original; original binding preserved. '
      + 'thread/resume: {"code":-32600,"message":"no rollout found for thread id 01a2a7ef"}');
    expect(isMissingThreadRolloutError(wrapped)).toBe(true);
    expect(isMissingThreadRolloutError('no rollout found for thread id 01a2a7ef')).toBe(true);
    expect(isMissingThreadRolloutError(new Error('migration 1 was previously applied but has been modified'))).toBe(false);
    expect(isMissingThreadRolloutError(new Error('connection closed'))).toBe(false);
  });
});
