import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBudget } from '../src/budget/budget.js';
import { renderUsage, usageCsv } from '../src/budget/usage.js';
import { Store } from '../src/store.js';

const M = 1_000_000;
const tmpStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'usage-')), 'state.json'));
const u = (input: number, output: number, cacheRead = 0) => ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: cacheRead, cacheWriteInputTokens: 0 });

describe('每天的用量记录', () => {
  it('按天记花费、用途、模型、token 和调用次数；跨天不清零以前的', () => {
    const store = tmpStore();
    let now = new Date('2026-12-09T10:00:00+08:00');
    const b = createBudget({ store, limitUsd: 100, models: { analysis: 'global.anthropic.claude-sonnet-5-5', fix: 'us.anthropic.claude-opus-5-5', draft: 'global.anthropic.claude-sonnet-5-5', light: 'global.anthropic.claude-haiku-4-5-20251001-v1:0' }, notify: async () => undefined, now: () => now });
    b.record('analysis', u(1 * M, 0.1 * M, 2 * M));
    b.record('fix', u(0, 1 * M));
    now = new Date('2026-12-10T09:00:00+08:00');
    b.record('draft', u(0.5 * M, 0));
    const days = store.get().usageDaily!;
    assert.deepEqual(Object.keys(days), ['2026-12-09', '2026-12-10']);
    const d9 = days['2026-12-09']!;
    assert.equal(d9.calls, 2);
    assert.equal(d9.inputTokens, 1 * M);
    assert.equal(d9.cacheReadTokens, 2 * M);
    assert.equal(d9.outputTokens, 1.1 * M);
    assert.equal(d9.byKind.analysis.toFixed(2), (2 + 1 + 0.4).toFixed(2), 'Sonnet：输入 $2 + 输出 $10×0.1 + 缓存读 $0.2×2');
    assert.equal(d9.byKind.fix.toFixed(2), '20.00');
    assert.equal(d9.byModel['claude-opus-5-5']!.calls, 1);
    assert.equal(d9.usd.toFixed(2), (d9.byKind.analysis + d9.byKind.fix).toFixed(2));
  });

  it('只留最近 90 天', () => {
    const store = tmpStore();
    let now = new Date('2026-01-01T10:00:00+08:00');
    const b = createBudget({ store, limitUsd: 0, models: { analysis: 'sonnet', fix: 'opus', draft: 'sonnet', light: 'haiku' }, notify: async () => undefined, now: () => now });
    for (let i = 0; i < 95; i++) {
      b.record('analysis', u(1000, 0));
      now = new Date(now.getTime() + 86_400_000);
    }
    const keys = Object.keys(store.get().usageDaily!);
    assert.equal(keys.length, 90);
    assert.equal(keys[0], '2026-01-06');
  });
});

describe('renderUsage', () => {
  const day = (usd: number, extra: Partial<{ calls: number }> = {}) => ({
    usd,
    byKind: { analysis: usd * 0.6, fix: usd * 0.4, draft: 0 },
    byModel: { 'claude-sonnet-5-5': { usd: usd * 0.6, calls: 3, inputTokens: 1000, outputTokens: 100 } },
    calls: extra.calls ?? 3,
    inputTokens: 1_200_000,
    cacheReadTokens: 300_000,
    cacheWriteTokens: 0,
    outputTokens: 45_000,
  });
  it('今天的明细、最近 7 天、本月合计', () => {
    const text = renderUsage({ '2026-11-30': day(50), '2026-12-09': day(10), '2026-12-10': day(12.5) }, '2026-12-10', 100);
    assert.match(text, /今天（2026-12-10）：\$12\.50 \/ \$100\.00/);
    assert.match(text, /分析 \$7\.50 · 修复 \$5\.00 · 草稿 \$0\.00/);
    assert.match(text, /输入 1\.5M（缓存读 300k）· 输出 45k · 3 次调用/, '输入含缓存读写');
    assert.doesNotMatch(text, /11-30 /, '最近 7 天按日历算');
    assert.match(text, /claude-sonnet-5-5 \$7\.50/);
    assert.match(text, /12-09 .*\$10\.00/);
    assert.match(text, /本月（12 月）：\$22\.50/, '11-30 不算本月');
    assert.match(text, /估算/);
  });
  it('还没有记录', () => {
    assert.match(renderUsage({}, '2026-12-10', 100), /还没有用量记录/);
  });
});

describe('usageCsv', () => {
  it('每天一行：日期、总花费、各用途、token、调用次数', () => {
    const csv = usageCsv({ '2026-12-10': { usd: 1.5, byKind: { analysis: 1, fix: 0.5, draft: 0 }, byModel: {}, calls: 2, inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 5 } });
    assert.equal(csv, 'date,usd,analysis_usd,fix_usd,draft_usd,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,calls,light_usd\n2026-12-10,1.5000,1.0000,0.5000,0.0000,10,2,1,5,2,0.0000\n');
  });
  it('light_usd 加在最后一列，原有列的位置不变', () => {
    const csv = usageCsv({ '2026-12-11': { usd: 0.3, byKind: { analysis: 0, fix: 0, draft: 0, light: 0.3 }, byModel: {}, calls: 1, inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } });
    assert.equal(csv.split('\n')[1], '2026-12-11,0.3000,0.0000,0.0000,0.0000,1,0,0,1,1,0.3000');
  });
});

describe('轻量用途（light）', () => {
  it('按轻量模型计价；加 light 之前存下的当天记录也能继续累加', () => {
    const store = tmpStore();
    const now = new Date('2026-12-15T10:00:00+08:00');
    store.update((s) => {
      s.budget = { date: '2026-12-15', usd: 1, byKind: { analysis: 1, fix: 0, draft: 0 } };
      s.usageDaily = { '2026-12-15': { usd: 1, byKind: { analysis: 1, fix: 0, draft: 0 }, byModel: {}, calls: 1, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } };
    });
    const b = createBudget({ store, limitUsd: 100, models: { analysis: 'global.anthropic.claude-sonnet-5-5', fix: 'global.anthropic.claude-opus-5-5', draft: 'global.anthropic.claude-sonnet-5-5', light: 'global.anthropic.claude-haiku-4-5-20251001-v1:0' }, notify: async () => undefined, now: () => now });
    b.record('light', u(1 * M, 0));
    const st = store.get();
    assert.equal(st.budget!.byKind.light!.toFixed(2), '1.00', 'Haiku 输入 $1 / 百万');
    assert.equal(st.budget!.usd.toFixed(2), '2.00');
    assert.equal(st.usageDaily!['2026-12-15']!.byKind.light!.toFixed(2), '1.00');
    assert.match(b.statusText(), /轻量 \$1\.00/);
    assert.match(renderUsage(st.usageDaily!, '2026-12-15', 100), /轻量 \$1\.00/);
  });
  it('旧记录没有 light 时显示 $0.00，不报错', () => {
    const days = { '2026-12-15': { usd: 1, byKind: { analysis: 1, fix: 0, draft: 0 }, byModel: {}, calls: 1, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } };
    assert.match(renderUsage(days, '2026-12-15', 100), /轻量 \$0\.00/);
    assert.match(usageCsv(days), /,0\.0000\n$/);
  });
});
