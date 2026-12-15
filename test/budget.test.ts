import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBudget } from '../src/budget/budget.js';
import { costUsd, DEFAULT_PRICES, parseModelPrices, priceFor } from '../src/budget/pricing.js';
import { Store } from '../src/store.js';

const M = 1_000_000;
const tmpStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'budget-')), 'state.json'));
const sh = (iso: string) => new Date(`${iso}+08:00`);
/** 花 $x 的用量（Opus 价：输出 $20 / 百万） */
const spend = (usd: number) => ({ inputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: (usd / 20) * M });

describe('pricing', () => {
  it('按缓存读写分别计价', () => {
    const usd = costUsd(
      { inputTokens: 1 * M, cacheWriteInputTokens: 1 * M, cacheReadInputTokens: 10 * M, outputTokens: 1 * M },
      DEFAULT_PRICES.sonnet,
    );
    assert.equal(usd.toFixed(2), (2 + 2.5 + 2 + 10).toFixed(2));
  });

  it('按模型系列匹配，未知模型按 opus', () => {
    assert.deepEqual(priceFor('global.anthropic.claude-sonnet-5-5'), DEFAULT_PRICES.sonnet);
    assert.deepEqual(priceFor('us.anthropic.claude-opus-5-5'), DEFAULT_PRICES.opus);
    assert.deepEqual(priceFor('qwen-max'), DEFAULT_PRICES.opus);
  });

  it('MODEL_PRICES 覆盖，坏 JSON 报错', () => {
    const o = parseModelPrices('{"sonnet":{"input":3,"cacheWrite":3.75,"cacheRead":0.3,"output":15}}');
    assert.equal(priceFor('claude-sonnet-5-5', o).input, 3);
    assert.throws(() => parseModelPrices('{bad'), /MODEL_PRICES/);
    assert.throws(() => parseModelPrices('{"sonnet":{"input":3}}'), /MODEL_PRICES/);
    assert.deepEqual(parseModelPrices(undefined), {});
    // 键名写错（大小写、带前缀）要报错，不能静默按官方价算
    assert.throws(() => parseModelPrices('{"Sonnet":{"input":3,"cacheWrite":3.75,"cacheRead":0.3,"output":15}}'), /MODEL_PRICES/);
  });
});

describe('createBudget', () => {
  function setup(limitUsd = 100) {
    const store = tmpStore();
    const notes: string[] = [];
    let now = sh('2026-12-09T10:00:00');
    const budget = createBudget({
      store,
      limitUsd,
      models: { analysis: 'claude-opus-5-5', fix: 'claude-opus-5-5', draft: 'claude-opus-5-5', light: 'claude-haiku-4-5' },
      notify: async (t) => void notes.push(t),
      now: () => now,
    });
    return { store, notes, budget, setNow: (d: Date) => (now = d) };
  }

  it('80% 和 100% 各提醒一次，超额后拦截', () => {
    const t = setup();
    t.budget.record('analysis', spend(50));
    assert.equal(t.notes.length, 0);
    t.budget.record('fix', spend(35));
    assert.equal(t.notes.length, 1);
    assert.match(t.notes[0]!, /80%/);
    t.budget.record('fix', spend(1));
    assert.equal(t.notes.length, 1);
    assert.equal(t.budget.blockedReason(), undefined);
    t.budget.record('draft', spend(20));
    assert.equal(t.notes.length, 2);
    assert.match(t.notes[1]!, /用完/);
    assert.match(t.budget.blockedReason() ?? '', /预算/);
    t.budget.record('draft', spend(1));
    assert.equal(t.notes.length, 2);
  });

  it('跨天清零并恢复', () => {
    const t = setup();
    t.budget.record('fix', spend(120));
    assert.ok(t.budget.blockedReason());
    t.setNow(sh('2026-12-10T00:01:00'));
    assert.equal(t.budget.blockedReason(), undefined);
    t.budget.record('analysis', spend(1));
    assert.equal(t.store.get().budget?.date, '2026-12-10');
    assert.equal(Math.round(t.store.get().budget!.usd), 1);
  });

  it('状态文字和汇总行', () => {
    const t = setup();
    t.budget.record('analysis', spend(3));
    t.budget.record('fix', spend(7));
    assert.match(t.budget.statusText(), /\$10\.00 \/ \$100/);
    assert.match(t.budget.statusText(), /分析 \$3\.00/);
    assert.match(t.budget.todayLine(), /\$10\.00 \/ \$100/);
  });

  it('一次记录同时跨过 80% 和 100% 只发用完提醒', () => {
    const t = setup();
    t.budget.record('fix', spend(150));
    assert.equal(t.notes.length, 1);
    assert.match(t.notes[0]!, /用完/);
    t.budget.record('fix', spend(1));
    assert.equal(t.notes.length, 1);
  });

  it('上限为 0 时不拦截', () => {
    const t = setup(0);
    t.budget.record('fix', spend(1000));
    assert.equal(t.budget.blockedReason(), undefined);
    assert.equal(t.notes.length, 0);
  });
});
