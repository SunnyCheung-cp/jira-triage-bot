import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isWeeklyDue, renderWeekly, weeklySlot } from '../src/autopilot/weekly.js';
import type { AutopilotLogEntry, State } from '../src/store.js';

const NOW = new Date('2026-12-11T10:30:00Z'); // 周五 18:30 上海
const at = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString();
const e = (daysAgo: number, kind: AutopilotLogEntry['kind'], text: string, key = 'B2C-1'): AutopilotLogEntry => ({ at: at(daysAgo), key, title: 't', kind, text });

describe('weeklySlot / isWeeklyDue', () => {
  it('最近一个周五 18:00（上海）', () => {
    assert.equal(weeklySlot(NOW).toISOString(), '2026-12-11T10:00:00.000Z');
    assert.equal(weeklySlot(new Date('2026-12-11T09:59:00Z')).toISOString(), '2026-12-04T10:00:00.000Z', '周五 17:59 还算上周');
    assert.equal(weeklySlot(new Date('2026-12-13T02:00:00Z')).toISOString(), '2026-12-11T10:00:00.000Z', '周日');
  });

  it('过了这周的时间点、这周还没发过才发；周末醒来补发', () => {
    assert.equal(isWeeklyDue(NOW, undefined), true);
    assert.equal(isWeeklyDue(NOW, '2026-12-11T10:05:00Z'), false);
    assert.equal(isWeeklyDue(NOW, '2026-12-04T10:05:00Z'), true);
    assert.equal(isWeeklyDue(new Date('2026-12-12T03:00:00Z'), '2026-12-04T10:05:00Z'), true, '周六补发');
    assert.equal(isWeeklyDue(new Date('2026-12-10T10:00:00Z'), '2026-12-04T10:05:00Z'), false, '周四不发');
  });
});

describe('renderWeekly', () => {
  const state = (log: AutopilotLogEntry[], extra: Partial<State> = {}): State => ({ issues: {}, autopilotLog: log, ...extra }) as State;

  it('统计这一周做了什么，你在决策卡上怎么选的', () => {
    const text = renderWeekly(
      state(
        [
          e(1, 'reply', '回答了 QA'),
          e(2, 'reply', '按你的选择回复：发这条'),
          e(2, 'fix', '修好了', 'B2C-2'),
          e(3, 'ask', '要不要修？'),
          e(3, 'ask', '要不要回？'),
          e(3, 'ask', '要不要关？'),
          e(3, 'fyi', '你选择暂缓'),
          e(4, 'fyi', '你选择自己处理'),
          e(4, 'failed', '修复没完成：检查没过', 'B2C-3'),
          e(5, 'fyi', '🔁 QA 打回：状态：In STG → In Progress', 'B2C-2'),
          e(9, 'reply', '上上周的，不算'),
        ],
        {
          editLog: [
            { at: at(1), kind: 'jira', ai: 'a', final: 'b', edited: true },
            { at: at(1), kind: 'slack', ai: 'a', final: 'a', edited: false },
            { at: at(8), kind: 'jira', ai: 'a', final: 'b', edited: true },
          ],
        },
      ),
      NOW,
      { issueUrl: (k) => `https://j/browse/${k}` },
    );
    assert.match(text, /自动回复 1 次/);
    assert.match(text, /修复开 PR 1 个/);
    assert.match(text, /问你 3 次/);
    assert.match(text, /按建议做 1 · 暂缓 1 · 自己处理 1/);
    assert.match(text, /没做成 1 次/);
    assert.match(text, /QA 打回 1 个.*B2C-2/);
    assert.match(text, /草稿发了 2 条，你改过 1 条/);
    assert.doesNotMatch(text, /上上周/);
  });

  it('放权建议按规则给出', () => {
    const accepted = renderWeekly(state([e(1, 'ask', 'q'), e(1, 'ask', 'q'), e(1, 'ask', 'q'), e(1, 'reply', '按你的选择回复：x'), e(1, 'reply', '按你的选择回复：x'), e(1, 'fix', '按你的选择修复：x')]), NOW, { issueUrl: (k) => k });
    assert.match(accepted, /都按建议做了/);
    const self = renderWeekly(state([e(1, 'ask', 'q'), e(1, 'ask', 'q'), e(1, 'ask', 'q'), e(1, 'fyi', '你选择自己处理'), e(1, 'fyi', '你选择自己处理')]), NOW, { issueUrl: (k) => k });
    assert.match(self, /自己处理/);
    assert.match(self, /问得太多/);
    const edits = Array.from({ length: 4 }, () => ({ at: at(1), kind: 'jira' as const, ai: 'a', final: 'b', edited: true }));
    assert.match(renderWeekly(state([], { editLog: edits }), NOW, { issueUrl: (k) => k }), /发 `学习`/);
  });

  it('这周什么都没做时也说清楚', () => {
    assert.match(renderWeekly(state([]), NOW, { issueUrl: (k) => k }), /这周没有自动处理任何事/);
  });
});
