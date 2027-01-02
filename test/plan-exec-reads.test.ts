/** 复现原生 CLI 的检索、行号读取和引号拼接，任何写入或未识别动作都保留差异审查。 */
import { expect, it } from 'vitest';
import { makeTurn } from '../src/services/app-runner-protocol.js';
import { recordConfirmedReads, requestedPaths } from '../src/services/plan-exec-reads.js';

function fixture() {
  const turn = makeTurn();
  turn.planCwd = '/repo';
  turn.planPaths = requestedPaths('核对 /docs/mode.md 和 /docs/notes.md 。');
  const check = (command: string, actions: string[], exitCode = 0) => recordConfirmedReads(turn, {
    type: 'commandExecution', status: 'completed', cwd: '/repo', command, exitCode,
    commandActions: actions.map((type, i) => ({ type, path: i === 0 ? '/docs/mode.md' : '/docs/notes.md' })),
  });
  return { turn, check };
}

it('分步搜索后按行读取，只把实际读过的文件交给终审', () => {
  const { turn, check } = fixture();
  const rg = `/usr/bin/bash -c "rg -n '协同|追问|"'^## '"' /docs/mode.md; rg -n '"'^## |''^### |追问|重启'"' /docs/notes.md | tail -40"`;
  expect(check(rg, ['search', 'search'])).toBe(true);
  expect(turn.confirmedReads?.size).toBe(0);
  const read = `/usr/bin/bash -c "sed -n '89,104p' /docs/mode.md; sed -n '1,18p' /docs/notes.md"`;
  expect(check(read, ['read', 'read'])).toBe(true);
  expect([...turn.confirmedReads!]).toEqual(['mode.md', 'notes.md']);
});

it('单段检索和管道截取不产生额外文件回执，失败检索不放行', () => {
  const { turn, check } = fixture();
  const rg = `/usr/bin/bash -c 'rg -n "export async function|const pass" /docs/mode.md /docs/notes.md'`;
  expect(check(rg, ['search'])).toBe(true);
  expect(check("rg -n '目标' /docs/mode.md | head -n 12", ['search'])).toBe(true);
  expect(check(rg, ['search'], 1)).toBeFalsy();
  expect(turn.confirmedReads?.size).toBe(0);
});

it.each([
  ['sed -i s/a/b/g /docs/mode.md', 'read'],
  ["sed -n '1w output' /docs/mode.md", 'read'],
  ["sed -n '1p' /docs/mode.md > output", 'read'],
  ["sed -n '1p' /docs/mode.md; touch output", 'read'],
  ["rg -n '协同' /docs/mode.md | tee output", 'search'],
  ['rg -n "$(touch output)" /docs/mode.md', 'search'],
  ["rg --pre helper '协同' /docs/mode.md", 'search'],
  ["rg -n '协同' /docs/mode.md", 'unknown'],
  ["rg -n '协同' /docs/mode.md; rg -n '测试' /docs/notes.md", 'search'],
])('不跳过可能写入或动作不完整的命令 %s', (command, type) => {
  expect(fixture().check(command, [type])).toBe(false);
});
