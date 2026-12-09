import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createDigest } from '../src/digest/digest.js';
import { isDigestDue, shanghaiDate } from '../src/digest/schedule.js';
import { JiraClient } from '../src/jira/client.js';
import { recordUsage, resetUsage, Store, type IssueRecord } from '../src/store.js';
import { FakeJira } from './fakeJira.js';

const tmpStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'digest-')), 'state.json'));
/** 上海时间 → Date（上海 = UTC+8） */
const sh = (iso: string) => new Date(`${iso}+08:00`);

describe('digest schedule', () => {
  it('shanghaiDate 按上海时区', () => {
    assert.equal(shanghaiDate(new Date('2026-12-08T17:30:00Z')), '2026-12-09');
  });

  it('工作日 10:00 后才发', () => {
    // 2026-12-09 是周三，2026-12-12 是周六
    assert.equal(isDigestDue(sh('2026-12-09T09:59:00'), undefined), false);
    assert.equal(isDigestDue(sh('2026-12-09T10:00:00'), undefined), true);
    assert.equal(isDigestDue(sh('2026-12-12T11:00:00'), undefined), false);
  });

  it('当天发过不再发，睡眠后补发', () => {
    assert.equal(isDigestDue(sh('2026-12-09T11:30:00'), '2026-12-08'), true);
    assert.equal(isDigestDue(sh('2026-12-09T11:30:00'), '2026-12-09'), false);
  });
});

describe('usage counters', () => {
  it('recordUsage 累加并兼容旧状态', () => {
    const store = tmpStore();
    assert.equal(store.get().digest, undefined);
    const now = new Date('2026-12-09T02:00:00Z');
    recordUsage(store, 'analysis', { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 50, cacheWriteInputTokens: 5 }, now);
    recordUsage(store, 'fix', { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 }, now);
    const d = store.get().digest!;
    assert.equal(d.analyses, 1);
    assert.equal(d.fixes, 1);
    assert.equal(d.drafts, 0);
    assert.equal(d.inputTokens, 1155);
    assert.equal(d.outputTokens, 110);
    assert.equal(d.since, now.toISOString());

    const later = new Date('2026-12-09T03:00:00Z');
    resetUsage(store, later);
    const r = store.get().digest!;
    assert.deepEqual([r.analyses, r.fixes, r.drafts, r.inputTokens, r.outputTokens], [0, 0, 0, 0, 0]);
    assert.equal(r.since, later.toISOString());
  });
});

describe('createDigest', () => {
  const TRIAGE = {
    issueKey: 'X',
    title: 't',
    issueType: 'Bug',
    priority: 'High',
    status: 'To Do',
    trigger: '新评论',
    symptom: 's',
    rootCause: 'r',
    fixPlan: 'f',
    impact: 'i',
    recommendation: 'fix' as const,
    recommendationReason: '影响转化',
    effort: 'S' as const,
    risk: '低' as const,
    confidence: '高' as const,
    affectedRepos: ['career-takes-web'],
    openQuestions: [],
  };

  function setup() {
    const store = tmpStore();
    const fake = new FakeJira();
    const jira = new JiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a', apiToken: 't', fetchImpl: fake.fetch });
    const sent: string[] = [];
    let failSend = false;
    let now = sh('2026-12-09T10:01:00');
    const digest = createDigest({
      store,
      jira,
      scopeJql: 'assignee = currentUser()',
      send: async (t) => {
        if (failSend) throw new Error('slack down');
        sent.push(t);
      },
      now: () => now,
    });
    const add = (key: string, rec: Partial<IssueRecord>) => {
      fake.addIssue(key, { summary: `${key} 标题` });
      store.update((s) => {
        s.issues[key] = { updated: 'x', summary: `${key} 标题`, triage: { ...TRIAGE, issueKey: key, title: `${key} 标题` }, ...rec };
      });
    };
    return {
      store,
      fake,
      digest,
      sent,
      add,
      failSendNext: () => (failSend = true),
      setNow: (d: Date) => (now = d),
    };
  }

  function addFive(t: ReturnType<typeof setup>) {
    t.add('B2C-1', { decision: 'pending' });
    t.add('B2C-2', { fix: { status: 'pr_opened', repos: ['career-takes-web'], prUrls: ['https://github.com/o/r/pull/7'], at: 'x' } });
    t.add('B2C-3', { fix: { status: 'failed', repos: ['career-takes-web'], error: 'typecheck 新增错误', at: 'x' } });
    t.add('B2C-4', { decision: 'defer' });
    t.add('B2C-5', { fix: { status: 'running', repos: ['career-takes-web'], at: 'x' } });
  }

  it('四组分类', async () => {
    const t = setup();
    addFive(t);
    await t.digest.sendNow();
    const text = t.sent[0]!;
    assert.match(text, /等你决定（1）[\s\S]*B2C-1/);
    assert.match(text, /PR 等你合并（1）[\s\S]*B2C-2[\s\S]*pull\/7/);
    assert.match(text, /修复失败（1）[\s\S]*B2C-3[\s\S]*typecheck 新增错误/);
    assert.match(text, /暂缓中（1）[\s\S]*B2C-4/);
    assert.doesNotMatch(text, /B2C-5/);
  });

  it('Jira 已关闭的任务被去掉', async () => {
    const t = setup();
    addFive(t);
    t.fake.issues.get('B2C-1')!.issue.fields.status = { name: 'Closed', statusCategory: { key: 'done' } };
    await t.digest.sendNow();
    assert.doesNotMatch(t.sent[0]!, /B2C-1/);
    assert.match(t.sent[0]!, /B2C-2/);
  });

  it('Jira 查询失败照发并标注', async () => {
    const t = setup();
    addFive(t);
    t.fake.failSearch = 500;
    await t.digest.sendNow();
    assert.match(t.sent[0]!, /Jira 查询失败/);
    assert.match(t.sent[0]!, /B2C-1/);
    assert.equal(t.store.get().digest?.lastSentDate, '2026-12-09');
  });

  it('别人的任务标出经办人', async () => {
    const t = setup();
    t.store.update((s) => {
      s.myAccountId = 'me-1';
    });
    t.add('B2C-60', { decision: 'pending', assigneeId: 'alice-1', assigneeName: 'Alice' });
    t.add('B2C-61', { decision: 'pending', assigneeId: 'me-1', assigneeName: 'Sunny' });
    await t.digest.sendNow();
    assert.match(t.sent[0]!, /B2C-60\S* B2C-60 标题（Alice）/);
    assert.doesNotMatch(t.sent[0]!, /（Sunny）/);
  });

  it('全空时的文案', async () => {
    const t = setup();
    await t.digest.sendNow();
    assert.match(t.sent[0]!, /今天没有待处理的任务 ✅/);
  });

  it('用量行和发送后清零', async () => {
    const t = setup();
    const u = { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 500, cacheWriteInputTokens: 0 };
    recordUsage(t.store, 'analysis', u);
    recordUsage(t.store, 'fix', u);
    await t.digest.sendNow();
    assert.match(t.sent[0]!, /分析 1 次 · 修复 1 次 · 草稿 0 次/);
    assert.equal(t.store.get().digest?.analyses, 0);
    assert.equal(t.store.get().digest?.inputTokens, 0);
  });

  it('Slack 发送失败不标记已发', async () => {
    const t = setup();
    recordUsage(t.store, 'draft', { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });
    t.failSendNext();
    await assert.rejects(t.digest.sendNow(), /slack down/);
    assert.equal(t.store.get().digest?.lastSentDate, undefined);
    assert.equal(t.store.get().digest?.drafts, 1);
  });

  it('手动汇总不影响当天的自动汇总，也不清零用量', async () => {
    const t = setup();
    t.setNow(sh('2026-12-09T09:30:00'));
    recordUsage(t.store, 'analysis', { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });
    await t.digest.sendNow({ markSent: false });
    assert.equal(t.sent.length, 1);
    assert.equal(t.store.get().digest?.lastSentDate, undefined);
    assert.equal(t.store.get().digest?.analyses, 1);
    t.setNow(sh('2026-12-09T10:01:00'));
    assert.equal(await t.digest.maybeSend(), true);
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1]!, /分析 1 次/);
  });

  it('有已删除的任务时 Jira 查询仍能过滤', async () => {
    const t = setup();
    addFive(t);
    t.add('B2C-9', { decision: 'defer' });
    t.fake.issues.delete('B2C-9');
    t.fake.strictKeys = true;
    t.fake.issues.get('B2C-1')!.issue.fields.status = { name: 'Closed', statusCategory: { key: 'done' } };
    await t.digest.sendNow();
    const text = t.sent[0]!;
    assert.doesNotMatch(text, /Jira 查询失败/);
    assert.doesNotMatch(text, /B2C-9/);
    assert.doesNotMatch(text, /B2C-1 /);
    assert.match(text, /B2C-4/);
  });

  it('候选任务很多时分批查询', async () => {
    const t = setup();
    for (let i = 100; i < 330; i++) t.add(`B2C-${i}`, { decision: 'defer' });
    await t.digest.sendNow();
    assert.match(t.sent[0]!, /暂缓中（230）/);
    assert.ok(t.fake.requests.filter((r) => r.endsWith('/search/jql')).length >= 3);
  });

  it('maybeSend 一天只发一次', async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.digest.maybeSend(), t.digest.maybeSend()]);
    assert.equal(t.sent.length, 1);
    assert.deepEqual([a, b].sort(), [false, true]);
    assert.equal(await t.digest.maybeSend(), false);
    t.setNow(sh('2026-12-10T10:00:00'));
    assert.equal(await t.digest.maybeSend(), true);
    assert.equal(t.sent.length, 2);
  });
});
