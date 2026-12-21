import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adfMentions, adfToText, textToAdf } from '../src/jira/adf.js';
import { detectChanges, jiraTime, summarizeTrigger } from '../src/jira/changes.js';
import type { JiraIssue } from '../src/jira/types.js';
import { effectiveScope } from '../src/jira/scope.js';
import type { KnownBlock } from '@slack/types';
import { startWebhookServer } from '../src/jira/webhook.js';
import { ASSISTANT_FIX_ACTION, fixConfirmBlocks, AUTOPILOT_OPTION_ACTION, decisionBlocks, ASSISTANT_TRANSITION_ACTION, replyDraftBlocks, replyEditView, transitionConfirmBlocks, triageBlocks } from '../src/slack/blocks.js';
import type { ReplyDraftRecord } from '../src/store.js';
import type { TriageSummary } from '../src/types.js';

describe('adfToText', () => {
  it('段落、列表、换行、提及', () => {
    const text = adfToText({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '步骤：' }, { type: 'hardBreak' }, { type: 'text', text: '打开页面' }] },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'iOS' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Alice' } }] }] },
          ],
        },
      ],
    });
    assert.equal(text, '步骤：\n打开页面\n• iOS\n\n• @Alice');
  });

  it('字符串和空值', () => {
    assert.equal(adfToText('plain'), 'plain');
    assert.equal(adfToText(null), '');
  });
});

describe('textToAdf 符合 Jira 的 ADF 格式', () => {
  it('version 在顶层，doc 没有 attrs，也没有空文本节点', () => {
    const doc = textToAdf('Hi `a` **b**\n\n## T\n- x\n\nend') as unknown as Record<string, unknown>;
    assert.equal(doc.version, 1);
    assert.equal(doc.type, 'doc');
    assert.equal(doc.attrs, undefined);
    const walk = (n: { type: string; text?: string; content?: unknown[] }) => {
      if (n.type === 'text') assert.ok(n.text && n.text.length > 0, '空文本节点');
      (n.content as (typeof n)[] | undefined)?.forEach(walk);
    };
    walk(doc as never);
  });
});

describe('textToAdf @ 人', () => {
  it('认识的 @全名 变成 mention 节点，不认识的保留文字', () => {
    const doc = textToAdf('@Dora Lo thanks, cc @Prakhar Bahuguna and @Nobody', { 'Dora Lo': 'dora-1', 'Prakhar Bahuguna': 'p-1' });
    const inline = doc.content?.[0]?.content ?? [];
    const mentions = inline.filter((n) => n.type === 'mention');
    assert.deepEqual(mentions.map((m) => m.attrs), [{ id: 'dora-1', text: '@Dora Lo' }, { id: 'p-1', text: '@Prakhar Bahuguna' }]);
    assert.ok(inline.some((n) => n.type === 'text' && n.text?.includes('@Nobody')));
    assert.ok(inline.some((n) => n.type === 'text' && n.text === ' thanks, cc '));
  });

  it('名字是另一个名字的前缀时取最长的', () => {
    const doc = textToAdf('@Dora Lo Wang hi', { Dora: 'd1', 'Dora Lo Wang': 'd2' });
    assert.equal(doc.content?.[0]?.content?.[0]?.attrs?.id, 'd2');
  });
});

describe('textToAdf 粗体和代码', () => {
  it('单独一行的 **标题** 变成小标题，行内 **粗体** 和 `代码` 带格式', () => {
    const doc = textToAdf('**Root Cause**\nStage 4 has no `promotion_id`, which is **expected**.');
    assert.equal(doc.content?.[0]?.type, 'heading');
    assert.equal(adfToText(doc.content?.[0]), 'Root Cause');
    const inline = doc.content?.[1]?.content ?? [];
    assert.ok(inline.some((n) => n.text === 'promotion_id' && JSON.stringify(n).includes('"code"')));
    assert.ok(inline.some((n) => n.text === 'expected' && JSON.stringify(n).includes('"strong"')));
    assert.ok(!JSON.stringify(doc).includes('**'));
  });
});

describe('textToAdf', () => {
  it('标题、段落、列表', () => {
    const doc = textToAdf('## Root cause\nThe date string\nis invalid.\n\n## QA suggestions\n- iOS Safari\n- Chrome');
    assert.deepEqual(doc.content?.map((n) => n.type), ['heading', 'paragraph', 'heading', 'bulletList']);
    assert.equal(doc.content?.[0]?.attrs?.level, 3);
    assert.equal(doc.content?.[3]?.content?.length, 2);
    assert.equal(adfToText(doc.content?.[1]), 'The date string\nis invalid.');
  });
});

describe('评论里的 @ 和原文', () => {
  const body = (mentionId: string, text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: mentionId, text: '@x' } }, { type: 'text', text }] }],
  });
  const issue = (comments: { id: string; author: string; body: unknown }[]): JiraIssue => ({
    id: '1',
    key: 'B2C-1',
    fields: {
      summary: 's',
      created: '2026-12-01T10:00:00.000+0800',
      updated: '2026-12-09T10:00:00.000+0800',
      comment: {
        total: comments.length,
        comments: comments.map((c) => ({
          id: c.id,
          author: { accountId: c.author, displayName: c.author },
          body: c.body as never,
          created: '2026-12-09T10:00:00.000+0800',
          updated: '2026-12-09T10:00:00.000+0800',
        })),
      },
    },
  });

  it('已跟踪的任务被别人改派给我：算新分配给我', () => {
    const r = detectChanges({
      issue: issue([]),
      changelog: [
        { id: '1', author: { accountId: 'alice', displayName: 'Alice' }, created: '2026-12-09T10:00:00.000+0800', items: [{ field: 'assignee', fromString: 'Alice', toString: 'Sunny', to: 'me-1' }] },
      ],
      lastSeenUpdated: '2026-12-08T10:00:00.000+0800',
      fallbackSince: '2026-12-08T10:00:00.000+0800',
      myAccountId: 'me-1',
    });
    assert.equal(r.meaningful[0]?.kind, 'new_to_me');
    assert.equal(r.meaningful[0]?.by, 'Alice');
  });

  it('adfMentions 取出被 @ 的账号', () => {
    assert.deepEqual(adfMentions(body('me-1', ' 看下')), ['me-1']);
    assert.deepEqual(adfMentions(null), []);
  });

  it('评论变化带上 id、全文和是否 @ 我', () => {
    const long = 'x'.repeat(500);
    const r = detectChanges({
      issue: issue([
        { id: '11', author: 'alice', body: body('me-1', ` ${long}`) },
        { id: '12', author: 'bob', body: body('carol', ' hi') },
      ]),
      changelog: [],
      lastSeenUpdated: '2026-12-08T10:00:00.000+0800',
      fallbackSince: '2026-12-08T10:00:00.000+0800',
      myAccountId: 'me-1',
    });
    const [a, b] = r.meaningful;
    assert.equal(a?.commentId, '11');
    assert.equal(a?.mentionsMe, true);
    assert.ok((a?.text ?? '').includes(long));
    assert.ok((a?.detail.length ?? 0) < 200, 'detail 仍是摘要');
    assert.equal(b?.mentionsMe, false);
  });
});

describe('effectiveScope', () => {
  it('监控 release 时把子任务并进来', () => {
    const base = 'assignee = currentUser() AND statusCategory != Done';
    assert.equal(effectiveScope(base, undefined), base);
    assert.equal(effectiveScope(base, 'B2C-4971'), `(${base}) OR (parent = B2C-4971 AND statusCategory != Done)`);
    assert.throws(() => effectiveScope(base, 'B2C-4971 OR 1=1'), /任务号/);
  });
});

describe('jiraTime', () => {
  it('解析 +0800 时区', () => {
    assert.equal(jiraTime('2026-12-08T10:00:00.000+0800'), Date.parse('2026-12-08T02:00:00Z'));
  });
});

describe('summarizeTrigger', () => {
  it('合并同类变化', () => {
    assert.equal(
      summarizeTrigger([
        { kind: 'comment', at: '', detail: '新评论：a' },
        { kind: 'field', field: 'priority', at: '', detail: '优先级：High → Highest' },
        { kind: 'comment', at: '', detail: '新评论：b' },
      ]),
      '新评论、优先级',
    );
  });
});

describe('webhook server', () => {
  it('校验密钥和任务号', async () => {
    const received: string[] = [];
    const server = startWebhookServer({ port: 0, secret: 's'.repeat(32), onIssue: (k) => received.push(k) });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as { port: number };
    const post = (headers: Record<string, string>, body: string) =>
      fetch(`http://127.0.0.1:${port}/jira/webhook`, { method: 'POST', headers, body }).then((r) => r.status);

    try {
      assert.equal(await post({}, '{"issueKey":"B2C-1"}'), 401);
      assert.equal(await post({ 'X-Triage-Secret': 'wrong' }, '{"issueKey":"B2C-1"}'), 401);
      assert.equal(await post({ 'X-Triage-Secret': 's'.repeat(32) }, 'not json'), 400);
      assert.equal(await post({ 'X-Triage-Secret': 's'.repeat(32) }, '{"issueKey":"B2C-1\\" OR 1=1"}'), 400);
      assert.equal(await post({ 'X-Triage-Secret': 's'.repeat(32) }, '{"issueKey":"B2C-1"}'), 202);
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      assert.deepEqual(received, ['B2C-1']);
    } finally {
      server.close();
    }
  });
});

const CARD: TriageSummary = {
  issueKey: 'B2C-1',
  title: 't',
  issueType: 'Bug',
  priority: 'High',
  status: 'To Do',
  trigger: '新评论',
  symptom: 's',
  rootCause: 'r',
  fixPlan: 'f',
  impact: 'i',
  recommendation: 'fix',
  recommendationReason: 'why',
  effort: 'S',
  risk: '低',
  confidence: '中',
  affectedRepos: ['pathfinder-web', 'career-takes-web'],
  openQuestions: [],
};

const sectionTexts = (blocks: KnownBlock[]) =>
  blocks.flatMap((b) => (b.type === 'section' && b.text ? [b.text.text] : []));

describe('Slack blocks', () => {
  it('卡片按钮是修复 / 暂缓 / 回复', () => {
    const actions = triageBlocks(CARD).find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    assert.deepEqual(
      actions.elements.map((e) => ('action_id' in e ? e.action_id : '')),
      ['triage_fix', 'triage_defer', 'triage_reply'],
    );
  });

  it('自动修复中的卡片没有按钮', () => {
    const blocks = triageBlocks(CARD, { autoFixing: true });
    assert.ok(!blocks.some((b) => b.type === 'actions'));
    assert.ok(blocks.some((b) => b.type === 'context' && JSON.stringify(b.elements).includes('正在修复')));
  });

  it('卡片显示门槛说明', () => {
    const blocks = triageBlocks(CARD, { note: '工作量不是 S' });
    assert.ok(blocks.some((b) => b.type === 'context' && JSON.stringify(b.elements).includes('工作量不是 S')));
    assert.ok(blocks.some((b) => b.type === 'actions'));
    // 说明在按钮上方
    const noteAt = blocks.findIndex((b) => b.type === 'context' && JSON.stringify(b.elements).includes('工作量不是 S'));
    assert.ok(noteAt < blocks.findIndex((b) => b.type === 'actions'));
  });

  it('草稿块截断但保留完整文本', () => {
    const d: ReplyDraftRecord = { kind: 'fix', text: `## Root cause\n${'x'.repeat(5000)}`, channel: 'D', ts: '1' };
    const before = d.text;
    const blocks = replyDraftBlocks('B2C-1', d);
    assert.ok(sectionTexts(blocks).every((t) => t.length <= 3000));
    assert.ok(sectionTexts(blocks).some((t) => t.includes('*Root cause*')));
    assert.equal(d.text, before);
    assert.ok(blocks.some((b) => b.type === 'actions'));
  });

  it('助手起草的草稿没有「换模版」按钮', () => {
    const d: ReplyDraftRecord = { kind: 'custom', text: 'x', channel: 'D', ts: '1' };
    const actions = replyDraftBlocks('B2C-1', d).find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    assert.deepEqual(actions.elements.map((e) => ('action_id' in e ? e.action_id : '')), ['reply_send', 'reply_edit']);
  });

  it('决策卡：问题、建议、选项按钮和「我自己处理」', () => {
    const blocks = decisionBlocks({
      issueKey: 'B2C-1',
      title: 't',
      url: 'https://j/browse/B2C-1',
      why: '涉及表态，需要你决定',
      plan: {
        kind: 'reply',
        confidence: '高',
        commitment: true,
        summary: 'Vishal 要求周五前上线',
        reply: '@Vishal Naikawadi Friday works.',
        question: '要答应周五吗？',
        options: [
          { label: '答应周五', action: 'reply', reply: '@Vishal Naikawadi Friday works.' },
          { label: '暂缓', action: 'defer' },
        ],
      },
    });
    const text = JSON.stringify(blocks);
    assert.match(text, /要答应周五吗？/);
    assert.match(text, /涉及表态/);
    assert.match(text, /Friday works/);
    assert.match(text, /答应周五.*Friday works/, '每个回复选项都显示它要发的内容');
    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    const values = actions.elements.map((e) => JSON.parse((e as { value: string }).value));
    assert.deepEqual(values, [{ issueKey: 'B2C-1', index: 0 }, { issueKey: 'B2C-1', index: 1 }, { issueKey: 'B2C-1', index: -1 }]);
    assert.ok(actions.elements.every((e) => (e as { action_id: string }).action_id.startsWith(AUTOPILOT_OPTION_ACTION)));
  });

  it('助手提议修复的确认按钮', () => {
    const blocks = fixConfirmBlocks('B2C-1', '手机全屏页立即显示 X');
    const text = JSON.stringify(blocks);
    assert.match(text, /B2C-1/);
    assert.match(text, /手机全屏页立即显示 X/);
    assert.match(text, /worktree|PR/);
    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    const btn = actions.elements[0] as { action_id: string; value: string; confirm?: unknown };
    assert.equal(btn.action_id, ASSISTANT_FIX_ACTION);
    assert.deepEqual(JSON.parse(btn.value), { issueKey: 'B2C-1' });
    assert.ok(btn.confirm, '点之前再确认一次');
  });

  it('改状态的确认按钮', () => {
    const blocks = transitionConfirmBlocks('B2C-1', 'In Progress');
    assert.match(JSON.stringify(blocks), /B2C-1.*In Progress/);
    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    const btn = actions.elements[0] as { action_id: string; value: string };
    assert.equal(btn.action_id, ASSISTANT_TRANSITION_ACTION);
    assert.deepEqual(JSON.parse(btn.value), { issueKey: 'B2C-1', status: 'In Progress' });
  });

  it('已发送草稿没有按钮', () => {
    const d: ReplyDraftRecord = { kind: 'no_fix', text: 'x', channel: 'D', ts: '1', sentAt: '2026-12-08T02:00:00Z', commentUrl: 'https://j/1' };
    const blocks = replyDraftBlocks('B2C-1', d);
    assert.ok(!blocks.some((b) => b.type === 'actions'));
    assert.match(JSON.stringify(blocks), /已发送到 Jira/);
  });

  it('编辑对话框带上草稿', () => {
    const view = replyEditView('B2C-1', '1.2', 'abc');
    assert.deepEqual(JSON.parse(view.private_metadata!), { issueKey: 'B2C-1', ts: '1.2' });
    assert.match(JSON.stringify(view.blocks), /"initial_value":"abc"/);
  });

  it('草稿太长时不打开编辑框，避免保存时被截断', () => {
    assert.throws(() => replyEditView('B2C-1', '1.2', 'x'.repeat(3001)), /太长/);
  });
});

describe('建单确认卡', () => {
  it('显示类型、标题、父任务和描述；按钮带确认框，value 只有草稿 id', async () => {
    const { ticketConfirmBlocks, CREATE_TICKET_ACTION } = await import('../src/slack/blocks.js');
    const blocks = ticketConfirmBlocks({ id: 't1', issueType: 'Bug', summary: 'Stage <2>', description: 'Steps', parent: 'B2C-4971' });
    const text = JSON.stringify(blocks);
    assert.match(text, /Bug/);
    assert.match(text, /Stage &lt;2&gt;/);
    assert.match(text, /B2C-4971/);
    const actions = blocks.find((b) => b.type === 'actions') as { elements: { action_id: string; value: string; confirm?: unknown }[] };
    const btn = actions.elements.find((e) => e.action_id === CREATE_TICKET_ACTION)!;
    assert.deepEqual(JSON.parse(btn.value), { id: 't1' });
    assert.ok(btn.confirm);
  });
});

describe('规则建议卡', () => {
  it('列出规则，按钮带 id；采纳带确认框', async () => {
    const { learnProposalBlocks, LEARN_ACTIONS } = await import('../src/slack/blocks.js');
    const blocks = learnProposalBlocks('p1', ['No "Hi team" <openers>', 'Keep it short']);
    const text = JSON.stringify(blocks);
    assert.match(text, /No \\"Hi team\\" &lt;openers&gt;/);
    assert.match(text, /Keep it short/);
    const actions = blocks.find((b) => b.type === 'actions') as { elements: { action_id: string; value: string; confirm?: unknown }[] };
    assert.deepEqual(actions.elements.map((e) => e.action_id), [LEARN_ACTIONS.accept, LEARN_ACTIONS.ignore, LEARN_ACTIONS.delete]);
    assert.deepEqual(JSON.parse(actions.elements[0]!.value), { id: 'p1' });
    assert.ok(actions.elements[0]!.confirm);
  });
});

describe('方案卡', () => {
  it('每个方案一个按钮（推荐的标出来），再加写意见和我自己修', async () => {
    const { planCardBlocks, PLAN_ACTIONS, planFeedbackView, PLAN_FEEDBACK_VIEW } = await import('../src/slack/blocks.js');
    const blocks = planCardBlocks({
      issueKey: 'B2C-1',
      title: 'X <late>',
      url: 'https://j/browse/B2C-1',
      reasons: ['有 2 种修法', '风险中'],
      options: [
        { title: 'Mobile only', approach: 'sheet', files: ['pathfinder-web/src/a.ts'], tradeoffs: 'small', recommended: false },
        { title: 'Drop delay', approach: 'all', files: [], tradeoffs: 'desktop too', recommended: true },
      ],
    });
    const text = JSON.stringify(blocks);
    assert.match(text, /X &lt;late&gt;/);
    assert.match(text, /有 2 种修法 · 风险中/);
    assert.match(text, /Drop delay.*推荐/);
    const actions = blocks.find((b) => b.type === 'actions') as { elements: { action_id: string; value: string; style?: string; text: { text: string } }[] };
    assert.deepEqual(actions.elements.map((e) => e.action_id), [`${PLAN_ACTIONS.option}_0`, `${PLAN_ACTIONS.option}_1`, PLAN_ACTIONS.feedback, PLAN_ACTIONS.self]);
    assert.equal(actions.elements[1]!.style, 'primary', '推荐的方案是主按钮');
    assert.deepEqual(JSON.parse(actions.elements[1]!.value), { issueKey: 'B2C-1', index: 1 });
    const view = planFeedbackView('B2C-1', '1.23', 'D1', '1.00');
    assert.equal(view.callback_id, PLAN_FEEDBACK_VIEW);
    assert.deepEqual(JSON.parse(view.private_metadata!), { issueKey: 'B2C-1', ts: '1.23', channel: 'D1', threadTs: '1.00' }, '卡片在线程里时也能找回线程');
  });
});

describe('日报卡', () => {
  it('草稿：定时 / 立即 / 改了再发 / 我自己发了 / 留着 / 不要；定时后只剩立即发和取消；发完没有按钮', async () => {
    const { devlogCardBlocks, DEVLOG_ACTIONS } = await import('../src/slack/blocks.js');
    const ids = (status: Parameters<typeof devlogCardBlocks>[0]['status']) =>
      (devlogCardBlocks({ date: '2026-12-10', text: '## Devlog <x>', status, channelName: 'dev-log-sunny' }).find((b) => b.type === 'actions') as { elements: { action_id: string }[] } | undefined)?.elements.map((e) => e.action_id);
    assert.deepEqual(ids('draft'), [DEVLOG_ACTIONS.schedule, DEVLOG_ACTIONS.now, DEVLOG_ACTIONS.edit, DEVLOG_ACTIONS.self, DEVLOG_ACTIONS.keep, DEVLOG_ACTIONS.drop]);
    assert.deepEqual(ids('scheduled'), [DEVLOG_ACTIONS.now, DEVLOG_ACTIONS.drop]);
    assert.deepEqual(ids('sent'), [DEVLOG_ACTIONS.delete]);
    const text = JSON.stringify(devlogCardBlocks({ date: '2026-12-10', text: '## Devlog <x>', status: 'draft', channelName: 'dev-log-sunny' }));
    assert.match(text, /Devlog &lt;x&gt;/);
    assert.match(text, /#dev-log-sunny/);
  });
});

describe('部署卡', () => {
  it('列出每个仓库没部署的提交和任务号；按钮：发 dev / 发 staging / 不发（每次只发一个环境）', async () => {
    const { deployCardBlocks, DEPLOY_ACTIONS } = await import('../src/slack/blocks.js');
    const blocks = deployCardBlocks('d1', [{ repo: 'pathfinder-web', branch: 'release/x', dev: 2, staging: 3, keys: ['B2C-1', 'B2C-2'], stagingTag: 'staging-ct-v2026-12-09a' }]);
    const text = JSON.stringify(blocks);
    assert.match(text, /pathfinder-web/);
    assert.match(text, /staging 落后 3 个提交/);
    assert.match(text, /B2C-1、B2C-2/);
    assert.match(text, /生产环境/);
    const actions = blocks.find((b) => b.type === 'actions') as { elements: { action_id: string; value: string; confirm?: unknown }[] };
    assert.deepEqual(actions.elements.map((e) => e.action_id), [DEPLOY_ACTIONS.dev, DEPLOY_ACTIONS.staging, DEPLOY_ACTIONS.skip]);
    assert.deepEqual(JSON.parse(actions.elements[0]!.value), { id: 'd1' });
    assert.ok(actions.elements[0]!.confirm && actions.elements[1]!.confirm, '两个都要确认');
  });

  it('失败卡带原因、AI 解释、CircleCI 链接和重试 / 停止', async () => {
    const { deployFailureBlocks, DEPLOY_ACTIONS } = await import('../src/slack/blocks.js');
    const blocks = deployFailureBlocks('d1', { env: 'staging', repo: 'pathfinder-web', tag: 'staging-ct-v2026-12-10', reason: 'CircleCI 部署失败', url: 'https://circleci.com/gh/o/r/7', explanation: '缺少环境变量 <X>' });
    const text = JSON.stringify(blocks);
    assert.match(text, /缺少环境变量 &lt;X&gt;/);
    assert.match(text, /circleci\.com\/gh\/o\/r\/7/);
    const actions = blocks.find((b) => b.type === 'actions') as { elements: { action_id: string }[] };
    assert.deepEqual(actions.elements.map((e) => e.action_id), [DEPLOY_ACTIONS.retry, DEPLOY_ACTIONS.stop]);
  });
});
