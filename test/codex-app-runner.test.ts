import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connectionNotice } from '../src/services/app-runner-protocol.js';

describe('codex-app runner steering', () => {
  const steering = readFileSync(join(process.cwd(), 'src/services/app-runner-steering.ts'), 'utf8');
  const source = ['src/codex-app-runner.ts', ...['types', 'client', 'protocol', 'events', 'turn', 'continuation', 'input', 'thread-setup']
    .map(name => `src/services/app-runner-${name}.ts`)]
    .map(path => readFileSync(join(process.cwd(), path), 'utf8')).join('\n');

  it('uses app-server turn/steer for busy follow-up guidance', () => {
    expect(steering).toContain("client.request('turn/steer'");
    expect(steering).toContain('expectedTurnId');
    expect(steering).toContain('input: userTextInput(sharedContextPrefix() + content)');
  });

  it('falls back to next-turn queueing when steering is unavailable', () => {
    expect(steering).toContain('pendingSteers');
    expect(steering).toContain('steer failed, queued as next turn');
    expect(steering).toContain('queuePendingSteersAsNextTurns(turn)');
  });

  it('完整 assistant 消息才投递，不按定时器逐句发卡', () => {
    expect(source).not.toContain('turn.progressTimer = setInterval');
    expect(source).not.toContain('maybeEmitProgress(');
    expect(source).toContain('turn.emittedProgressItemIds.has(itemId)');
  });

  it('marks completed commentary and flushes delta-backed Markdown tails', () => {
    const progressEmitter = source.slice(
      source.indexOf('function emitCompletedAssistantMessage'),
      source.indexOf('function userContent'),
    );
    expect(progressEmitter).toContain("emitMarker('progress', {");
    expect(progressEmitter).toContain('complete: true');

    const completedHandler = source.slice(
      source.indexOf("if (msg.method === 'item/completed')"),
      source.indexOf("if (msg.method === 'turn/completed')"),
    );
    expect(completedHandler).toContain('emitCompletedAssistantMessage(activeTurn, itemId, completedText)');
    expect(completedHandler.indexOf('emitCompletedAssistantMessage(activeTurn, itemId, completedText)'))
      .toBeGreaterThan(completedHandler.indexOf("activeTurn.allAgentText += String(item.text)"));
  });

  it('asks the model for concise evidence-based checkpoints without elapsed-time heartbeats', () => {
    expect(source).toContain('连续执行最多 8 次工具调用后');
    expect(source).toContain('直接写已确认的结果或等待原因');
    expect(source).toContain('不添加“正在执行”“处理中”等固定前缀');
    expect(source).toContain('不输出隐藏思维链');
    expect(source).toContain('默认输出预算控制在约 4000 tokens');
  });

  it('starts a new progress epoch when busy follow-up guidance arrives', () => {
    expect(steering).toContain('turn.guidanceEpoch += 1');
  });

  it('reopens progress when guidance races with a completed final answer item', () => {
    const handler = steering.slice(steering.indexOf('function handleUserMessage'));
    expect(handler).toContain('turn.guidanceEpoch += 1');
    expect(handler).toContain("turn.finalText = ''");
    expect(handler).toContain("turn.allAgentText = ''");
    expect(handler.indexOf("turn.finalText = ''"))
      .toBeLessThan(handler.indexOf('turn.pendingSteers.push(content)'));
  });

  it('ignores an old agent item that completes after newer guidance', () => {
    expect(source).toContain('itemEpoch: Map<string, number>');
    expect(source).toContain('activeTurn.itemEpoch.set(String(item.id), activeTurn.guidanceEpoch)');
    expect(source).toContain('if (itemEpoch !== activeTurn.guidanceEpoch) return');
    expect(source).toContain('activeTurn.finalItemId = itemId');
  });

  it('keeps structured item and hook lifecycles internal', () => {
    expect(source).toContain("msg.method === 'hook/started' || msg.method === 'hook/completed'");
    expect(source).not.toContain("emitMarker('activity'");
    expect(source).toContain('normalizeCodexAppTimestampMs');
  });

  it('恢复成功时说明终端只显示新输出，执行器名称跟随实际连接', () => {
    for (const [executor, label] of [['codex-app', 'Codex App'], ['traex', 'TraeX']] as const) {
      expect(connectionNotice(executor, true, 'zh')).toBe(`${label} 已恢复原会话，终端仅显示恢复后的新输出。`);
      expect(connectionNotice(executor, true, 'en')).toContain(`${label} resumed the existing conversation`);
      expect(connectionNotice(executor, false)).toBe(`${label} connected.`);
    }
  });

  it('uses the local Botmux title through app-server without adding a naming prompt', () => {
    expect(source).toContain("else if (key === '--title'");
    expect(source).toContain("request('thread/name/set'");
    expect(source).not.toContain('请生成会话标题');
  });

  it('checks hook trust before each turn and fails critical hooks visibly', () => {
    expect(source).toContain("client.request('hooks/list'");
    expect(source).toContain('codexAppHookTrustIssue(response, args.cwd)');
    expect(source).toContain("client.request('turn/interrupt'");
    expect(source).toContain('activeTurn.criticalHookFailure');
  });

  it('accepts the structured same-bot team interrupt control line', () => {
    expect(source).toContain("decoded?.type === 'interrupt'");
    expect(source).toContain('void this.interruptActiveTurn()');
    expect(source).toContain("client.request('turn/interrupt', { threadId, turnId: turn.turnId })");
    expect(source).toContain("emitMarker('interrupt_ack', { acknowledged: true");
  });

  it('enables a narrow output schema only for Agent Team turns', () => {
    expect(source).toContain("import { agentTeamOutputSchema }");
    expect(source).toContain('...(outputSchema ? { outputSchema } : {})');
  });

  it('buffers Team items and forwards only completed non-machine commentary', () => {
    expect(source).toContain('structuredOutput: boolean');
    expect(source).toContain('const turn = makeTurn(!!outputSchema)');
    expect(source).toContain('if (!activeTurn.structuredOutput) process.stdout.write(delta)');
    expect(source).toContain('emitCompletedAssistantMessage(activeTurn, itemId, completedText)');
    expect(source).toContain('isAgentTeamMachineOutput(text)');
    expect(source).toContain('complete: true');
  });

  it('automatically continues bounded HTTP 429 retry-limit failures', () => {
    expect(source).toContain('isCodexAppRetryLimit429(errorMessage)');
    expect(source).toContain('CODEX_APP_RATE_LIMIT_MAX_CONTINUES');
    expect(source).toContain('codexAppAutoContinueDelayMs(autoContinueCount)');
    expect(source).toContain('codexAppAutoContinuePrompt(args.locale)');
    expect(source).toContain("writeLine(autoContinue ? '[auto continue]' : '[user]')");
  });

  it('automatically continues bounded max_output_tokens failures in the same thread', () => {
    expect(source).toContain('isCodexAppOutputLimit(errorMessage)');
    expect(source).toContain('CODEX_APP_OUTPUT_LIMIT_MAX_CONTINUES');
    expect(source).toContain('codexAppOutputLimitDelayMs(outputLimitCount)');
    expect(source).toContain('codexAppOutputLimitPrompt(args.locale)');
    expect(source).toContain('turn.outputLimitError');
  });

  it('reloads a stale Codex auth owner only for a zero-side-effect refresh-token rotation', () => {
    expect(source).toContain('isCodexRefreshTokenRotation(errorMessage)');
    expect(source).toContain('!activeTurn.firstTokenAtMs');
    expect(source).toContain('!activeTurn.toolItems?.size');
    expect(source).toContain('await context.recoverAuthClient()');
    expect(source).toContain('authRecoveryCount >= 1');
  });

  it('overrides resumed legacy threads with the current default provider', () => {
    expect(source).toContain("client.request('config/read', { cwd: args.cwd })");
    expect(source).toContain('defaultThreadModel =');
    expect(source).toContain('defaultThreadModelProvider =');
    expect(source).toContain('?.model ?? defaultThreadModel');
    expect(source).toContain('modelProvider: defaultThreadModelProvider');
    expect(source).toContain('await loadDefaultThreadModel()');
  });
});
