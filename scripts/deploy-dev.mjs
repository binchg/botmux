#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bumpPatchVersion, readVersionPayload } from './lib/dev-version.mjs';
import { resolveDeployTargets, verifyTargetRestarts, deployPm2Home } from './lib/deploy-target.mjs';
import { homedir } from 'node:os';
import { activateIsolatedBuild, registerIsolatedBuild, stageIsolatedBuild } from './lib/deploy-isolated-target.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const versionPath = join(repoRoot, 'dev-version.json');
const expectedBranch = process.env.BOTMUX_DEPLOY_BRANCH || 'dev';
const expectedCanonical = resolve(process.env.BOTMUX_CANONICAL_DIR || '/home/chenjinbin.i/workspace/d/botmux');
const requiredRemote = /github\.com(?::|\/)binchg\/botmux(?:\.git)?$/;
const sensitivePath = /(^|\/)(?:\.env(?:\.|$)|bots\.json$|id_(?:rsa|ed25519)$|[^/]+\.(?:pem|key|p12|pfx)$)/i;

function run(bin, args, capture = false, env = process.env) {
  const result = spawnSync(bin, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env,
  });
  if (result.status !== 0) {
    const detail = capture ? `\n${result.stderr || result.stdout || ''}` : '';
    throw new Error(`${bin} ${args.join(' ')} 失败（${result.status ?? 'spawn'}）${detail}`);
  }
  return capture ? String(result.stdout || '').trim() : '';
}

function git(args, capture = true) {
  return run('git', args, capture);
}

function parseArgs(argv) {
  let message = '';
  const bots = [];
  let local = false;
  let deferRestart = false;
  let isolated = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--message' || argv[i] === '-m') message = argv[++i] || '';
    else if (argv[i] === '--bot') bots.push(argv[++i] || '');
    else if (argv[i] === '--local') local = true;
    else if (argv[i] === '--defer-restart') deferRestart = true;
    else if (argv[i] === '--isolated-target') isolated = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: corepack pnpm deploy:dev -- --message "fix(scope): 中文描述" [--local] [--defer-restart] [--bot <AppID>] [--isolated-target]...');
      process.exit(0);
    } else if (argv[i] !== '--') throw new Error(`未知参数: ${argv[i]}`);
  }
  if (!message.trim()) throw new Error('必须通过 --message 提供本次提交说明');
  if (/[\r\n]/.test(message)) throw new Error('--message 只允许单行提交标题');
  if (bots.some(bot => !/^cli_[a-z0-9]+$/.test(bot))) throw new Error('--bot 必须为准确 AppID');
  if (isolated && (!bots.length || local)) throw new Error('独立发布要求准确 --bot 和远端 push');
  return { message: message.trim(), local, deferRestart, bots, isolated };
}

/** PM2 操作仅用于已冻结的目标；每条命令都指定隔离目录。 */
function pm2(args, capture = true) {
  // 发布时访问 GitHub 的临时端口与复用连接不能变成机器人的全局 Git 路由。
  const env = { ...process.env, PM2_HOME: deployPm2Home() };
  delete env.GIT_SSH_COMMAND;
  // PM2 还会合并调用方环境。方舟任务启动发布时，不能把子进程专用目录注入守护进程。
  if (/\/\.botmux\/providers\/cli_[a-z0-9]+\/ark-codex\/?$/.test(env.CODEX_HOME ?? '')) delete env.CODEX_HOME;
  return execFileSync(process.execPath, [join(repoRoot, 'node_modules/pm2/bin/pm2'), ...args], {
    cwd: repoRoot, env, encoding: 'utf8', timeout: 30000,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function assertCanonicalCheckout() {
  if (realpathSync(repoRoot) !== realpathSync(expectedCanonical)) {
    throw new Error(`只允许从 canonical checkout 部署: ${expectedCanonical}`);
  }
  const branch = git(['branch', '--show-current']);
  if (branch !== expectedBranch) throw new Error(`只允许部署 ${expectedBranch} 分支，当前为 ${branch || 'detached'}`);
  const remote = git(['remote', 'get-url', '--push', 'origin']);
  if (!requiredRemote.test(remote)) throw new Error(`origin 不是用户 canonical GitHub 仓: ${remote}`);
}

function assertNoSensitiveChanges() {
  const names = new Set([
    ...git(['diff', '--name-only']).split('\n'),
    ...git(['diff', '--cached', '--name-only']).split('\n'),
    ...git(['ls-files', '--others', '--exclude-standard']).split('\n'),
  ].filter(Boolean));
  const blocked = [...names].filter(name => sensitivePath.test(name));
  if (blocked.length) throw new Error(`拒绝自动提交敏感路径: ${blocked.join(', ')}`);
}

function assertNotBehindRemote() {
  git(['fetch', 'origin', expectedBranch], false);
  const counts = git(['rev-list', '--left-right', '--count', `HEAD...origin/${expectedBranch}`])
    .split(/\s+/).map(Number);
  const ahead = counts[0];
  const behind = counts[1];
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) throw new Error('无法判断本地/远程提交关系');
  if (behind > 0) throw new Error(`本地落后 origin/${expectedBranch} ${behind} 个提交，请先安全同步`);
}

function bumpVersion(destination = versionPath, previous = versionPath) {
  const current = readVersionPayload(readFileSync(previous, 'utf8')).version;
  const next = bumpPatchVersion(current);
  writeFileSync(destination, `${JSON.stringify({ version: next }, null, 2)}\n`);
  return { current, next };
}

function verifyRemoteHead(localHead) {
  const output = git(['ls-remote', 'origin', `refs/heads/${expectedBranch}`]);
  const remoteHead = output.split(/\s+/)[0] || '';
  if (remoteHead !== localHead) throw new Error(`push 回读不一致: local=${localHead} remote=${remoteHead || 'missing'}`);
}

function main() {
  const { message, local, deferRestart, bots, isolated } = parseArgs(process.argv.slice(2));
  assertCanonicalCheckout();
  assertNoSensitiveChanges();
  const before = bots.length && (!deferRestart || isolated) ? JSON.parse(pm2(['jlist'])) : undefined;
  const botConfigs = before ? JSON.parse(readFileSync(join(homedir(), '.botmux/bots.json'), 'utf8')) : undefined;
  const targets = before ? resolveDeployTargets(bots, Array.isArray(botConfigs) ? botConfigs : botConfigs.bots, before, repoRoot) : [];
  if (!local) assertNotBehindRemote();
  const stage = isolated ? stageIsolatedBuild(bots[0], repoRoot) : undefined;
  // 同机双入口只构建一次，选取目标中的最高版本递增，各自保留独立发布目录。
  const versions = stage ? targets.map(target => {
    const file = resolve(dirname(before.find(row => row.pid === target.pid).pm2_env.pm_exec_path), '..', 'dev-version.json');
    return existsSync(file) ? file : versionPath;
  }) : [versionPath];
  const version = path => readVersionPayload(readFileSync(path, 'utf8')).version;
  const currentTargetVersion = versions.sort((a, b) => version(b).localeCompare(version(a), 'en', { numeric: true }))[0];
  const { current, next } = bumpVersion(stage ? join(stage, 'dev-version.json') : versionPath,
    existsSync(currentTargetVersion) ? currentTargetVersion : versionPath);

  // 部署门禁使用夹具自己的会话与模型配置，不继承发起发布的机器人身份及路由。
  const testEnv = { ...process.env };
  for (const key of Object.keys(testEnv)) {
    if (/^(BOTMUX|BOT_SHARED|MIXED_MODEL|TRAEX_|ARK_)/.test(key)) delete testEnv[key];
  }

  // 同机还承载活跃会话；限制门禁并发，避免调度延迟污染缓存和进程时序断言。
  run('corepack', ['pnpm', 'exec', 'vitest', 'run', '--project', 'unit', '--maxWorkers', '4',
    'test/session-card-customization.test.ts', 'test/session-model-card-status.test.ts', 'test/session-model-card-refresh.test.ts',
    'test/codex-more-menu.test.ts', 'test/topic-pair.test.ts', 'test/topic-pair-ui.test.ts', 'test/topic-pair-switch.test.ts',
    'test/ark-codex-menu.test.ts', 'test/plan-exec.test.ts', 'test/plan-exec-pair.test.ts', 'test/company-traex.test.ts', 'test/app-runner-thread-resume.test.ts', 'test/session-model-display.test.ts',
    'test/deploy-target.test.ts',
    'test/external-dm-access.test.ts',
    'test/session-card-statistics.test.ts', 'test/session-card-codex-quota.test.ts', 'test/md-card.test.ts',
    'test/agent-plan-workday-budget.test.ts',
    'test/agent-plan-billing.test.ts', 'test/session-agent-plan.test.ts', 'test/session-agent-plan-card.test.ts',
    'test/agent-plan-cost.test.ts', 'test/ark-agent-plan.test.ts', 'test/bytecloud-agent-plan.test.ts', 'test/agent-plan-prices.test.ts', 'test/traex-plan-telemetry.test.ts',
    'test/session-card-task-tag.test.ts', 'test/session-card-bindings.test.ts', 'test/session-card-task-context.test.ts',
    'test/lark-outbound-privacy.test.ts', 'test/lark-outbound-delivery.test.ts', 'test/lark-reply-outbox.test.ts', 'test/lark-client-delivery.test.ts',
    'test/codex-auto-bridge.test.ts', 'test/external-codex-bridge.test.ts', 'test/external-codex-runtime.test.ts',
    'test/codex-owner-ipc.test.ts', 'test/external-codex-incremental.test.ts', 'test/codex-sync-statistics.test.ts', 'test/codex-sync-api.test.ts',
    'test/dev-deploy-version.test.ts', 'test/deploy-target.test.ts', 'test/botmux-wrapper.test.ts', 'test/traex-queue-wait.test.ts', 'test/traex-probe.test.ts', 'test/install-info.test.ts',
    'test/restart-report.test.ts', 'test/codex-app-progress.test.ts', 'test/app-runner-progress-checkpoint.test.ts',
    'test/ark-followup-recovery.test.ts', 'test/ark-session-recovery.test.ts',
    'test/deepseek-stall-watchdog.test.ts', 'test/deepseek-stall-continuation.test.ts',
    'test/plan-exec-reads.test.ts', 'test/trigger-session-cold-resume.test.ts',
    'test/conversation-history.test.ts', 'test/conversation-history-cache.test.ts',
    'test/conversation-history-lineage.test.ts', 'test/conversation-history-turns.test.ts', 'test/conversation-history-live.test.ts', 'test/conversation-history-window.test.ts',
    'test/persistent-app-runner-reload.test.ts', 'test/session-lifecycle-hooks.test.ts',
    'test/codex-app-hook-health.test.ts', 'test/codex-app-runner.test.ts',
    'test/codex-app-auth-recovery.test.ts', 'test/app-runner-auth-recovery.test.ts',
    'test/codex-auth-maintenance.test.ts', 'test/codex-auth-process-lock.test.ts', 'test/app-runner-proactive-auth-reload.test.ts',
    'test/traex-adaptive-model.test.ts', 'test/traex-process-scope.test.ts', 'test/traex-app-launch.test.ts',
    'test/traex-admission-bounds.test.ts', 'test/traex-executor-fallback.test.ts',
    'test/traex-fallback-runner.test.ts', 'test/session-executor.test.ts',
    'test/mixed-model-router.test.ts', 'test/mixed-model-runner.test.ts', 'test/mixed-model-admission.test.ts',
    'test/executor-handoff-tail.test.ts',
    'test/session-model-intent.test.ts', 'test/session-model-input.test.ts',
    'test/session-model-intent-runner.test.ts', 'test/session-model.test.ts', 'test/session-model-card.test.ts',
    'test/session-model-turn-switch.test.ts',
    'test/app-runner-live-model.test.ts',
    'test/codex-app-thread-title.test.ts', 'test/cli-adapters.test.ts',
    'test/agent-team-store.test.ts', 'test/agent-team-capacity-reconcile.test.ts', 'test/agent-team-human-output.test.ts',
    'test/agent-team-command.test.ts', 'test/build-atomic.test.ts',
    'test/session-working-dir-command.test.ts', 'test/session-working-dir.test.ts',
    'test/session-working-dir-api.test.ts', 'test/session-working-dir-runtime.test.ts',
    'test/session-working-dir-ingress.test.ts',
    'test/group-direct-mention-gate.test.ts', 'test/group-topic-followup-delivery.test.ts',
    'test/group-direct-mention-policy.test.ts', 'test/group-owner-topic-entry.test.ts',
    'test/new-session-setup.test.ts', 'test/session-working-dir-choices.test.ts',
    'test/card-handler-repo-select.test.ts', 'test/dashboard-attention-signals.test.ts', 'test/bot-config-store.test.ts'], false, testEnv);
  run('corepack', ['pnpm', 'build'], false, stage ? { ...testEnv, BOTMUX_BUILD_DIST: join(stage, 'dist') } : process.env);

  // 本地部署保留无关的未跟踪迁移产物；新增源码须在使用 --local 前明确暂存。
  git(['add', local ? '-u' : '-A'], false);
  git(['diff', '--cached', '--check'], false);
  const staged = git(['diff', '--cached', '--name-only']);
  if (!staged) throw new Error('没有可提交改动');
  git(['commit', '-m', message, '-m', `Dev-Version: v${next}`], false);
  const head = git(['rev-parse', 'HEAD']);
  if (!local) {
    git(['push', 'origin', `HEAD:${expectedBranch}`], false);
    verifyRemoteHead(head);
  }

  // 只有远程回读已包含当前 HEAD 后，才能改变 live 运行态。
  const releases = [];
  if (stage) for (const [index, target] of targets.entries()) {
    const copy = index ? stageIsolatedBuild(target.appId, repoRoot) : stage;
    if (index) {
      cpSync(join(releases[0], 'dist'), join(copy, 'dist'), { recursive: true });
      copyFileSync(join(releases[0], 'dev-version.json'), join(copy, 'dev-version.json'));
    }
    releases.push(registerIsolatedBuild(copy, target, head, repoRoot));
  }
  const release = releases[0];
  let targetedRestarts;
  if (!deferRestart) {
    if (!release) run('corepack', ['pnpm', 'use:here']);
    if (targets.length) {
      // 重新核对冻结进程，构建或推送期间发生漂移则停止，不扩大重启范围。
      const latest = JSON.parse(pm2(['jlist']));
      const matched = resolveDeployTargets(bots, Array.isArray(botConfigs) ? botConfigs : botConfigs.bots, latest, repoRoot);
      if (matched.some((target, index) => target.pid !== targets[index].pid)) throw new Error('目标 PID 已漂移');
      if (release) {
        for (const [index, target] of targets.entries()) {
          const currentApps = JSON.parse(pm2(['jlist']));
          if (!currentApps.some(app => app.name === target.name && app.pid === target.pid)) throw new Error('定向切换前 PID 漂移');
          activateIsolatedBuild(releases[index], target, currentApps, pm2);
        }
        targetedRestarts = verifyTargetRestarts(targets, before, JSON.parse(pm2(['jlist'])));
      }
      else {
        pm2(['restart', ...targets.map(target => target.name)], false);
        targetedRestarts = verifyTargetRestarts(targets, before, JSON.parse(pm2(['jlist'])));
      }
    } else run('corepack', ['pnpm', 'daemon:restart']);
  }
  const runtimeVersion = execFileSync(process.execPath, [join(release ?? repoRoot, 'dist', 'cli.js'), '--version'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim().replace(/^v/, '');
  if (runtimeVersion !== next) throw new Error(`运行时版本回读失败: expected=${next} actual=${runtimeVersion}`);

  console.log(JSON.stringify({
    ok: true,
    version: { previous: current, current: next },
    commit: head,
    remote: `origin/${expectedBranch}`,
    pushVerified: !local,
    deployedAfterPush: !local,
    localDeployment: local,
    restartDeferred: deferRestart,
    ...(release ? { isolatedRelease: release, isolatedReleases: releases } : {}),
    ...(targetedRestarts ? { targetedRestarts,
      ...(targetedRestarts.length === 1 ? { targetedRestart: targetedRestarts[0] } : {}) } : {}),
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(`deploy-dev: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
