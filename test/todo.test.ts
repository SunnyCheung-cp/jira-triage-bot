import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JiraComment, JiraIssue } from '../src/jira/types.js';
import { buildTodo, nudgeText, STALE_DAYS } from '../src/release/todo.js';
import { NUDGE_ACTION, todoNudgeBlocks } from '../src/slack/blocks.js';
import type { State } from '../src/store.js';

const ME = { accountId: 'me', displayName: 'Sunny Zhang' };
const DORA = { accountId: 'dora', displayName: 'Dora Lo' };
const NOW = new Date('2026-12-10T02:00:00Z'); // 上海 10:00
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString().replace('Z', '+0000');

const comment = (author: typeof ME, created: string, mention?: typeof ME): JiraComment => ({
  id: Math.random().toString(),
  author,
  created,
  updated: created,
  body: { type: 'doc', content: [{ type: 'paragraph', content: [...(mention ? [{ type: 'mention', attrs: { id: mention.accountId, text: `@${mention.displayName}` } }] : []), { type: 'text', text: ' x' }] }] },
});

const issue = (key: string, o: { status?: string; comments?: JiraComment[]; assignee?: typeof ME } = {}): JiraIssue => ({
  id: key,
  key,
  fields: {
    summary: `${key} title`,
    created: daysAgo(10),
    updated: daysAgo(1),
    status: { name: o.status ?? 'Backlog', statusCategory: { key: 'new' } },
    assignee: o.assignee ?? ME,
    comment: { comments: o.comments ?? [], total: o.comments?.length ?? 0 },
  },
});

const input = (issues: JiraIssue[], state: Partial<State> = {}) => ({
  release: { key: 'B2C-4971' },
  issues,
  state: { issues: {}, ...state } as State,
  myAccountId: 'me',
  now: NOW,
  issueUrl: (k: string) => `https://j/browse/${k}`,
});

describe('buildTodo', () => {
  it('按等你决定 / 等别人回复 / 修复中 / 暂缓 / 等你处理分组；只算我的、没到 STG 的', () => {
    const r = buildTodo(
      input(
        [
          issue('B2C-1'),
          issue('B2C-2', { comments: [comment(DORA, daysAgo(4)), comment(ME, daysAgo(3), DORA)] }),
          issue('B2C-3'),
          issue('B2C-4'),
          issue('B2C-5', { comments: [comment(ME, daysAgo(3)), comment(DORA, daysAgo(1))] }),
          issue('B2C-6', { status: 'In STG' }),
          issue('B2C-7', { assignee: DORA }),
        ],
        {
          issues: {
            'B2C-1': { updated: 'u', summary: 's', pendingDecision: { plan: { kind: 'ask', confidence: '中', commitment: false, summary: 's' }, channel: 'D', ts: '1' } },
            'B2C-3': { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['pathfinder-web'], prUrls: ['https://github.com/o/r/pull/63'], at: 'a', followup: { seen: [], checks: [], merged: { 'https://github.com/o/r/pull/63': 'abc1234' }, closed: [] } } },
            'B2C-4': { updated: 'u', summary: 's', decision: 'defer' },
          },
        },
      ),
    );
    const t = r.text;
    assert.match(t, /📌 \*B2C-4971 我的待跟进（5）\*/);
    assert.match(t, /🙋 等你决定（1）[\s\S]*B2C-1/);
    assert.match(t, /💬 等别人回复（1）[\s\S]*B2C-2 .*问了 Dora Lo · 已等 3 天/);
    assert.match(t, /🛠 修复中 \/ PR（1）[\s\S]*B2C-3 .*已合并，等上 STG/);
    assert.match(t, /⏸ 暂缓（1）[\s\S]*B2C-4/);
    assert.match(t, /📭 等你处理（1）[\s\S]*B2C-5 .*Dora Lo 1 天前说话/);
    assert.doesNotMatch(t, /B2C-6|B2C-7/);
  });

  it(`等别人回复超过 ${STALE_DAYS} 天的列出来，可以追问`, () => {
    const r = buildTodo(input([
      issue('B2C-2', { comments: [comment(ME, daysAgo(3), DORA)] }),
      issue('B2C-8', { comments: [comment(ME, daysAgo(1), DORA)] }),
      issue('B2C-9', { comments: [comment(ME, daysAgo(5))] }),
    ]));
    assert.deepEqual(r.stale.map((s) => [s.key, s.waitingOn, s.days]), [['B2C-9', [], 5], ['B2C-2', ['Dora Lo'], 3]]);
  });

  it('没有待跟进的', () => {
    assert.match(buildTodo(input([])).text, /没有待跟进的/);
  });
});

describe('nudgeText', () => {
  it('@ 等的人，英文，一句话', () => {
    assert.equal(nudgeText(['Dora Lo']), '@Dora Lo following up on my last comment — could you take a look when you get a chance?');
    assert.equal(nudgeText([]), 'Following up on my last comment — could anyone take a look when you get a chance?');
  });
});

describe('todoNudgeBlocks', () => {
  it('每个久等的任务一个「📤 追问」按钮', () => {
    const blocks = todoNudgeBlocks([{ key: 'B2C-2', title: 'T <x>', url: 'https://j/browse/B2C-2', waitingOn: ['Dora Lo'], days: 3 }]);
    const text = JSON.stringify(blocks);
    assert.match(text, /T &lt;x&gt;/);
    const actions = blocks.filter((b) => b.type === 'actions') as { elements: { action_id: string; value: string }[] }[];
    assert.equal(actions[0]!.elements[0]!.action_id, `${NUDGE_ACTION}_0`);
    assert.deepEqual(JSON.parse(actions[0]!.elements[0]!.value), { issueKey: 'B2C-2' });
  });
});

describe('waitingOn', () => {
  it('最后一条评论是我的：返回我 @ 的人；否则 undefined', async () => {
    const { waitingOn } = await import('../src/release/todo.js');
    assert.deepEqual(waitingOn(issue('B2C-1', { comments: [comment(ME, daysAgo(1), DORA)] }), 'me'), ['Dora Lo']);
    assert.deepEqual(waitingOn(issue('B2C-1', { comments: [comment(ME, daysAgo(1))] }), 'me'), []);
    assert.equal(waitingOn(issue('B2C-1', { comments: [comment(ME, daysAgo(2)), comment(DORA, daysAgo(1))] }), 'me'), undefined);
    assert.equal(waitingOn(issue('B2C-1'), 'me'), undefined);
  });
});

describe('方案卡算「等你决定」', () => {
  it('有没选的方案卡就在等你决定里', () => {
    const r = buildTodo(input([issue('B2C-1')], { issues: { 'B2C-1': { updated: 'u', summary: 's', plan: { options: [], channel: 'D', ts: '1' } } } }));
    assert.match(r.text, /🙋 等你决定（1）[\s\S]*B2C-1 .*选方案/);
    const done = buildTodo(input([issue('B2C-1')], { issues: { 'B2C-1': { updated: 'u', summary: 's', plan: { options: [], channel: 'D', ts: '1', doneAt: 'x' } } } }));
    assert.doesNotMatch(done.text, /等你决定/);
  });
});
