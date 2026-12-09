import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { textToAdf } from '../src/jira/adf.js';
import { JiraClient, JiraError } from '../src/jira/client.js';
import { FakeJira } from './fakeJira.js';

function setup() {
  const fake = new FakeJira();
  const jira = new JiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', fetchImpl: fake.fetch });
  return { fake, jira };
}

describe('Jira 写操作', () => {
  it('addComment 发 ADF 并返回 id', async () => {
    const { fake, jira } = setup();
    fake.addIssue('B2C-1');
    const { id } = await jira.addComment('B2C-1', textToAdf('hi'));
    assert.ok(id);
    assert.equal(fake.issues.get('B2C-1')!.issue.fields.comment!.total, 1);
    assert.ok(fake.requests.includes('POST /rest/api/3/issue/B2C-1/comment'));
    assert.equal(jira.commentUrl('B2C-1', id), `https://x.atlassian.net/browse/B2C-1?focusedCommentId=${id}`);
  });

  it('transitionTo 三种结果', async () => {
    const { fake, jira } = setup();
    fake.addIssue('B2C-1');
    assert.equal(await jira.transitionTo('B2C-1', 'in progress'), 'moved');
    assert.equal(fake.issues.get('B2C-1')!.issue.fields.status?.name, 'In Progress');
    assert.equal(await jira.transitionTo('B2C-1', 'In Progress'), 'already');
    fake.addIssue('B2C-2');
    fake.transitions = [];
    assert.equal(await jira.transitionTo('B2C-2', 'In Progress'), 'unavailable');
  });

  it('写操作 403 提示没有写权限', async () => {
    const { fake, jira } = setup();
    fake.addIssue('B2C-1');
    fake.failWrites = 403;
    await assert.rejects(jira.addComment('B2C-1', textToAdf('hi')), (err: unknown) => {
      assert.ok(err instanceof JiraError);
      assert.equal(err.status, 403);
      assert.match(err.message, /没有写权限/);
      return true;
    });
  });

  it('只从 new 改状态', async () => {
    const { fake, jira } = setup();
    fake.addIssue('B2C-1');
    // To Do (category new) → moved
    assert.equal(await jira.transitionTo('B2C-1', 'In Progress', { onlyFromCategory: 'new' }), 'moved');
    assert.equal(fake.issues.get('B2C-1')!.issue.fields.status?.name, 'In Progress');

    // 手动设成 indeterminate → skipped, 不调转换
    fake.issues.get('B2C-1')!.issue.fields.status = { name: 'In STG', statusCategory: { key: 'indeterminate' } };
    const before = fake.requests.filter((r) => r.includes('POST') && r.includes('transitions')).length;
    assert.equal(await jira.transitionTo('B2C-1', 'In Progress', { onlyFromCategory: 'new' }), 'skipped');
    const after = fake.requests.filter((r) => r.includes('POST') && r.includes('transitions')).length;
    assert.equal(before, after, 'should not POST transitions when skipped');
  });
});
