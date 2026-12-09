import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JiraClient } from '../src/jira/client.js';
import { createReplyDrafter, defaultReplyKind, type DraftInput, type ReplyDrafter } from '../src/reply/draft.js';
import { createReplyFlow, type ReplyUi } from '../src/reply/flow.js';
import { Store } from '../src/store.js';
import type { TriageSummary } from '../src/types.js';
import { FakeJira } from './fakeJira.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

const SUMMARY: TriageSummary = {
  issueKey: 'B2C-1',
  title: '倒计时显示 NaN',
  issueType: 'Bug',
  priority: 'High',
  status: 'To Do',
  trigger: '新评论',
  symptom: 'iOS Safari 上倒计时显示 NaN',
  rootCause: '日期字符串带空格',
  fixPlan: '改成 ISO 格式',
  impact: '付费墙',
  recommendation: 'fix',
  recommendationReason: '影响转化',
  effort: 'S',
  risk: '低',
  confidence: '中',
  affectedRepos: ['pathfinder-web', 'career-takes-web'],
  openQuestions: [],
};

describe('defaultReplyKind', () => {
  it('建议映射到模版', () => {
    assert.equal(defaultReplyKind('fix'), 'fix');
    assert.equal(defaultReplyKind('close'), 'no_fix');
    assert.equal(defaultReplyKind('defer'), 'no_fix');
    assert.equal(defaultReplyKind('need_info'), undefined);
  });
});

describe('createReplyDrafter', () => {
  it('fix 草稿三段', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { root_cause: 'A', after_fix: 'B', qa_suggestions: ['C1', 'C2'] })]]);
    const draft = createReplyDrafter({ llm, model: 'm' });
    const text = await draft({ summary: SUMMARY, report: 'REPORT-BODY', kind: 'fix' });
    assert.equal(text, '## Root Cause\nA\n\n## Fix\nB\n\n## QA Notes\n- C1\n- C2');
    const req = llm.requests[0]!;
    assert.match(req.system, /English/);
    const prompt = JSON.stringify(req.messages[0]);
    assert.match(prompt, /REPORT-BODY/);
    assert.match(prompt, /kind: fix/);
    assert.deepEqual(req.tools.map((t) => t.name), ['submit_reply']);
  });

  it('no_fix 草稿一段', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { reason: 'R' })]]);
    let drafted = 0;
    const text = await createReplyDrafter({ llm, model: 'm', onUsage: (u) => (drafted += u.inputTokens) })({ summary: SUMMARY, report: '', kind: 'no_fix' });
    assert.equal(drafted, 1000);
    assert.equal(text, 'R');
  });

  it('用 skill 里的规则和最近评论写草稿', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { reason: 'R' })]]);
    const draft = createReplyDrafter({ llm, model: 'm', skill: async () => '---\nname: jira-reply\n---\n# Jira reply\nRefer to people by name.' });
    await draft({ summary: SUMMARY, report: '', kind: 'no_fix', comments: [{ author: 'Dora Lo', text: 'should be null after the promo' }] });
    const req = llm.requests[0]!;
    assert.match(req.system, /Refer to people by name\./);
    assert.doesNotMatch(req.system, /name: jira-reply/, '去掉 frontmatter');
    assert.match(JSON.stringify(req.messages[0]), /Dora Lo: should be null after the promo/);
  });

  it('没有 skill 文件时用内置规则', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { reason: 'R' })]]);
    await createReplyDrafter({ llm, model: 'm', skill: async () => undefined })({ summary: SUMMARY, report: '', kind: 'no_fix' });
    assert.match(llm.requests[0]!.system, /First person/);
  });

  it('缺字段时报错', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { root_cause: 'A' })], [use('submit_reply', { root_cause: 'A' })]]);
    await assert.rejects(createReplyDrafter({ llm, model: 'm' })({ summary: SUMMARY, report: '', kind: 'fix' }));
    assert.match(JSON.stringify(llm.requests[1]!.messages.at(-1)), /格式有误/);
  });
});

describe('createReplyFlow', () => {
  type Call = [string, ...unknown[]];
  function setup(opts: { triage?: Partial<TriageSummary> & { reportFile?: string } | null } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'reply-'));
    const store = new Store(join(dir, 'state.json'));
    const fake = new FakeJira();
    fake.addIssue('B2C-1');
    const jira = new JiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a', apiToken: 't', fetchImpl: fake.fetch });
    const reportFile = join(dir, 'report.md');
    writeFileSync(reportFile, 'REPORT');
    store.update((s) => {
      s.issues['B2C-1'] = {
        updated: 'x',
        summary: 's',
        ...(opts.triage === null ? {} : { triage: { ...SUMMARY, reportFile, ...opts.triage } }),
      };
    });
    const drafts: DraftInput[] = [];
    const drafter: ReplyDrafter = async (input) => {
      drafts.push(input);
      return input.kind === 'fix' ? '## Root cause\nA' : "## Why this doesn't need a fix\nR";
    };
    const calls: Call[] = [];
    let seq = 0;
    const ui: ReplyUi = {
      post: async (text) => {
        calls.push(['post', text]);
        return { channel: 'D1', ts: `1.${++seq}` };
      },
      retire: async (ref) => void calls.push(['retire', ref]),
      showDraft: async (ref, d) => void calls.push(['showDraft', ref, { ...d }]),
      askKind: async (key) => void calls.push(['askKind', key]),
      say: async (text) => void calls.push(['say', text]),
    };
    const flow = createReplyFlow({ store, jira, drafter });
    const comments = () => fake.issues.get('B2C-1')!.issue.fields.comment!.total;
    const status = () => fake.issues.get('B2C-1')!.issue.fields.status?.name;
    return { store, fake, flow, ui, calls, drafts, comments, status };
  }

  it('发送时记下 AI 原文和最终版本（学回复规范用）', async () => {
    const t = setup();
    await t.flow.generate('B2C-1', 'fix', t.ui);
    await t.flow.saveEdit('B2C-1', '## Root cause\nA, edited', t.ui);
    await t.flow.send('B2C-1', t.ui);
    assert.deepEqual(
      t.store.get().editLog?.map((e) => [e.kind, e.ai, e.final, e.edited]),
      [['jira', '## Root cause\nA', '## Root cause\nA, edited', true]],
    );
  });

  it('助手起草的评论也记；没改过就标 edited=false', async () => {
    const t = setup();
    await t.flow.createDraft('B2C-1', 'Thanks, checking.', t.ui);
    await t.flow.send('B2C-1', t.ui);
    assert.deepEqual(t.store.get().editLog?.map((e) => e.edited), [false]);
  });

  it('没有分析结果时提示先分析', async () => {
    const t = setup({ triage: null });
    await t.flow.start('B2C-1', t.ui);
    assert.equal(t.drafts.length, 0);
    assert.match(String(t.calls.find((c) => c[0] === 'say')?.[1]), /分析 B2C-1/);
  });

  it('生成草稿时带上任务最近的评论和作者', async () => {
    const t = setup();
    t.fake.comment('B2C-1', { accountId: 'dora-1', displayName: 'Dora Lo' }, 'should be null after the promo');
    await t.flow.start('B2C-1', t.ui);
    assert.deepEqual(t.drafts[0]?.comments, [{ author: 'Dora Lo', text: 'should be null after the promo' }]);
  });

  it('助手起草的评论：直接成为草稿，发送时不改状态', async () => {
    const t = setup({ triage: null });
    await t.flow.createDraft('B2C-1', 'Thanks Dora, I think we can close this one.', t.ui);
    const d = t.store.get().issues['B2C-1']!.replyDraft!;
    assert.equal(d.kind, 'custom');
    assert.equal(d.text, 'Thanks Dora, I think we can close this one.');
    assert.ok(t.calls.some((c) => c[0] === 'showDraft'));
    assert.equal(t.drafts.length, 0, '不调用模型');
    const msg = await t.flow.send('B2C-1', t.ui);
    assert.ok(msg.startsWith('✅ 已发到 Jira'));
    assert.equal(t.comments(), 1);
    assert.equal(t.status(), 'To Do');
  });

  it('没跟踪过的任务也能起草', async () => {
    const t = setup({ triage: null });
    t.store.update((s) => {
      delete s.issues['B2C-1'];
    });
    await t.flow.createDraft('B2C-1', 'hi', t.ui);
    assert.equal(t.store.get().issues['B2C-1']?.replyDraft?.text, 'hi');
  });

  it('发送时把草稿里的 @全名 变成 Jira 的 @', async () => {
    const t = setup({ triage: null });
    t.fake.comment('B2C-1', { accountId: 'dora-1', displayName: 'Dora Lo' }, 'should be null');
    await t.flow.createDraft('B2C-1', '@Dora Lo yes, this is expected.', t.ui);
    await t.flow.send('B2C-1', t.ui);
    const posted = t.fake.issues.get('B2C-1')!.issue.fields.comment!.comments.at(-1)!;
    assert.match(JSON.stringify(posted.body), /"type":"mention","attrs":\{"id":"dora-1","text":"@Dora Lo"\}/);
  });

  it('自动回复：直接发出、带 @、记为已发送、不改状态', async () => {
    const t = setup({ triage: null });
    t.fake.comment('B2C-1', { accountId: 'dora-1', displayName: 'Dora Lo' }, 'is this expected?');
    const r = await t.flow.autoSend('B2C-1', '@Dora Lo yes, expected.');
    assert.match(r.commentUrl, /focusedCommentId=/);
    const posted = t.fake.issues.get('B2C-1')!.issue.fields.comment!.comments.at(-1)!;
    assert.match(JSON.stringify(posted.body), /"type":"mention"/);
    const d = t.store.get().issues['B2C-1']!.replyDraft!;
    assert.equal(d.kind, 'custom');
    assert.ok(d.sentAt);
    assert.equal(t.status(), 'To Do');
  });

  it('need_info 先让你选模版', async () => {
    const t = setup({ triage: { recommendation: 'need_info' } });
    await t.flow.start('B2C-1', t.ui);
    assert.deepEqual(t.calls, [['askKind', 'B2C-1']]);
    assert.equal(t.drafts.length, 0);
  });

  it('报告文件缺失时只用摘要生成', async () => {
    const t = setup({ triage: { reportFile: '/no/such/file.md' } });
    await t.flow.start('B2C-1', t.ui);
    assert.equal(t.drafts[0]?.report, '');
    assert.ok(t.calls.some((c) => c[0] === 'showDraft'));
  });

  it('发送 fix 草稿：评论 + In Progress', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    assert.equal(t.drafts[0]?.report, 'REPORT');
    const msg = await t.flow.send('B2C-1', t.ui);
    assert.ok(msg.startsWith('✅ 已发到 Jira，状态改为 In Progress'), msg);
    assert.match(msg, /focusedCommentId=/);
    assert.equal(t.comments(), 1);
    assert.equal(t.status(), 'In Progress');
    assert.ok(t.store.get().issues['B2C-1']!.replyDraft?.sentAt);
  });

  it('发送 no_fix 草稿不改状态', async () => {
    const t = setup({ triage: { recommendation: 'close' } });
    await t.flow.start('B2C-1', t.ui);
    assert.equal(t.store.get().issues['B2C-1']!.replyDraft?.kind, 'no_fix');
    const msg = await t.flow.send('B2C-1', t.ui);
    assert.ok(msg.startsWith('✅ 已发到 Jira'));
    assert.equal(t.comments(), 1);
    assert.equal(t.status(), 'To Do');
  });

  it('没有转换时仍然发评论', async () => {
    const t = setup();
    t.fake.transitions = [];
    await t.flow.start('B2C-1', t.ui);
    const msg = await t.flow.send('B2C-1', t.ui);
    assert.equal(t.comments(), 1);
    assert.match(msg, /没有到 In Progress 的转换/);
  });

  it('重复发送只发一次', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    await t.flow.send('B2C-1', t.ui);
    assert.equal(await t.flow.send('B2C-1', t.ui), '已经发送过了');
    assert.equal(t.comments(), 1);
  });

  it('同时点两次发送只发一条评论', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    const [a, b] = await Promise.all([t.flow.send('B2C-1', t.ui), t.flow.send('B2C-1', t.ui)]);
    assert.equal(t.comments(), 1);
    assert.ok([a, b].includes('正在发送，请稍等'), `${a} / ${b}`);
  });

  it('旧草稿上的按钮不会发出新草稿', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    const old = t.store.get().issues['B2C-1']!.replyDraft!.ts;
    await t.flow.switchKind('B2C-1', t.ui, old);
    assert.ok(t.calls.some((c) => c[0] === 'retire' && (c[1] as { ts: string }).ts === old));
    await assert.rejects(t.flow.send('B2C-1', t.ui, old), /已过期/);
    await assert.rejects(t.flow.saveEdit('B2C-1', 'x', t.ui, old), /已过期/);
    assert.equal(t.comments(), 0);
    const current = t.store.get().issues['B2C-1']!.replyDraft!.ts;
    assert.ok((await t.flow.send('B2C-1', t.ui, current)).startsWith('✅'));
  });

  it('保存空草稿报错', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    await assert.rejects(t.flow.saveEdit('B2C-1', '   ', t.ui), /不能为空/);
    await t.flow.saveEdit('B2C-1', 'new', t.ui);
    assert.equal(t.store.get().issues['B2C-1']!.replyDraft?.text, 'new');
  });

  it('换模版', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    await t.flow.switchKind('B2C-1', t.ui);
    assert.equal(t.store.get().issues['B2C-1']!.replyDraft?.kind, 'no_fix');
  });

  it('修复评论带 PR 链接并记为已发送', async () => {
    const t = setup();
    const msg = await t.flow.postFixComment('B2C-1', ['https://github.com/o/r/pull/1'], t.ui);
    assert.match(msg, /✅/);
    assert.equal(t.comments(), 1);
    const comment = t.fake.issues.get('B2C-1')!.issue.fields.comment!.comments[0];
    const adfText = JSON.stringify(comment?.body);
    assert.match(adfText, /Root cause/);
    assert.match(adfText, /Pull request: https:\/\/github\.com\/o\/r\/pull\/1/);
    assert.equal(t.status(), 'In Progress');
    const draft = t.store.get().issues['B2C-1']!.replyDraft;
    assert.ok(draft?.sentAt);
    assert.equal(draft?.kind, 'fix');
    assert.ok(draft?.commentUrl);
  });

  it('已手动发过 fix 回复时只发链接', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    await t.flow.send('B2C-1', t.ui);
    assert.equal(t.drafts.length, 1, 'drafter called once for first comment');
    await t.flow.postFixComment('B2C-1', ['https://github.com/o/r/pull/2'], t.ui);
    assert.equal(t.drafts.length, 1, 'drafter still called only once');
    assert.equal(t.comments(), 2);
    const second = t.fake.issues.get('B2C-1')!.issue.fields.comment!.comments[1];
    const adfText = JSON.stringify(second?.body);
    assert.ok(!adfText.includes('Root cause'), 'second comment has no Root cause');
    assert.match(adfText, /Pull request: https:\/\/github\.com\/o\/r\/pull\/2/);
  });

  it('未发送的草稿被替换', async () => {
    const t = setup();
    await t.flow.start('B2C-1', t.ui);
    const oldTs = t.store.get().issues['B2C-1']!.replyDraft!.ts;
    await t.flow.postFixComment('B2C-1', ['https://github.com/o/r/pull/1'], t.ui);
    const retireCall = t.calls.find((c) => c[0] === 'retire');
    assert.ok(retireCall, 'retire should be called');
    assert.equal((retireCall![1] as { ts: string }).ts, oldTs, 'retire should use old draft ts');
  });
});
