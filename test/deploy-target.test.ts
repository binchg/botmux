/** 定向部署必须绑定准确机器人与 canonical 入口，不能重启其它机器人。 */
import { expect, it } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isolatedDaemonEnv } from '../scripts/lib/deploy-isolated-target.mjs';

it('发布时清理本机方舟子进程目录，保留原生自定义目录和其它机器人的设置', () => {
  const prior = { CODEX_HOME: join(homedir(), '.botmux', 'providers', 'cli_snow', 'ark-codex'), KEEP: '1' };
  expect(isolatedDaemonEnv(prior, 'cli_snow')).toEqual({ KEEP: '1' });
  expect(isolatedDaemonEnv(prior, 'cli_x')).toEqual(prior);
  expect(isolatedDaemonEnv({ CODEX_HOME: '/custom' }, 'cli_snow').CODEX_HOME).toBe('/custom');
});
import { resolveDeployTarget, verifyTargetRestart, resolveDeployTargets, verifyTargetRestarts } from '../scripts/lib/deploy-target.mjs';

/** 最小 PM2 快照，不含凭据与其它环境变量。 */
const app = (name: string, index: number, pid: number, path = '/repo/dist/index-daemon.js') => ({ name, pid,
  pm2_env: { status: 'online', pm_exec_path: path, env: { BOTMUX_BOT_INDEX: String(index) } } });
const bots = [{ larkAppId: 'cli_snow' }, { larkAppId: 'cli_x' }];
it('只选择准确 AppID，回读时要求其它进程 PID 不变', () => {
  const before = [app('snow', 0, 10), app('x', 1, 20)];
  const target = resolveDeployTarget('cli_x', bots, before, '/repo');
  expect(target.name).toBe('x');
  expect(verifyTargetRestart(target, before, [before[0], app('x', 1, 21)]).otherProcessesPreserved).toBe(true);
  expect(() => verifyTargetRestart(target, before, [app('snow', 0, 11), app('x', 1, 21)])).toThrow('非目标');
  expect(() => verifyTargetRestart(target, before, before)).toThrow('回读失败');
});
it('拒绝未知 AppID、重复机器人、错误 checkout 与重复目标进程', () => {
  const apps = [app('x', 1, 20)];
  expect(() => resolveDeployTarget('cli_missing', bots, apps, '/repo')).toThrow();
  expect(() => resolveDeployTarget('cli_x', [...bots, bots[1]], apps, '/repo')).toThrow();
  expect(() => resolveDeployTarget('cli_x', bots, [app('x', 1, 20, '/other/dist/index-daemon.js')], '/repo')).toThrow();
  expect(() => resolveDeployTarget('cli_x', bots, [...apps, ...apps], '/repo')).toThrow();
});

it('多目标发布仅替换指定集合，拒绝漏重启及其它进程漂移', () => {
  const before = [app('snow', 0, 10), app('x', 1, 20), app('other', 2, 30)];
  const targets = resolveDeployTargets(['cli_snow', 'cli_x', 'cli_snow'], bots, before, '/repo');
  expect(targets).toHaveLength(2);
  const after = [app('snow', 0, 11), app('x', 1, 21), before[2]];
  expect(verifyTargetRestarts(targets, before, after)).toHaveLength(2);
  expect(() => verifyTargetRestarts(targets, before, [after[0], before[1], before[2]])).toThrow('回读失败');
  expect(() => verifyTargetRestarts(targets, before, [...after.slice(0, 2), app('other', 2, 31)])).toThrow('非目标');
  expect(() => resolveDeployTargets(['cli_snow', 'cli_missing'], bots, before, '/repo')).toThrow();
});
