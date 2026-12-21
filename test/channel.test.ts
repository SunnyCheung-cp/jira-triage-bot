import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { answersInThread, MAX_BOT_ANSWERS_PER_THREAD, mentionsUser, neutralizeBroadcasts, routeMessage, stripMentions } from '../src/slack/channel.js';
import { SLACK_DRAFT_ACTIONS, slackDraftBlocks } from '../src/slack/blocks.js';

describe('频道消息', () => {
  it('认出 @ 了谁，去掉 @ 标记', () => {
    assert.equal(mentionsUser('hi <@U123> can you check', 'U123'), true);
    assert.equal(mentionsUser('hi <@U1234>', 'U123'), false);
    assert.equal(mentionsUser('hi <@U123|sunny>', 'U123'), true);
    assert.equal(stripMentions('<@UBOT> B2C-4971 还剩哪些？'), 'B2C-4971 还剩哪些？');
  });

  it('同一个线程里机器人主动回答最多 5 次', () => {
    const state = { botAnswers: { 'C1:1.1': 4 } };
    assert.equal(answersInThread(state, 'C1', '1.1'), 4);
    assert.equal(answersInThread(state, 'C1', '2.2'), 0);
    assert.equal(MAX_BOT_ANSWERS_PER_THREAD, 5);
  });
});

describe('slackDraftBlocks', () => {
  const d = {
    id: 'C1:1.1',
    channel: 'C1',
    channelName: 'ct-release',
    threadTs: '1.1',
    from: 'Vishal Naikawadi',
    original: 'Can you please create a release branch?',
    understanding: '他要你从 main 拉 release 分支',
    text: "Sure, I'll create it today.",
    permalink: 'https://slack.com/archives/C1/p11',
  };
  it('显示谁在哪个频道说了什么、理解和草稿，带发送 / 编辑 / 忽略', () => {
    const blocks = slackDraftBlocks(d);
    const s = JSON.stringify(blocks);
    assert.match(s, /Vishal Naikawadi.*#ct-release/);
    assert.match(s, /create a release branch/);
    assert.match(s, /他要你从 main 拉 release 分支/);
    assert.match(s, /I'll create it today/);
    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions && actions.type === 'actions');
    assert.deepEqual(actions.elements.map((e) => (e as { action_id: string }).action_id), [SLACK_DRAFT_ACTIONS.send, SLACK_DRAFT_ACTIONS.edit, SLACK_DRAFT_ACTIONS.ignore, SLACK_DRAFT_ACTIONS.delete]);
    assert.deepEqual(JSON.parse((actions.elements[0] as { value: string }).value), { id: 'C1:1.1' });
  });
  it('发过 / 忽略之后没有按钮', () => {
    assert.ok(!slackDraftBlocks({ ...d, sentAt: '2026-12-09T08:00:00Z' }).some((b) => b.type === 'actions'));
    assert.match(JSON.stringify(slackDraftBlocks({ ...d, ignoredAt: 'x' })), /已忽略/);
  });
});

describe('routeMessage', () => {
  const owner = 'UOWNER';
  it('只有私信里的你才走指令 / 对话；频道消息只看 @ 你；拿不准就忽略', () => {
    assert.equal(routeMessage({ channel_type: 'im', channel: 'D1', user: owner }, owner), 'dm');
    assert.equal(routeMessage({ channel_type: undefined, channel: 'C1', user: owner }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'im', channel: 'C1', user: owner }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'im', channel: 'D1', user: 'UX' }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'channel', channel: 'C1', user: 'UX' }, owner), 'channel');
    assert.equal(routeMessage({ channel_type: 'group', channel: 'G1', user: 'UX' }, owner), 'channel');
    assert.equal(routeMessage({ channel_type: 'mpim', channel: 'G2', user: 'UX' }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'channel', channel: 'C1', user: 'UX', bot_id: 'B1' }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'channel', channel: 'C1', user: 'UX', subtype: 'message_changed' }, owner), 'ignore');
    assert.equal(routeMessage({ channel_type: 'channel', channel: 'C1', user: 'UX', subtype: 'file_share' }, owner), 'channel');
    assert.equal(routeMessage({ channel_type: 'channel', channel: 'C1', user: 'UX', subtype: 'thread_broadcast' }, owner), 'channel');
  });

  it('发到频道前去掉 @channel / @here 这类群发提醒', () => {
    assert.equal(neutralizeBroadcasts('hi <!channel> and <!here|here> and <!subteam^S1|@devs>'), 'hi @channel and @here and @devs');
    assert.equal(neutralizeBroadcasts('ping <@U1>', { users: true }), 'ping @U1');
    assert.equal(neutralizeBroadcasts('ping <@U1>'), 'ping <@U1>');
  });
});

describe('isTicketRequest', () => {
  it('中英文的建单说法', async () => {
    const { isTicketRequest } = await import('../src/slack/channel.js');
    for (const t of ['建单', '帮我把这个建单', '提个单', 'create a ticket', 'please create jira issue for this', 'open a ticket']) assert.equal(isTicketRequest(t), true, t);
    for (const t of ['please help to check this issue', 'is there a ticket?', 'the ticket is created', '单元测试', '打开单元测试', '打开单页']) assert.equal(isTicketRequest(t), false, t);
  });
});
