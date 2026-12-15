import type { Usage } from '../llm/types.js';
import { logger } from '../logger.js';
import { shanghaiDate } from '../digest/schedule.js';
import type { BudgetState, Store, UsageKind } from '../store.js';
import { costUsd, priceFor, type Prices } from './pricing.js';
import { addUsage } from './usage.js';

export interface BudgetOptions {
  store: Store;
  /** 每日上限（美元），0 = 不限 */
  limitUsd: number;
  /** 每种用途用的模型，决定单价 */
  /** 传函数时每次记账都取当前模型（模型可以运行中切换） */
  models: Record<UsageKind, string | (() => string)>;
  overrides?: Record<string, Prices>;
  notify: (text: string) => Promise<void>;
  now?: () => Date;
}

export interface Budget {
  record(kind: UsageKind, usage: Usage): void;
  /** 超出今日预算时返回原因，否则 undefined */
  blockedReason(): string | undefined;
  statusText(): string;
  /** 每日汇总里的一行 */
  todayLine(): string;
}

const LABEL: Record<UsageKind, string> = { analysis: '分析', fix: '修复', draft: '草稿', light: '轻量' };
const usd = (n: number) => `$${n.toFixed(2)}`;

export function createBudget(o: BudgetOptions): Budget {
  const now = o.now ?? (() => new Date());
  const fresh = (date: string): BudgetState => ({ date, usd: 0, byKind: { analysis: 0, fix: 0, draft: 0, light: 0 } });
  /** 今天的记录；跨天的旧记录视为清零 */
  const today = (): BudgetState => {
    const date = shanghaiDate(now());
    const b = o.store.get().budget;
    return b?.date === date ? b : fresh(date);
  };
  const say = (text: string) => void o.notify(text).catch((err: unknown) => logger.warn({ err }, '预算提醒发送失败'));

  return {
    record(kind, usage) {
      const m = o.models[kind];
      const model = typeof m === 'function' ? m() : m;
      const cost = costUsd(usage, priceFor(model, o.overrides));
      let crossed80 = false;
      let crossed100 = false;
      o.store.update((s) => {
        const b = today();
        b.usd += cost;
        // 加 light 之前存下的当天记录没有这一项
        b.byKind[kind] = (b.byKind[kind] ?? 0) + cost;
        if (o.limitUsd > 0) {
          if (!b.warned80 && b.usd >= o.limitUsd * 0.8) crossed80 = b.warned80 = true;
          if (!b.warned100 && b.usd >= o.limitUsd) crossed100 = b.warned100 = b.warned80 = true;
        }
        s.budget = b;
        // 按天留一份（预算每天清零，这份不清）
        addUsage((s.usageDaily ??= {}), b.date, kind, model, usage, cost);
      });
      const spent = today().usd;
      if (crossed100) {
        say(`🛑 今日 AI 预算已用完：${usd(spent)} / ${usd(o.limitUsd)}。新的分析和修复暂停到明天（上海时间 0 点），回复草稿照常。`);
      } else if (crossed80) {
        say(`⚠️ 今日 AI 预算已用 80%：${usd(spent)} / ${usd(o.limitUsd)}`);
      }
    },

    blockedReason() {
      if (o.limitUsd <= 0) return undefined;
      const b = today();
      return b.usd >= o.limitUsd ? `今日预算已用完（${usd(b.usd)} / ${usd(o.limitUsd)}），明天自动恢复` : undefined;
    },

    statusText() {
      const b = today();
      const limit = o.limitUsd > 0 ? usd(o.limitUsd) : '不限';
      const parts = (Object.keys(LABEL) as UsageKind[]).map((k) => `${LABEL[k]} ${usd(b.byKind[k] ?? 0)}`).join(' · ');
      return `💰 ${b.date} 已花 ${usd(b.usd)} / ${limit}\n${parts}`;
    },

    todayLine() {
      const b = today();
      return `_今日花费 ${usd(b.usd)} / ${o.limitUsd > 0 ? usd(o.limitUsd) : '不限'}_`;
    },
  };
}
