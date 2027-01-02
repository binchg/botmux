/** 只在当前仓库内选取有限的源码片段。计划、工作区基线和执行报告都在内存中，不写入用户仓库。 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { redactOutboundText } from '../im/lark/outbound-redaction.js';

const allowed = /(?:\.(?:[cm]?[jt]sx?|[ch]pp|[ch]|py|go|kt[s]?|java|rs|swift|m[m]?|ets|dart|vue|css|html|scss|sh|md|sql|gradle|xml|yaml|yml|toml|rb|php|proto|scala|lua|cs|json)|^(?:Makefile|Dockerfile|go\.mod))$/i;
const privatePath = /(?:^|\/)(?:\.|node_modules\/|vendor\/|build\/|dist\/)|(?:auth|secret|password|token|credential|keystore|id_rsa|private[-_]?key|local\.properties)/i;

export function safePlanPath(path: string) {
  return path.length <= 300 && !isAbsolute(path) && !/[\x00-\x1f\\]/.test(path)
    && !privatePath.test(path) && allowed.test(basename(path));
}
function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
      cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { throw new Error('强弱协同未能读取 Git 工作区，已停止，不切换到其他模型。'); }
}
function status(root: string) {
  const entries = git(root, 'status', '--porcelain=v1', '--no-renames', '-z', '-uall').split('\0').filter(Boolean);
  return new Map(entries.map(entry => [entry.slice(3), entry.slice(0, 2)]));
}
function source(root: string, file: string) {
  const path = join(root, file);
  try {
    if (!safePlanPath(file) || resolve(root, file) !== path || realpathSync(path) !== path) return;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 384 * 1024 || stat.nlink !== 1) return;
    const text = readFileSync(path, 'utf8');
    if (!text.includes('\0')) return text;
  } catch { /* 删除项和不可读取的文件不跟随链接。 */ }
}

export function planEvidence(cwd: string, task: string) {
  const root = realpathSync(git(cwd, 'rev-parse', '--show-toplevel').trim());
  let base: string;
  try { base = git(root, 'rev-parse', '--verify', 'HEAD').trim(); } catch { base = ''; }
  const before = status(root);
  // 只保留少量已有脏文件用于比对。超过预算的内容不送给终审，不冒认本次修改。
  const dirty = new Map<string, string>();
  let remaining = 1024 * 1024;
  for (const name of before.keys()) {
    if (remaining <= 0 || dirty.size >= 50) break;
    const old = source(root, name);
    if (old !== undefined) { dirty.set(name, old); remaining -= Buffer.byteLength(old); }
  }
  const ask = task.toLowerCase();
  const tokens = new Set(ask.match(/[a-z][a-z0-9_]{2,}/g));
  const score = (file: string) => {
    const leaf = basename(file).toLowerCase();
    return (ask.includes(leaf) ? 100 : 0) + (file === 'AGENTS.md' ? 25 : 0)
      + (file === 'package.json' || file === 'go.mod' ? 5 : 0)
      + leaf.split(/[_.-]/).filter(key => tokens.has(key)).length * 10;
  };
  const tracked = git(root, 'ls-files', '-z').split('\0').filter(safePlanPath);
  const files = [...new Set([...tracked, ...[...dirty.keys()].filter(name => ask.includes(basename(name).toLowerCase()))])]
    .map(name => ({ name, score: score(name) }))
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  const snippets = files.filter(f => f.score > 0 || files.length <= 8).slice(0, 8).map(({ name }) =>
    name + '\n' + (source(root, name) ?? '').slice(0, 3000));
  const context = redactOutboundText([files.slice(0, 100).map(f => f.name).join('\n'), ...snippets].join('\n').slice(0, 28000));

  /** 包含已提交、已暂存、工作树和新增文件。旧脏文件只交出本轮改变的区段。 */
  const review = () => {
    const after = status(root);
    const changed = base ? git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, '--').split('\0') : [];
    const files = new Set([...changed, ...after.keys(), ...dirty.keys()]);
    const parts: string[] = [];
    let incomplete = false;
    for (const file of files) {
      if (!file) continue;
      if (!safePlanPath(file) || (before.has(file) && !dirty.has(file))) {
        incomplete = true;
        continue;
      }
      const text = source(root, file);
      const old = dirty.get(file);
      if (old !== undefined && text === old) continue;
      if (parts.length >= 32 || parts.join('').length >= 32000) { incomplete = true; break; }
      const state = after.get(file) ?? '已提交或恢复';
      let diff: string;
      if (old !== undefined) {
        if (text === undefined && !state.includes('D')) { incomplete = true; continue; }
        const a = old.split('\n'), b = (text ?? '').split('\n');
        let i = 0, end = 0;
        while (i < a.length && a[i] === b[i]) i++;
        while (end < Math.min(a.length, b.length) - i && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
        diff = a.slice(i, a.length - end).map(s => '-' + s).concat(b.slice(i, b.length - end).map(s => '+' + s)).join('\n');
      } else if (state === '??' || !base) {
        diff = text ?? '[未读取新增文件]';
        if (text === undefined) incomplete = true;
      } else {
        if (text === undefined && !state.includes('D')) { incomplete = true; continue; }
        diff = git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', base, '--', file);
      }
      parts.push(state + ' ' + file + '\n' + diff);
    }
    const raw = parts.join('\n');
    const bytes = Buffer.from(redactOutboundText(raw));
    return { text: bytes.subarray(0, 32768).toString(), incomplete: incomplete || bytes.length > 32768, files: parts.length };
  };
  return { context, review };
}
