import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IssueChange } from '../src/jira/changes.js';
import type { IssueChangedEvent } from '../src/jira/watcher.js';
import { noticeLines, routeChange } from '../src/notify/notice.js';
import { NOTICE_ANALYZE_ACTION, noticeBlocks } from '../src/slack/blocks.js';

const ME = { accountId: 'me-1', displayName: 'Sunny' };
const ALICE = { accountId: 'alice-1', displayName: 'Alice' };
const ev = (changes: IssueChange[], assignee = ME, source: IssueChangedEvent['source'] = 'poll'): IssueChangedEvent => ({
  issue: { id: '1', key: 'B2C-1', fields: { summary: 's', created: 'x', updated: 'x', assignee } },
  url: 'https://j/browse/B2C-1',
  changes,
  source,
});
const c = (x: Partial<IssueChange>): IssueChange => ({ kind: 'comment', at: '2026-12-09T10:00:00.000+0800', detail: 'd', ...x });

describe('routeChange', () => {
  it('手动、或新分配给我的才自动分析，其余发提醒', () => {
    assert.equal(routeChange(ev([c({ kind: 'manual' })], ALICE, 'manual'), 'me-1'), 'analyze');
    assert.equal(routeChange(ev([c({ kind: 'new_to_me' })], ME), 'me-1'), 'analyze');
    assert.equal(routeChange(ev([c({ kind: 'new_to_me' })], ALICE), 'me-1'), 'notice');
    assert.equal(routeChange(ev([c({}), c({ kind: 'field', field: 'status' })], ME), 'me-1'), 'notice');
  });
});

describe('noticeLines', () => {
  it('评论显示谁说了什么，@ 我的标出来，字段变化和新任务各一行', () => {
    const long = '很长'.repeat(200);
    const lines = noticeLines(
      [
        c({ by: 'Prakhar', text: 'stage 2 也缺', commentId: '9', mentionsMe: true }),
        c({ by: 'Dora', text: long, commentId: '10' }),
        c({ kind: 'field', field: 'status', by: 'Dora', detail: '状态：In STG → QA PASSED' }),
        c({ kind: 'new_to_me', by: 'Alice', detail: '新建任务并分配给你' }),
      ],
      { issueUrl: 'https://j/browse/B2C-1', assigneeName: 'Alice', mine: false },
    );
    assert.match(lines[0]!, /^📣 @你 💬 Prakhar：stage 2 也缺 <https:\/\/j\/browse\/B2C-1\?focusedCommentId=9\|查看评论>$/);
    assert.ok(lines[1]!.length < 360);
    assert.match(lines[1]!, /…/);
    assert.equal(lines[2], '🔄 Dora：状态：In STG → QA PASSED');
    assert.equal(lines[3], '🆕 新子任务（Alice）');
  });
});

describe('noticeBlocks', () => {
  it('带分析 / 回复 / 暂缓按钮，正文截断', () => {
    const blocks = noticeBlocks(
      { issueKey: 'B2C-1', title: 't', url: 'https://j/browse/B2C-1', meta: 'Bug · P1', lines: ['x'.repeat(5000)] },
      { buttons: true },
    );
    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    assert.equal(actions.block_id, 'triage_decision');
    assert.deepEqual(
      actions.elements.map((e) => ('action_id' in e ? e.action_id : '')),
      [NOTICE_ANALYZE_ACTION, 'triage_reply', 'triage_defer'],
    );
    for (const b of blocks) if (b.type === 'section' && b.text) assert.ok(b.text.text.length <= 3000);
    assert.ok(!noticeBlocks({ issueKey: 'B2C-1', title: 't', url: 'u', meta: '', lines: [] }, { buttons: false }).some((b) => b.type === 'actions'));
  });
});
