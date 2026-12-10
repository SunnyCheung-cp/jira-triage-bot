import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAssistant } from '../src/assistant/assistant.js';
import { colleagueTools } from '../src/assistant/tools.js';
import { JiraClient } from '../src/jira/client.js';
import { Store } from '../src/store.js';
import { ALICE, FakeJira } from './fakeJira.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

function setup(script: ReturnType<typeof use>[][]) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-'));
  const store = new Store(join(dir, 'state.json'));
  const fake = new FakeJira();
  fake.addIssue('B2C-1', { summary: 'Pricing promotion_id missing' });
  fake.comment('B2C-1', ALICE, 'stage 2 也缺');
  store.update((s) => {
    s.issues['B2C-1'] = { updated: 'x', summary: 's', triage: { recommendation: 'close', recommendationReason: '按设计' } as never };
  });
  const jira = new JiraClient({ baseUrl: 'https://j', email: 'a', apiToken: 't', fetchImpl: fake.fetch });
  const llm = new ScriptedLlm(script);
  const assistant = createAssistant({ llm, model: 'm', jira, store, workspaceDir: dir, boardText: async () => '📋 BOARD-TEXT' });
  return { llm, assistant };
}

describe('createAssistant', () => {
  it('查 Jira 后回答，写操作只作为提议返回', async () => {
    const t = setup([
      [use('jira_issue', { key: 'B2C-1' })],
      [use('release_board', {})],
      [use('submit_answer', { answer: '卡在 QA', actions: [{ type: 'transition', issueKey: 'B2C-1', status: 'In Progress' }] })],
    ]);
    const r = await t.assistant.ask({ question: 'B2C-1 卡在哪', history: [{ role: 'user', text: '之前问过' }], issueKeys: ['B2C-1'] });
    assert.equal(r.answer, '卡在 QA');
    assert.deepEqual(r.actions, [{ type: 'transition', issueKey: 'B2C-1', status: 'In Progress' }]);
    const toolResult1 = JSON.stringify(t.llm.requests[1]!.messages.at(-1));
    assert.match(toolResult1, /Pricing promotion_id missing/);
    assert.match(toolResult1, /Alice/);
    assert.match(toolResult1, /stage 2 也缺/);
    assert.match(JSON.stringify(t.llm.requests[2]!.messages.at(-1)), /BOARD-TEXT/);
    const prompt = JSON.stringify(t.llm.requests[0]!.messages[0]);
    assert.match(prompt, /之前问过/);
    assert.match(prompt, /B2C-1/);
  });

  it('只给只读工具', async () => {
    const t = setup([[use('submit_answer', { answer: 'ok' })]]);
    await t.assistant.ask({ question: 'hi', history: [], issueKeys: [] });
    const names = t.llm.requests[0]!.tools.map((x) => x.name);
    for (const n of ['jira_search', 'jira_issue', 'release_board', 'local_records', 'read_file', 'grep']) assert.ok(names.includes(n), n);
    for (const n of names) assert.doesNotMatch(n, /write|edit|comment|transition|post|send|delete/, n);
  });

  it('本地记录和 JQL 搜索', async () => {
    const t = setup([
      [use('local_records', { key: 'B2C-1' })],
      [use('jira_search', { jql: 'assignee = currentUser()', limit: 5 })],
      [use('submit_answer', { answer: 'done' })],
    ]);
    await t.assistant.ask({ question: 'q', history: [], issueKeys: [] });
    assert.match(JSON.stringify(t.llm.requests[1]!.messages.at(-1)), /按设计/);
    assert.match(JSON.stringify(t.llm.requests[2]!.messages.at(-1)), /B2C-1/);
  });

  it('可以提议修复（只是提议，要你点确认）', async () => {
    const t = setup([[use('submit_answer', { answer: '改 PaywallModal 一行就行', actions: [{ type: 'fix', issueKey: 'B2C-1', reason: '手机全屏页立即显示 X' }] })]]);
    const r = await t.assistant.ask({ question: '帮我修 B2C-1', history: [], issueKeys: ['B2C-1'] });
    assert.deepEqual(r.actions, [{ type: 'fix', issueKey: 'B2C-1', reason: '手机全屏页立即显示 X' }]);
    assert.match(t.llm.requests[0]!.system, /修复/);
  });

  it('起草模式：给出对原消息的理解和一条 Slack 回复草稿', async () => {
    const t = setup([[use('submit_answer', { answer: '他要你开 release 分支', slack_reply: "Sure, I'll do it today." })]]);
    const r = await t.assistant.ask({ question: 'Vishal: create a release branch?', history: [], issueKeys: [], mode: 'draft' });
    assert.equal(r.slackReply, "Sure, I'll do it today.");
    assert.match(t.llm.requests[0]!.system, /起草/);
  });

  it('回答同事时不带任何动作，提示词要求不替 Sunny 表态', async () => {
    const t = setup([[use('submit_answer', { answer: 'B2C-1 在 STG', actions: [{ type: 'transition', issueKey: 'B2C-1', status: 'Closed' }] })]]);
    const r = await t.assistant.ask({ question: 'B2C-1 怎么样了', history: [], issueKeys: [], mode: 'colleague' });
    assert.deepEqual(r.actions, [], '同事问的问题不执行任何写操作');
    assert.match(t.llm.requests[0]!.system, /不替 Sunny 表态/);
  });

  it('回答同事时只能查 B2C 的 Jira 和看板，读不到本地记录和文件', async () => {
    const t = setup([
      [use('read_file', { path: 'state.json' })],
      [use('jira_issue', { key: 'OPS-1' })],
      [use('jira_search', { jql: 'project = OPS ORDER BY created' })],
      [use('submit_answer', { answer: 'ok' })],
    ]);
    await t.assistant.ask({ question: 'q', history: [{ role: 'user', text: '<@UX> earlier' }], issueKeys: [], mode: 'colleague' });
    const names = t.llm.requests[0]!.tools.map((x) => x.name).sort();
    assert.deepEqual(names, ['jira_issue', 'jira_search', 'release_board', 'submit_answer']);
    assert.match(JSON.stringify(t.llm.requests[1]!.messages.at(-1)), /未知工具/);
    assert.match(JSON.stringify(t.llm.requests[2]!.messages.at(-1)), /只能查 B2C/);
    const prompt = JSON.stringify(t.llm.requests[0]!.messages[0]);
    assert.doesNotMatch(prompt, /Sunny 现在问|Sunny：/, '同事的消息不能标成 Sunny');
    assert.match(prompt, /同事/);
    assert.doesNotMatch(t.llm.requests[0]!.system, /jira-reply|修复代码/);
  });

  it('动作格式不对会被拒绝', async () => {
    const t = setup([
      [use('submit_answer', { answer: 'x', actions: [{ type: 'delete', issueKey: 'B2C-1' }] })],
      [use('submit_answer', { answer: 'x' })],
    ]);
    const r = await t.assistant.ask({ question: 'q', history: [], issueKeys: [] });
    assert.deepEqual(r.actions, []);
    assert.match(JSON.stringify(t.llm.requests[1]!.messages.at(-1)), /格式有误/);
  });
});

describe('colleagueTools 只能看到 B2C', () => {
  const issue = (key: string) => ({ key, fields: { summary: `${key} title`, updated: 'u', status: { name: 'Open' } } });
  function tools(opts: { found?: string[]; getKey?: string } = {}) {
    const sent: string[] = [];
    const jira = {
      search: async (jql: string) => { sent.push(jql); return (opts.found ?? []).map(issue); },
      getIssue: async (key: string) => issue(opts.getKey ?? key),
      issueUrl: (k: string) => `https://j/browse/${k}`,
    };
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'ct-')), 'state.json'));
    const list = colleagueTools({ jira: jira as never, store, boardText: async () => '', project: 'B2C' });
    const run = (name: string, input: Record<string, unknown>) => list.find((t) => t.spec.name === name)!.run(input);
    return { run, sent };
  }

  for (const jql of ['status = Done) OR (issuekey = OPS-1', 'x) OR (key = B2C-1 OR key = OPS-1', 'a = "b" ) OR (text ~ salary', '(a = 1', ') OR (']) {
    it(`括号不配对的 JQL 被拒绝：${jql}`, async () => {
      const t = tools();
      await assert.rejects(t.run('jira_search', { jql }), /括号/);
      assert.equal(t.sent.length, 0);
    });
  }

  it('引号里的括号不算', async () => {
    const t = tools({ found: ['B2C-1'] });
    await t.run('jira_search', { jql: 'summary ~ "a ) b"' });
    assert.equal(t.sent[0], 'project = B2C AND (summary ~ "a ) b") ORDER BY updated DESC');
  });

  it('Jira 返回了别的项目的任务也不给模型看', async () => {
    const t = tools({ found: ['B2C-1', 'OPS-1', 'B2CX-2'] });
    const out = await t.run('jira_search', { jql: 'assignee = currentUser()' });
    assert.match(out, /B2C-1/);
    assert.doesNotMatch(out, /OPS-1|B2CX-2/);
  });

  it('任务号是 B2C 但 Jira 跳转到别的项目：拒绝', async () => {
    const t = tools({ getKey: 'OPS-9' });
    await assert.rejects(t.run('jira_issue', { key: 'B2C-5' }), /只能查 B2C/);
  });
});

describe('建单', () => {
  it('助手可以提议建单（只是提议）', async () => {
    const action = { type: 'create_issue', issueType: 'Bug', summary: 'Stage 2 needs a manual refresh', description: 'Steps:\n- open stage 2' };
    const t = setup([[use('submit_answer', { answer: '起草好了', actions: [action] })]]);
    const r = await t.assistant.ask({ question: '把这个讨论建成单', history: [{ role: 'user', text: 'Prakhar: should refresh?' }], issueKeys: [], mode: 'ticket' });
    assert.deepEqual(r.actions, [action]);
    assert.match(t.llm.requests[0]!.system, /建单/);
  });

  it('类型只能是 B2C 有的几种', async () => {
    const t = setup([
      [use('submit_answer', { answer: 'x', actions: [{ type: 'create_issue', issueType: 'Epic', summary: 's', description: 'd' }] })],
      [use('submit_answer', { answer: 'x' })],
    ]);
    const r = await t.assistant.ask({ question: 'q', history: [], issueKeys: [] });
    assert.deepEqual(r.actions, []);
  });

  it('同事模式丢掉建单', async () => {
    const t = setup([[use('submit_answer', { answer: 'x', actions: [{ type: 'create_issue', issueType: 'Bug', summary: 's', description: 'd' }] })]]);
    const r = await t.assistant.ask({ question: 'q', history: [], issueKeys: [], mode: 'colleague' });
    assert.deepEqual(r.actions, []);
  });
});

describe('改频道回复草稿（redraft）', () => {
  it('在草稿卡线程里：线程消息标成 Sunny，改好的完整草稿放 slack_reply', async () => {
    const t = setup([[use('submit_answer', { answer: '改成由你来同步和部署', slack_reply: "@Elva Wang I'll sync the latest NYS code myself." })]]);
    const r = await t.assistant.ask({
      question: '原消息：Elva: can Vishal sync the code?\n当前草稿：Vishal will do it.\nSunny 的要求：改成我自己来',
      history: [{ role: 'user', text: '我自己同步' }],
      issueKeys: [],
      mode: 'redraft',
    });
    assert.equal(r.slackReply, "@Elva Wang I'll sync the latest NYS code myself.");
    const prompt = JSON.stringify(t.llm.requests[0]!.messages[0]);
    assert.match(prompt, /Sunny：我自己同步/, '线程里是 Sunny 在说话');
    assert.match(t.llm.requests[0]!.system, /改草稿/);
  });

  it('提示词明确：机器人自己不能发 Slack 消息，不准说「确认后会发」', async () => {
    const t = setup([[use('submit_answer', { answer: 'ok' })]]);
    await t.assistant.ask({ question: 'q', history: [], issueKeys: [] });
    assert.match(t.llm.requests[0]!.system, /不能自己发 Slack 消息/);
  });
});
