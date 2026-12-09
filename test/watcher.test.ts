import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { JiraClient } from '../src/jira/client.js';
import { effectiveScope } from '../src/jira/scope.js';
import { JiraWatcher, type IssueChangedEvent } from '../src/jira/watcher.js';
import { patchIssue, Store } from '../src/store.js';
import { ALICE, FakeJira, ME } from './fakeJira.js';

describe('JiraWatcher', () => {
  let fake: FakeJira;
  let store: Store;
  let stateFile: string;
  let events: IssueChangedEvent[];
  let notices: string[];
  let failNext: boolean;
  let watcher: JiraWatcher;
  let hook: ((e: IssueChangedEvent) => void) | undefined;
  let release: string | undefined;
  let mentions: IssueChangedEvent[];
  let polled: string[][];

  beforeEach(() => {
    fake = new FakeJira();
    stateFile = join(mkdtempSync(join(tmpdir(), 'triage-')), 'state.json');
    store = new Store(stateFile);
    events = [];
    notices = [];
    failNext = false;
    hook = undefined;
    release = undefined;
    mentions = [];
    polled = [];
    watcher = new JiraWatcher({
      jira: new JiraClient({ baseUrl: 'https://askmo.atlassian.net', email: 'x', apiToken: 'y', fetchImpl: fake.fetch }),
      store,
      scopeJql: () => effectiveScope('assignee = currentUser() AND statusCategory != Done', release),
      ignoreOwn: true,
      now: () => fake.now,
      notify: async (t) => {
        notices.push(t);
      },
      mentionJql: 'project = B2C',
      onPolled: async (keys) => {
        polled.push(keys);
      },
      onMention: async (e) => {
        mentions.push(e);
      },
      onChange: async (e) => {
        if (failNext) {
          failNext = false;
          throw new Error('slack down');
        }
        events.push(e);
        hook?.(e);
      },
    });
    fake.addIssue('B2C-1');
    fake.addIssue('B2C-2');
  });

  it('首次运行只记录基线，不逐个提醒', async () => {
    const r = await watcher.pollOnce();
    assert.equal(r.mode, 'baseline');
    assert.equal(r.scanned, 2);
    assert.equal(events.length, 0);
    assert.match(notices[0]!, /已记录 2 个/);
    assert.equal(store.get().myAccountId, ME.accountId);
    // 状态写到了磁盘
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).issues['B2C-1']);
  });

  it('onChange 里给还没记录的任务存的字段不会被覆盖', async () => {
    await watcher.pollOnce();
    hook = (e) => patchIssue(store, e.issue, { decision: 'defer', slack: { channel: 'D', ts: '9' } });
    assert.equal(store.get().issues['B2C-9'], undefined);
    fake.addIssue('B2C-9');
    assert.ok(watcher.forceIssue('B2C-9'));
    await watcher.idle();
    const rec = store.get().issues['B2C-9'];
    assert.deepEqual(rec?.slack, { channel: 'D', ts: '9' });
    assert.equal(rec?.summary, 'B2C-9 summary');
  });

  it('监控 release：先记下现有子任务，之后别人子任务的新变化会提醒', async () => {
    await watcher.pollOnce();
    fake.addIssue('B2C-50', { assignee: ALICE, parent: 'B2C-4971' });
    fake.addIssue('B2C-51', { assignee: ALICE, parent: 'B2C-9999' });
    release = 'B2C-4971';
    assert.equal(await watcher.baselineRelease('B2C-4971'), 1);
    assert.equal(events.length, 0);
    const rec = store.get().issues['B2C-50'];
    assert.equal(rec?.assigneeId, ALICE.accountId);
    assert.equal(rec?.assigneeName, ALICE.displayName);
    assert.equal(store.get().issues['B2C-51'], undefined);

    fake.advance(5);
    fake.comment('B2C-50', ALICE, '还有问题');
    fake.comment('B2C-51', ALICE, '不在监控范围');
    await watcher.pollOnce();
    assert.deepEqual(events.map((e) => e.issue.key), ['B2C-50']);

    release = undefined;
    fake.advance(5);
    fake.comment('B2C-50', ALICE, '取消监控后');
    await watcher.pollOnce();
    assert.equal(events.length, 1, '取消监控后不再提醒');
  });

  it('范围外的任务里有人 @ 我：提醒一次，不加入监控', async () => {
    await watcher.pollOnce();
    fake.addIssue('B2C-70', { assignee: ALICE });
    fake.advance(5);
    fake.comment('B2C-70', ALICE, ' 帮忙看下', ME);
    fake.comment('B2C-70', ALICE, '没 @ 你');
    fake.comment('B2C-1', ALICE, ' 范围内的走正常提醒', ME);
    await watcher.pollOnce();
    assert.deepEqual(mentions.map((m) => m.issue.key), ['B2C-70']);
    assert.equal(mentions[0]!.changes.length, 1);
    assert.equal(mentions[0]!.changes[0]!.mentionsMe, true);
    assert.equal(store.get().issues['B2C-70'], undefined, '不加入监控');
    assert.ok(events.some((e) => e.issue.key === 'B2C-1'));

    fake.advance(5);
    await watcher.pollOnce();
    assert.equal(mentions.length, 1, '同一条评论不重复提醒');

    fake.advance(5);
    fake.comment('B2C-70', ME, ' 自己 @ 自己', ME);
    await watcher.pollOnce();
    assert.equal(mentions.length, 1, '自己写的不提醒');
  });

  it('每次增量轮询结束都报告扫到的任务（看板用）', async () => {
    await watcher.pollOnce();
    assert.equal(polled.length, 0, '基线不报告');
    fake.advance(5);
    fake.comment('B2C-1', ME, '自己的改动也要让看板刷新');
    await watcher.pollOnce();
    assert.equal(polled.length, 1);
    assert.ok(polled[0]!.includes('B2C-1'), '自己的改动也算');
  });

  it('只有草稿、没跟踪过的记录（updated 为空）当作第一次见到，不回放整段历史', async () => {
    await watcher.pollOnce();
    store.update((s) => {
      s.issues['B2C-1'] = { updated: '', summary: 'B2C-1', replyDraft: { kind: 'custom', text: 'x', channel: 'D', ts: '1' } };
    });
    fake.advance(5);
    fake.comment('B2C-1', ALICE, '新评论');
    await watcher.pollOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.changes[0]!.kind, 'new_to_me');
    assert.ok(store.get().issues['B2C-1']?.replyDraft, '草稿保留');
  });

  it('扫 @ 时某个任务取不到详情，不影响这次轮询', async () => {
    await watcher.pollOnce();
    fake.addIssue('B2C-80', { assignee: ALICE });
    fake.advance(5);
    fake.comment('B2C-80', ALICE, ' hi', ME);
    fake.failIssue = 'B2C-80';
    const r = await watcher.pollOnce();
    assert.equal(r.mode, 'incremental');
    assert.equal(mentions.length, 0);
    const lastPoll = store.get().lastPollAt;
    fake.failIssue = undefined;
    fake.advance(5);
    await watcher.pollOnce();
    assert.notEqual(store.get().lastPollAt, lastPoll);
  });

  it('别人的新评论会提醒；再轮询一次不重复提醒', async () => {
    await watcher.pollOnce();
    fake.advance(5);
    fake.comment('B2C-1', ALICE, '在 iOS Safari 上复现了');
    const r = await watcher.pollOnce();
    assert.equal(r.changed, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.issue.key, 'B2C-1');
    assert.equal(events[0]!.url, 'https://askmo.atlassian.net/browse/B2C-1');
    assert.equal(events[0]!.changes[0]!.kind, 'comment');
    assert.match(events[0]!.changes[0]!.detail, /新评论：在 iOS Safari 上复现了/);

    fake.advance(5);
    await watcher.pollOnce();
    assert.equal(events.length, 1, '没有新变化不应重复提醒');
  });

  it('自己的评论不提醒，但会更新记录', async () => {
    await watcher.pollOnce();
    fake.advance(5);
    fake.comment('B2C-1', ME, '我来看看');
    await watcher.pollOnce();
    assert.equal(events.length, 0);
    assert.equal(store.get().issues['B2C-1']!.updated, fake.issues.get('B2C-1')!.issue.fields.updated);
  });

  it('只改 Sprint 这类小字段不提醒', async () => {
    await watcher.pollOnce();
    fake.advance(5);
    fake.change('B2C-2', ALICE, 'Sprint', 'Sprint 10', 'Sprint 11');
    await watcher.pollOnce();
    assert.equal(events.length, 0);
  });

  it('别人改优先级会提醒，并写清楚前后值', async () => {
    await watcher.pollOnce();
    fake.advance(5);
    fake.change('B2C-2', ALICE, 'priority', 'High', 'Highest');
    await watcher.pollOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.changes[0]!.detail, '优先级：High → Highest');
    assert.equal(events[0]!.changes[0]!.by, 'Alice');
  });

  it('别人新分配给我的任务会提醒', async () => {
    await watcher.pollOnce();
    fake.addIssue('B2C-3', { assignee: ALICE });
    fake.advance(30);
    fake.assignToMe('B2C-3', ALICE);
    await watcher.pollOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.changes[0]!.kind, 'new_to_me');
    assert.equal(events[0]!.changes[0]!.detail, '任务分配给了你');
  });

  it('自己新建并分给自己的任务不提醒', async () => {
    await watcher.pollOnce();
    fake.advance(1);
    fake.addIssue('B2C-4', { creator: ME });
    fake.advance(5);
    await watcher.pollOnce();
    assert.equal(events.length, 0);
  });

  it('发 Slack 失败时不记录，下次轮询会重试', async () => {
    await watcher.pollOnce();
    fake.advance(5);
    fake.comment('B2C-1', ALICE, 'ping');
    failNext = true;
    await assert.rejects(watcher.pollOnce(), /slack down/);
    assert.equal(events.length, 0);

    fake.advance(5);
    await watcher.pollOnce();
    assert.equal(events.length, 1, '重试时应补发');
  });

  it('Mac 关机很久后启动会补抓（回看窗口覆盖离线时间）', async () => {
    await watcher.pollOnce();
    fake.advance(60 * 10); // 离线 10 小时
    fake.comment('B2C-2', ALICE, '还在吗');
    fake.advance(60 * 5);
    await watcher.pollOnce();
    assert.equal(events.length, 1);
  });

  it('triggerIssue（webhook/手动）只处理范围内的任务', async () => {
    await watcher.pollOnce();
    fake.advance(2);
    fake.comment('B2C-1', ALICE, 'webhook 来的');
    fake.addIssue('OTHER-1', { assignee: ALICE });
    watcher.triggerIssue('B2C-1', 'webhook');
    watcher.triggerIssue('OTHER-1', 'webhook');
    await watcher.idle();
    assert.deepEqual(
      events.map((e) => [e.issue.key, e.source]),
      [['B2C-1', 'webhook']],
    );
  });
  it('enqueueJob 和轮询共用串行队列', async () => {
    await watcher.pollOnce();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    hook = () => order.push('poll-change');
    assert.ok(
      watcher.enqueueJob('B2C-1', async () => {
        order.push('job-start');
        await gate;
        order.push('job-end');
      }),
    );
    assert.equal(watcher.enqueueJob('B2C-1', async () => {}), false);
    fake.advance(5);
    fake.comment('B2C-1', ALICE, '又复现了');
    assert.ok(watcher.triggerPoll('manual'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['job-start']);
    release();
    await watcher.idle();
    assert.deepEqual(order, ['job-start', 'job-end', 'poll-change']);
  });
});
