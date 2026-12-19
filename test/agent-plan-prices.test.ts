/** 使用真实 Node 子进程复现 PM2 IPC 继承问题，不访问外部网络。 */
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchReferencePrices } from '../src/services/agent-plan-prices.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

/** 合成 CLI 只提供 HTTP 状态与价格，输出流遵守 Kaboo 的约定。 */
function cli(status = 200, exit = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-price-cli-')); dirs.push(dir);
  const snapshot = { source: 'fixture', prices: [{ model: 'openai/gpt-a', inputPricePerMTok: 10,
    outputPricePerMTok: 50, cacheReadPricePerMTok: 1, cacheCreationPricePerMTok: 12.5, source: 'fixture' }] };
  writeFileSync(join(dir, 'kaboo-cli'), `#!${process.execPath}
process.stderr.write(${JSON.stringify(JSON.stringify(snapshot))});
process.stdout.write('${status} 0.001\\n');
process.exitCode = ${exit};
`, { mode: 0o700 });
  return { ...process.env, PATH: `${dir}:${process.env.PATH}`, NODE_CHANNEL_FD: '999', NODE_CHANNEL_SERIALIZATION_MODE: 'json' };
}

it('继承失效 PM2 通信描述符仍可正常读取 CLI 的真实双流响应', async () => {
  const env = cli();
  expect(await fetchReferencePrices(env)).toMatchObject({ source: 'fixture', prices: [{ model: 'openai/gpt-a' }] });
  expect(env.NODE_CHANNEL_FD).toBe('999');
});

it('有价格正文也必须同时满足 HTTP 成功和 CLI 正常退出', async () => {
  await expect(fetchReferencePrices(cli(403))).rejects.toThrow('kaboo_prices_unavailable');
  await expect(fetchReferencePrices(cli(200, 1))).rejects.toThrow('kaboo_prices_unavailable');
});
