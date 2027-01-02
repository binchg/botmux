/** 只汇总成功读取的文件名，不向终审传命令、终端输出或额外路径。 */
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import type { ActiveTurn, JsonObject } from './app-runner-types.js';

/** 用户明确点名的绝对路径可跨目录。不能用其它目录的同名文件替代。 */
export function requestedPaths(text: string): Set<string> {
  const paths = new Set<string>();
  for (const m of text.matchAll(/\/[\p{L}\d_.\/-]+/gu)) {
    if (m[0].length <= 512) paths.add(resolve(m[0]));
    if (paths.size >= 64) break;
  }
  return paths;
}

/** 多文件 cat 有时只提供一条 unknown 动作。只接受纯文件列表，不推断管道、变量或复合命令。 */
function plainCat(command: unknown): string[] {
  if (typeof command !== 'string' || command.length > 8192) return [];
  const shell = /^(?:(?:\/usr)?\/bin\/)?(?:ba|z)?sh -l?c (['"])(.*)\1$/u.exec(command);
  const line = (shell?.[2] ?? command).trim();
  const parts = line.split(/\s*&&\s*/u);
  if (!parts.every(part => /^(?:\/bin\/)?cat(?:[ \t]+--)?(?:[ \t]+[\p{L}\d_.\/][\p{L}\d_.\/-]*)+$/u.test(part))) return [];
  return parts.flatMap(part => part.split(/[ \t]+/u).slice(1).filter(file => file !== '--'));
}

/** 核对原命令和每个动作。原生动作可能省略管道和重定向，不能单凭动作名称跳过差异终审。 */
function readOnlyCommands(command: unknown, actions: JsonObject[]): boolean {
  if (typeof command !== 'string' || command.length > 8192 || !actions.length || /[\r\n<>$`\\]/u.test(command)) return false;
  // 还原 CLI 展示 shell 参数时拼接的多段引号，不求值，不执行。
  const wrapper = /^(?:(?:\/usr)?\/bin\/)?(?:ba|z)?sh -l?c ((?:"[^"]*"|'[^']*')+)$/u.exec(command);
  const line = wrapper ? wrapper[1].replace(/"([^"]*)"|'([^']*)'/gu, (_, a, b) => a ?? b) : command;
  const commands = line.trim().split(/\s*(?:;|&&)\s*/u);
  if (commands.length !== actions.length) return false;
  return commands.every((part, i) => {
    const action = actions[i];
    if (action?.type === 'read') {
      // sed 只允许打印行号范围，排除 -i、w、e 等有副作用的程序。
      return /^(?:sed -n (?:'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)|(?:head|tail) -(?:n )?\d+|cat)(?: +[\p{L}\d_./][\p{L}\d_./-]*)+$/u.test(part);
    }
    // 检索只允许普通词或引号内的模式，允许用行数截取结果。成功检索不冒充文件读取回执。
    return action?.type === 'search'
      && /^rg (?:-n )?(?:'[^'-][^']*'|"[^"-][^"]*"|[\p{L}\d_.]+)(?: +[\p{L}\d_./][\p{L}\d_./-]*)+(?: *\| *(?:head|tail) -(?:n )?\d+)?$/u.test(part);
  });
}

export function recordConfirmedReads(turn: ActiveTurn, item: JsonObject) {
  if (!turn.planCwd || item.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0) return;
  const reads = turn.confirmedReads ??= new Set();
  const add = (file: unknown) => {
    if (typeof file !== 'string' || !file || reads.size >= 32) return;
    if (!isAbsolute(file) && (typeof item.cwd !== 'string' || !isAbsolute(item.cwd))) return;
    const path = isAbsolute(file) ? resolve(file) : resolve(item.cwd, file);
    const name = basename(path);
    if (!/^[\p{L}\d_][\p{L}\d_.-]{0,99}$/u.test(name)) return;
    if (turn.planPaths?.has(path) || (dirname(path) === resolve(turn.planCwd!)
      && ![...turn.planPaths ?? []].some(requested => basename(requested) === name))) reads.add(name);
  };
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  for (const action of actions) {
    if (action?.type === 'read') add(action.path);
  }
  const files = plainCat(item.command);
  for (const file of files) add(file);
  return files.length > 0 || readOnlyCommands(item.command, actions);
}
