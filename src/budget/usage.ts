import type { Usage } from '../llm/types.js';
import type { ByKind, UsageKind } from '../store.js';

/** 每天的 AI 用量（上海时区的日期），留最近 90 天 */
export interface UsageDay {
  usd: number;
  byKind: ByKind;
  /** 模型（去掉 global.anthropic. 这类前缀）→ 花费、调用次数、token */
  byModel: Record<string, { usd: number; calls: number; inputTokens: number; outputTokens: number }>;
  calls: number;
  /** 不含缓存的输入 */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export const USAGE_DAYS = 90;
const LABEL: Record<UsageKind, string> = { analysis: '分析', fix: '修复', draft: '草稿', light: '轻量' };
const usd = (n: number) => `$${n.toFixed(2)}`;
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export const modelKey = (model: string) => model.replace(/^(global|us|eu|apac)\.anthropic\./, '').replace(/^anthropic\./, '');

/** 把一次调用记进当天（原地修改 days），只留最近 USAGE_DAYS 天 */
export function addUsage(days: Record<string, UsageDay>, date: string, kind: UsageKind, model: string, u: Usage, cost: number): void {
  const d = (days[date] ??= { usd: 0, byKind: { analysis: 0, fix: 0, draft: 0, light: 0 }, byModel: {}, calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 });
  d.usd += cost;
  // 加 light 之前的记录没有这一项
  d.byKind[kind] = (d.byKind[kind] ?? 0) + cost;
  d.calls++;
  d.inputTokens += u.inputTokens;
  d.cacheReadTokens += u.cacheReadInputTokens;
  d.cacheWriteTokens += u.cacheWriteInputTokens;
  d.outputTokens += u.outputTokens;
  const m = (d.byModel[modelKey(model)] ??= { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 });
  m.usd += cost;
  m.calls++;
  m.inputTokens += u.inputTokens + u.cacheReadInputTokens + u.cacheWriteInputTokens;
  m.outputTokens += u.outputTokens;
  for (const old of Object.keys(days).sort().slice(0, -USAGE_DAYS)) delete days[old];
}

/** 私信「用量」：今天的明细、最近 7 天、本月合计 */
export function renderUsage(days: Record<string, UsageDay>, today: string, limitUsd: number): string {
  const dates = Object.keys(days).sort();
  if (!dates.length) return '📊 还没有用量记录';
  const t = days[today];
  const lines = [`📊 *AI 用量*`];
  if (t) {
    lines.push(
      `*今天（${today}）：${usd(t.usd)}${limitUsd > 0 ? ` / ${usd(limitUsd)}` : ''}*`,
      (Object.keys(LABEL) as UsageKind[]).map((k) => `${LABEL[k]} ${usd(t.byKind[k] ?? 0)}`).join(' · '),
      `输入 ${tokens(t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens)}（缓存读 ${tokens(t.cacheReadTokens)}）· 输出 ${tokens(t.outputTokens)} · ${t.calls} 次调用`,
      ...Object.entries(t.byModel)
        .sort((a, b) => b[1].usd - a[1].usd)
        .map(([m, x]) => `  ↳ ${m} ${usd(x.usd)}（${x.calls} 次）`),
    );
  } else {
    lines.push(`今天（${today}）还没有用量`);
  }
  // 最近 7 个日历日（含今天）
  const weekStart = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  const week = dates.filter((d) => d >= weekStart && d <= today);
  lines.push('', '*最近 7 天*', ...week.map((d) => `${d.slice(5)}  ${usd(days[d]!.usd).padStart(8)}  ${tokens(days[d]!.inputTokens + days[d]!.cacheReadTokens + days[d]!.cacheWriteTokens)} 输入 / ${tokens(days[d]!.outputTokens)} 输出`));
  const month = today.slice(0, 7);
  const monthUsd = dates.filter((d) => d.startsWith(month)).reduce((n, d) => n + days[d]!.usd, 0);
  lines.push('', `*本月（${Number(month.slice(5))} 月）：${usd(monthUsd)}*`, '_按 MODEL_PRICES / 内置单价估算，和账单可能有出入_');
  return lines.join('\n');
}

/** 导出：每天一行 */
export function usageCsv(days: Record<string, UsageDay>): string {
  const head = 'date,usd,analysis_usd,fix_usd,draft_usd,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,calls,light_usd';
  const rows = Object.keys(days)
    .sort()
    .map((d) => {
      const x = days[d]!;
      return [d, x.usd, x.byKind.analysis, x.byKind.fix, x.byKind.draft].map((v, i) => (i === 0 ? v : (v as number).toFixed(4))).concat([x.inputTokens, x.cacheReadTokens, x.cacheWriteTokens, x.outputTokens, x.calls].map(String), [(x.byKind.light ?? 0).toFixed(4)]).join(',');
    });
  return `${[head, ...rows].join('\n')}\n`;
}
