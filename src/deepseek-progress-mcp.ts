/** DeepSeek Harness 的本地 MCP stdio 入口，标准输出只写协议数据。 */
import { createInterface } from 'node:readline';
import { deepseekProgressMcp } from './services/deepseek-public-progress.js';

createInterface({ input: process.stdin }).on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || typeof request !== 'object') return;
  const reply = deepseekProgressMcp(request);
  if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
});
