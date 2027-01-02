/** 构建和运行机器人独占发布目录；共享 dist 与全局命令在此路径不参与切换。 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { targetReleaseRoot, verifyTargetRestart } from './deploy-target.mjs';
import { homedir } from 'node:os';

/** 方舟子进程发起部署时不能覆盖原生 Codex 的目录。只清理本机器人派生的目录，保留用户自定义值。 */
export function isolatedDaemonEnv(prior, appId) {
  const env = { ...prior };
  if (env.CODEX_HOME === join(homedir(), '.botmux', 'providers', appId, 'ark-codex')) delete env.CODEX_HOME;
  return env;
}

export function stageIsolatedBuild(appId, repoRoot) {
  const root = targetReleaseRoot(appId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(root, '.build-'));
  copyFileSync(join(repoRoot, 'package.json'), join(stage, 'package.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(stage, 'node_modules'), 'dir');
  return stage;
}

export function registerIsolatedBuild(stage, target, head, repoRoot) {
  writeFileSync(join(stage, 'source-release.json'), JSON.stringify({ appId: target.appId, head, repoRoot }), { mode: 0o600 });
  const release = join(targetReleaseRoot(target.appId), head);
  renameSync(stage, release);
  return release;
}

export function activateIsolatedBuild(release, target, before, pm2) {
  const prior = before.find(row => row.name === target.name && row.pid === target.pid).pm2_env;
  const next = join(release, 'dist', 'index-daemon.js');
  if (!existsSync(next)) throw new Error('独立部署产物缺少 daemon 入口');
  const spec = join(release, '.pm2-switch.config.json');
  // 延续目标 daemon 已有的环境、入口参数及日志配置。凭据只保留在原 PM2 环境和专属文件。
  const run = script => {
    const env = isolatedDaemonEnv(prior.env, target.appId);
    // 清理旧双端部署遗留的临时连接。只按端口复用会误连另一台 Git 服务器，保留用户其它显式设置。
    if (/ControlPath=\/tmp\/botmux-pair-[\w-]+\/cm-%p(?:\s|$)/.test(env.GIT_SSH_COMMAND ?? '')) delete env.GIT_SSH_COMMAND;
    const configuration = { name: target.name, script, args: prior.args, cwd: prior.pm_cwd,
      interpreter: prior.exec_interpreter, namespace: prior.namespace, autorestart: prior.autorestart,
      node_args: prior.node_args, stop_exit_codes: prior.stop_exit_codes, restart_delay: prior.restart_delay,
      kill_timeout: prior.kill_timeout, max_restarts: prior.max_restarts, merge_logs: prior.merge_logs, log_date_format: prior.log_date_format,
      out_file: prior.pm_out_log_path, error_file: prior.pm_err_log_path, env };
    writeFileSync(spec, JSON.stringify({ apps: [configuration] }), { mode: 0o600 });
    try { pm2(['start', spec, '--only', target.name], false); }
    finally { rmSync(spec, { force: true }); }
  };
  const inspect = () => JSON.parse(pm2(['jlist']));
  // PM2 restart 保留已登记的脚本路径，因此重新登记同一个目标进程。
  pm2(['delete', target.name], false);
  try {
    run(next);
    const after = inspect();
    const receipt = verifyTargetRestart(target, before, after);
    if (after.find(row => row.name === target.name)?.pm2_env?.pm_exec_path !== next) throw new Error('目标入口回读失败');
    return { ...receipt, entrypoint: next };
  } catch (error) {
    if (inspect().some(row => row.name === target.name)) pm2(['delete', target.name], false);
    run(prior.pm_exec_path);
    throw error;
  }
}
