import { z } from 'zod';
import type { Usage } from '../llm/types.js';

/** 美元 / 百万 token */
export interface Prices {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export type ModelFamily = 'sonnet' | 'opus' | 'haiku' | 'fable';

/** Anthropic 官方价；Bedrock 单独定价，用 MODEL_PRICES 覆盖 */
export const DEFAULT_PRICES: Record<ModelFamily, Prices> = {
  sonnet: { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 },
  opus: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
  haiku: { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 },
  fable: { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 },
};

const FAMILIES = Object.keys(DEFAULT_PRICES) as ModelFamily[];

/** 按模型 id 里的系列名取价格；认不出的按 opus（偏贵，宁可早停） */
export function priceFor(model: string, overrides: Record<string, Prices> = {}): Prices {
  const id = model.toLowerCase();
  // DeepSeek 没有内置价格（价格常变）：填了 MODEL_PRICES.deepseek 就用它，否则按 Opus 估，宁可早停
  if (id.includes('deepseek')) return overrides.deepseek ?? DEFAULT_PRICES.opus;
  const family = FAMILIES.find((f) => id.includes(f)) ?? 'opus';
  return overrides[family] ?? DEFAULT_PRICES[family];
}

export function costUsd(u: Usage, p: Prices): number {
  return (
    (u.inputTokens * p.input + u.cacheWriteInputTokens * p.cacheWrite + u.cacheReadInputTokens * p.cacheRead + u.outputTokens * p.output) /
    1_000_000
  );
}

const priceSchema = z.object({
  input: z.number().min(0),
  cacheWrite: z.number().min(0),
  cacheRead: z.number().min(0),
  output: z.number().min(0),
});
/** 只认四个系列名；写错的键报错，不能静默按官方价算 */
const pricesSchema = z
  .object({ sonnet: priceSchema, opus: priceSchema, haiku: priceSchema, fable: priceSchema, deepseek: priceSchema })
  .partial()
  .strict();

/** 解析 MODEL_PRICES（JSON，键是 sonnet / opus / haiku / fable / deepseek）；格式不对直接报错 */
export function parseModelPrices(raw: string | undefined): Record<string, Prices> {
  if (!raw?.trim()) return {};
  try {
    return pricesSchema.parse(JSON.parse(raw));
  } catch (err) {
    throw new Error(`MODEL_PRICES 格式不对（需要 {"sonnet":{"input":2,"cacheWrite":2.5,"cacheRead":0.2,"output":10}} 这样的 JSON）：${String(err)}`);
  }
}
