import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginSessionModelReplyEpoch, formatSessionModelReply, formatSessionModelReplyParts, isTraexModelReply } from '../src/services/session-model-reply-budget.js';
import { sessionModelDisplay, withSessionModelDisplay } from '../src/services/session-model-display.js';

const roots: string[] = [];
const temp = () => { const p = mkdtempSync(join(tmpdir(), 'reply-budget-')); roots.push(p); return p; };
beforeEach(() => {
  vi.stubEnv('ARK_AGENT_PLAN_ROOT', undefined);
  vi.stubEnv('ARK_AGENT_PLAN_APP_ID', undefined);
  vi.stubEnv('BOTMUX_LARK_APP_ID', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); roots.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })); });
const display = sessionModelDisplay({ sessionId: 'test', pid: process.pid, protocol: 4, phase: 'running',
  updatedAt: new Date().toISOString(), selection: { executor: 'traex', model: 'gpt-6.1-sol', effort: 'xhigh' },
  routing: { executor: 'traex', effort: 'xhigh', loadPercent: 86 } });
const stamped = (text: string) => withSessionModelDisplay(text, display);

describe('shared model reply budget', () => {
  it('shares first two labels across automatic and explicit replies; final is always labeled', () => {
    const dir = temp(); beginSessionModelReplyEpoch(dir, 's');
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('auto first')))).toBe(true);
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', 'explicit second', false, display))).toBe(true);
    expect(formatSessionModelReply(dir, 's', stamped('auto middle'))).toBe('auto middle');
    expect(formatSessionModelReply(dir, 's', 'explicit middle', false, display)).toBe('explicit middle');
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('last'), true))).toBe(true);
    beginSessionModelReplyEpoch(dir, 's');
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('follow-up first')))).toBe(true);
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('follow-up second')))).toBe(true);
    // Automatic reselection changes actual model, not user epoch.
    expect(formatSessionModelReply(dir, 's', stamped('reselected middle'))).toBe('reselected middle');
    expect(isTraexModelReply(formatSessionModelReply(dir, 'other', stamped('other session')))).toBe(true);
  });

  it('does not consume a budget for empty, machine JSON or non-TraeX messages', () => {
    const dir = temp();
    const json = '{"attemptId":"a","revisionId":"r","status":"success","summary":"ok","evidenceRefs":[],"metrics":{}}';
    for (const text of ['', json, 'ordinary message']) expect(formatSessionModelReply(dir, 's', text)).toBe(text);
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('first')))).toBe(true);
    expect(isTraexModelReply(formatSessionModelReply(dir, 's', stamped('second')))).toBe(true);
  });

  it.each([
    ['agent-plan-codex', 'gpt-6.2-sol', 'xhigh', 'ArkSol-xhigh'],
    ['agent-plan-codex', 'gpt-6.2-astra', 'high', 'ArkAstra-high'],
    ['deepseek-harness', 'deepseek-v4.1-flash-1214', 'max', 'DSFlash-max'],
  ] as const)('方舟 %s %s 的模型短码只显示一次，作为最终页脚模型短码返回', (executor, model, effort, tag) => {
    const dir = temp();
    const plan = sessionModelDisplay({ sessionId: 'test', pid: process.pid, protocol: 4, phase: 'running', mixed: {},
      updatedAt: new Date().toISOString(), selection: { executor, model, effort } });
    const progress = withSessionModelDisplay('已确认分支。', plan);
    expect(isTraexModelReply(progress)).toBe(true);
    expect(formatSessionModelReplyParts(dir, 's', progress)).toEqual({ text: '已确认分支。' });
    expect(formatSessionModelReplyParts(dir, 's', '继续核对。', false, plan)).toEqual({ text: '继续核对。' });
    const final = formatSessionModelReplyParts(dir, 's', withSessionModelDisplay('验证完成。', plan), true);
    expect(final).toEqual({ text: '验证完成。', footerModel: tag });
    expect(formatSessionModelReply(dir, 's', withSessionModelDisplay('验证完成。', plan), true)).toBe('验证完成。');
    expect(formatSessionModelReplyParts(dir, 's', final.text, true, plan)).toEqual(final);
  });

  it.each([
    ['deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214', 'max', 'TraeX-Flash-max'],
    ['gpt-6.2-sol', 'GPT-6.2-Sol', 'xhigh', 'TraeX-Sol-xhigh'],
    ['gpt-6.2-astra-ap', 'GPT-6.2-Astra', 'high', 'TraeX-Astra-high'],
    ['kimi-k3.1-pro-ap', 'Kimi-K3.1-Pro', 'max', 'TraeX-Kimi-K3.1-Pro-max'],
    ['glm-5.4-ap', 'GLM-5.4', 'max', 'TraeX-GLM-5.4-max'],
  ] as const)('套餐 TraeX %s 的短码带执行器前缀，作为最终页脚模型短码返回', (model, displayName, effort, tag) => {
    vi.stubEnv('ARK_AGENT_PLAN_ROOT', '/tmp/agent-plan');
    vi.stubEnv('ARK_AGENT_PLAN_APP_ID', 'cli_plan');
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_plan');
    const dir = temp();
    const plan = sessionModelDisplay({ sessionId: 'test', pid: process.pid, protocol: 4, phase: 'running',
      mixed: { displayName }, updatedAt: new Date().toISOString(), selection: { executor: 'traex', model, effort } });
    const progress = withSessionModelDisplay('已确认分支。', plan);
    expect(isTraexModelReply(progress)).toBe(true);
    expect(formatSessionModelReplyParts(dir, 's', progress)).toEqual({ text: '已确认分支。' });
    expect(formatSessionModelReplyParts(dir, 's', '继续核对。', false, plan)).toEqual({ text: '继续核对。' });
    const final = formatSessionModelReplyParts(dir, 's', progress.replace('已确认分支。', '验证完成。'), true);
    expect(final).toEqual({ text: '验证完成。', footerModel: tag });
    expect(formatSessionModelReply(dir, 's', progress.replace('已确认分支。', '验证完成。'), true)).toBe('验证完成。');
    expect(formatSessionModelReplyParts(dir, 's', final.text, true, plan)).toEqual(final);
    expect(formatSessionModelReplyParts(dir, 's', '仅显式回执。', true, plan)).toEqual({ text: '仅显式回执。', footerModel: tag });
  });

  it('serializes reservations across processes and stores no message body', async () => {
    const dir = temp(); beginSessionModelReplyEpoch(dir, 's');
    const modulePath = resolve('src/services/session-model-reply-budget.ts');
    const run = () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
        `import {formatSessionModelReply} from ${JSON.stringify(modulePath)};process.stdout.write(formatSessionModelReply(${JSON.stringify(dir)},'s',${JSON.stringify(stamped('private body'))}));`]);
      let out = '', err = ''; child.stdout.on('data', x => out += x); child.stderr.on('data', x => err += x);
      child.on('error', reject); child.on('exit', code => code === 0 ? resolve(out) : reject(new Error(err)));
    });
    const outputs = await Promise.all(Array.from({ length: 6 }, run));
    expect(outputs.filter(isTraexModelReply)).toHaveLength(2);
    const { readdirSync } = await import('node:fs');
    const path = join(dir, 'session-models', readdirSync(join(dir, 'session-models')).find(x => x.endsWith('.reply-budget.json'))!);
    expect(readFileSync(path, 'utf8')).not.toContain('private body');
  }, 15000);
});
