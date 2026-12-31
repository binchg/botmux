/** Kaboo 实时价格快照；只查价格表，不上传本机用量、不改登录或自动升级。 */
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentPlanProbeEnv } from './agent-plan-env.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface ReferencePrice {
  model: string;
  inputPricePerMTok: number;
  outputPricePerMTok: number;
  cacheReadPricePerMTok: number;
  cacheCreationPricePerMTok: number;
  source: string;
}
export interface PriceSnapshot { prices: ReferencePrice[]; source: string; updatedAt?: string }
const sharedPrices = 'reference-prices.json';
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** 金额沿用 Kaboo 的 USD/百万 Token，缺字段不补成零价。 */
export function parseReferencePrices(value: any): PriceSnapshot {
  if (!Array.isArray(value?.prices)) throw new Error('kaboo_prices_invalid');
  const prices = value.prices.filter((row: any) => typeof row.model === 'string'
    && [row.inputPricePerMTok, row.outputPricePerMTok, row.cacheReadPricePerMTok, row.cacheCreationPricePerMTok].every(finite));
  return { prices, source: String(value.source ?? 'kaboo'),
    ...(typeof value.lastFetchedAt === 'string' && Number.isFinite(Date.parse(value.lastFetchedAt)) ? { updatedAt: value.lastFetchedAt } : {}) };
}

/** CLI 复用自己的认证，仅提取价格 JSON；不记录 stderr 中的认证或错误原文。 */
export function fetchReferencePrices(env = process.env): Promise<PriceSnapshot> {
  return new Promise((resolve, reject) => {
    execFile('kaboo-cli', ['api', 'GET', '/api/usage/model-prices', '--max-time', '10', '--print-body'],
      { env: { ...agentPlanProbeEnv(env), KABOO_AUTO_UPDATE: '0' }, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error || !/^200\s/m.test(stdout)) { reject(new Error('kaboo_prices_unavailable')); return; }
        try { resolve(parseReferencePrices(JSON.parse(stderr))); }
        catch { reject(new Error('kaboo_prices_invalid')); }
      });
  });
}

const normalized = (model: string) => model.toLowerCase().replace(/^(openai|deepseek|z-ai|moonshotai|bytedance-seed)\//, '')
  .replace(/^doubao-/, '').replace(/__\w+$/, '').replace(/^seed-(\d+)-(\d+)-/, 'seed-$1.$2-').replace(/-ap$/, '');

/** 先精确匹配；带日期构建只允许同系列基础价，显式标注参考型号，禁止跨档猜价。 */
export function matchReferencePrice(model: string, prices: ReferencePrice[]): { price: ReferencePrice; approximate: boolean } | undefined {
  const name = normalized(model);
  const exact = prices.find(row => normalized(row.model) === name);
  if (exact) return { price: exact, approximate: false };
  const base = name.replace(/-\d{4,8}$/, '');
  const fallback = base !== name ? prices.find(row => normalized(row.model) === base) : undefined;
  return fallback ? { price: fallback, approximate: true } : undefined;
}

/** 由 daemon 复用原价表刷新的结果，运行器只读专属套餐所需型号。 */
export function rememberPlanPrices(root: string, snapshot: PriceSnapshot, models: string[], now = Date.now()): void {
  const prices = [...new Set(models.flatMap(id => matchReferencePrice(id, snapshot.prices)?.price ?? []))];
  if (!prices.length) return;
  try {
    atomicWriteFileSync(join(root, sharedPrices), JSON.stringify({ ...snapshot, prices, observedAt: now }), { mode: 0o600 });
  } catch { /* 价表不可写时继续使用 Token 监控。 */ }
}

export function readPlanPrices(root: string, now = Date.now()): PriceSnapshot | undefined {
  try {
    const path = join(root, sharedPrices);
    if (statSync(path).size > 65_536) return;
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isFinite(value.observedAt) && now - value.observedAt <= 24 * 3600_000) return parseReferencePrices(value);
  } catch { /* 缺少参考价时不伪造零费用。 */ }
}

export interface PricedTokens { input: number; output: number; cached: number; created: number }

/** 输入包含缓存读写、输出包含推理；只有互斥分量参与乘价，不能重复收费。 */
export function referenceCost(tokens: PricedTokens, price: ReferencePrice): number {
  const cached = Math.min(tokens.cached, tokens.input), created = Math.min(tokens.created, tokens.input - cached);
  // 未给单独写缓存价时，沿用普通输入价，不把写缓存免费化。
  return ((tokens.input - cached - created) * price.inputPricePerMTok + cached * price.cacheReadPricePerMTok
    + created * (price.cacheCreationPricePerMTok || price.inputPricePerMTok) + tokens.output * price.outputPricePerMTok) / 1e6;
}

/** 单价直接跟在各模型状态下，注明同系列参考，美元账单不会由此伪造。 */
export function referencePriceLabel(model: string, prices: ReferencePrice[]): string {
  const match = matchReferencePrice(model, prices);
  if (!match) return '参考价未收录';
  const p = match.price;
  return `参考 $/百万 Token：入 ${p.inputPricePerMTok} / 缓存读 ${p.cacheReadPricePerMTok} / 出 ${p.outputPricePerMTok}`
    + (match.approximate ? `（按 ${p.model.split('/').at(-1)}）` : '');
}
