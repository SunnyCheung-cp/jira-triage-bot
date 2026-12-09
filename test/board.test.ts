import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JiraIssue } from '../src/jira/types.js';
import { buildBoard, relativeTime } from '../src/release/board.js';
import type { State } from '../src/store.js';

const ME = { accountId: 'me-1', displayName: 'Sunny' };
const ALICE = { accountId: 'alice-1', displayName: 'Alice' };
const issue = (key: string, status: string, cat: string, assignee = ME): JiraIssue => ({
  id: key,
  key,
  fields: { summary: `${key} 标题`, created: 'x', updated: 'x', status: { name: status, statusCategory: { key: cat } }, assignee },
});
const now = new Date('2026-12-09T03:42:00Z'); // 上海 11:42

function board(children: JiraIssue[], state: Partial<State> = {}) {
  return buildBoard({
    release: { key: 'B2C-4971', title: 'Release - NYS', url: 'https://j/browse/B2C-4971' },
    children,
    state: { issues: {}, myAccountId: 'me-1', ...state },
    now,
    issueUrl: (k) => `https://j/browse/${k}`,
  });
}

describe('relativeTime', () => {
  it('分钟 / 小时 / 天', () => {
    assert.equal(relativeTime('2026-12-09T11:32:00.000+0800', now), '10 分钟前');
    assert.equal(relativeTime('2026-12-09T08:42:00.000+0800', now), '3 小时前');
    assert.equal(relativeTime('2026-12-06T11:42:00.000+0800', now), '3 天前');
    assert.equal(relativeTime('2026-12-09T11:41:50.000+0800', now), '刚刚');
  });
});

describe('buildBoard', () => {
  it('按工作流分组，我的在前，🔔 和最新动态，完成的只计数', () => {
    const text = board(
      [
        issue('B2C-3', 'In STG', 'indeterminate', ALICE),
        issue('B2C-2', 'Backlog', 'new', ALICE),
        issue('B2C-9', 'Backlog', 'new'),
        issue('B2C-4', 'QA PASSED', 'indeterminate'),
        issue('B2C-5', 'Closed', 'done'),
        issue('B2C-6', 'In STG', 'indeterminate'),
      ],
      {
        issues: {
          'B2C-9': { updated: 'x', summary: 's', unread: true, lastActivity: { by: 'Prakhar', action: '评论：stage 2 也缺', at: '2026-12-09T11:32:00.000+0800' } },
          'B2C-6': { updated: 'x', summary: 's', fix: { status: 'pr_opened', repos: ['r'], prUrls: ['https://github.com/o/r/pull/7'], at: 'x' } },
        },
      },
    );
    assert.match(text, /^📋 \*<https:\/\/j\/browse\/B2C-4971\|B2C-4971> Release - NYS\* · 更新于 11:42/);
    assert.match(text, /4 \/ 6 已到 STG 或之后/);
    const order = ['*Backlog（2）*', '*In STG（2）*', '*QA PASSED（1）*', 'Closed：1'].map((h) => text.indexOf(h));
    assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]!)), text);
    assert.ok(text.indexOf('B2C-9') < text.indexOf('B2C-2'), '我的在前');
    assert.match(text, /B2C-9> B2C-9 标题 🔔 — 你 · Prakhar 10 分钟前评论：stage 2 也缺/);
    assert.match(text, /B2C-2> B2C-2 标题 — Alice/);
    assert.match(text, /B2C-6.*<https:\/\/github.com\/o\/r\/pull\/7\|PR>/);
    assert.doesNotMatch(text, /B2C-5/);
  });

  it('未知状态排在 In Progress 后面；单组超出时截断；全文不超过 3800 字', () => {
    const many = Array.from({ length: 60 }, (_, i) => issue(`B2C-${100 + i}`, 'Backlog', 'new'));
    const text = board([...many, issue('B2C-1', 'Blocked', 'indeterminate'), issue('B2C-7', 'In Progress', 'indeterminate')]);
    assert.match(text, /…还有 40 个/);
    assert.ok(text.indexOf('*In Progress（1）*') < text.indexOf('*Blocked（1）*'));
    assert.ok(text.length <= 3800);
  });

  it('没有子任务时的文案', () => {
    assert.match(board([]), /这个 release 下还没有子任务/);
  });
});
