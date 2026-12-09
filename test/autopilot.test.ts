import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createJudge } from '../src/autopilot/judge.js';
import { appendLog, decideAction, repliesToday, type JudgePlan } from '../src/autopilot/policy.js';
import { JiraClient } from '../src/jira/client.js';
import { ALICE, FakeJira } from './fakeJira.js';
import { ScriptedLlm, use } from './scriptedLlm.js';
import { isDueAt } from '../src/digest/schedule.js';
import { Store } from '../src/store.js';

const plan = (x: Partial<JudgePlan>): JudgePlan => ({ kind: 'reply', confidence: '高', commitment: false, summary: 's', reply: 'r', ...x });
const ctx = { enabled: true, repliesToday: 0, project: 'B2C' };
const sh = (iso: string) => new Date(`${iso}+08:00`);

describe('decideAction', () => {
  it('高把握、不表态的回复和修复直接做', () => {
    assert.equal(decideAction(plan({}), ctx).action, 'reply');
    assert.equal(decideAction(plan({ kind: 'fix' }), ctx).action, 'fix');
    assert.equal(decideAction(plan({ kind: 'fyi' }), ctx).action, 'fyi');
    assert.equal(decideAction(plan({ kind: 'ask', question: 'q', options: [] }), ctx).action, 'ask');
  });

  it('表态、把握不高、暂停、超次数、非 B2C 都转成问你', () => {
    assert.match(decideAction(plan({ commitment: true }), ctx).why ?? '', /表态/);
    assert.equal(decideAction(plan({ commitment: true }), ctx).action, 'ask');
    assert.equal(decideAction(plan({ confidence: '中' }), ctx).action, 'ask');
    assert.equal(decideAction(plan({ kind: 'fix', confidence: '低' }), ctx).action, 'ask');
    assert.equal(decideAction(plan({}), { ...ctx, enabled: false }).action, 'ask');
    assert.equal(decideAction(plan({ kind: 'fix' }), { ...ctx, enabled: false }).action, 'ask');
    assert.equal(decideAction(plan({}), { ...ctx, repliesToday: 2 }).action, 'ask');
    assert.equal(decideAction(plan({}), { ...ctx, project: 'OPS' }).action, 'ask');
    assert.equal(decideAction(plan({ kind: 'fyi' }), { ...ctx, enabled: false }).action, 'fyi', '知会不受暂停影响');
  });

  it('回复类没有回复内容时转成问你', () => {
    assert.equal(decideAction(plan({ reply: undefined }), ctx).action, 'ask');
  });
});

describe('autopilot log', () => {
  it('记录并统计今天的自动回复，最多保留 500 条', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'ap-')), 'state.json'));
    const now = sh('2026-12-09T15:00:00');
    appendLog(store, { at: sh('2026-12-08T15:00:00').toISOString(), key: 'B2C-1', title: 't', kind: 'reply', text: 'old' });
    appendLog(store, { at: now.toISOString(), key: 'B2C-1', title: 't', kind: 'reply', text: 'a' });
    appendLog(store, { at: now.toISOString(), key: 'B2C-1', title: 't', kind: 'fyi', text: 'b' });
    appendLog(store, { at: now.toISOString(), key: 'B2C-2', title: 't', kind: 'reply', text: 'c' });
    assert.equal(repliesToday(store.get(), 'B2C-1', now), 1);
    for (let i = 0; i < 600; i++) appendLog(store, { at: now.toISOString(), key: 'X', title: 't', kind: 'fyi', text: String(i) });
    assert.equal(store.get().autopilotLog?.length, 500);
  });
});

describe('isDueAt', () => {
  it('工作日到点且今天没发', () => {
    assert.equal(isDueAt(sh('2026-12-09T11:59:00'), 12, undefined), false);
    assert.equal(isDueAt(sh('2026-12-09T12:00:00'), 12, undefined), true);
    assert.equal(isDueAt(sh('2026-12-09T19:00:00'), 18, '2026-12-09'), false);
    assert.equal(isDueAt(sh('2026-12-12T13:00:00'), 12, undefined), false);
  });
});

describe('createJudge', () => {
  async function setup(script: ReturnType<typeof use>[][]) {
    const dir = mkdtempSync(join(tmpdir(), 'judge-'));
    const store = new Store(join(dir, 'state.json'));
    const fake = new FakeJira();
    fake.addIssue('B2C-1', { summary: 'Promo id missing' });
    fake.comment('B2C-1', ALICE, 'Is this expected?');
    const jira = new JiraClient({ baseUrl: 'https://j', email: 'a', apiToken: 't', fetchImpl: fake.fetch });
    const llm = new ScriptedLlm(script);
    const judge = createJudge({ llm, model: 'm', jira, store, workspaceDir: dir, boardText: async () => 'board', replySkill: async () => '---\nname: x\n---\nUse @Full Name.' });
    const issue = await jira.getIssue('B2C-1');
    const e = { issue, url: 'https://j/browse/B2C-1', changes: [{ kind: 'comment' as const, by: 'Alice', at: 'x', detail: '新评论', text: 'Is this expected?' }], source: 'poll' as const };
    return { llm, judge, e };
  }

  it('读任务后给出处理方案，提示词里有这次变化和回复规范', async () => {
    const t = await setup([
      [use('jira_issue', { key: 'B2C-1' })],
      [use('submit_plan', { kind: 'reply', confidence: '高', commitment: false, summary: 'Alice 问是否预期，按设计如此', reply: '@Alice yes, expected.' })],
    ]);
    const p = await t.judge(t.e);
    assert.equal(p.kind, 'reply');
    assert.equal(p.reply, '@Alice yes, expected.');
    const req = t.llm.requests[0]!;
    assert.match(JSON.stringify(req.messages[0]), /Is this expected\?/);
    assert.match(req.system, /Use @Full Name\./);
    for (const n of req.tools.map((x) => x.name)) assert.doesNotMatch(n, /write|edit|comment|transition|send|delete/);
  });

  it('问你时必须有问题和选项', async () => {
    const t = await setup([
      [use('submit_plan', { kind: 'ask', confidence: '中', commitment: true, summary: 's' })],
      [use('submit_plan', { kind: 'ask', confidence: '中', commitment: true, summary: 's', question: 'Q?', options: [{ label: '先不做', action: 'defer' }] })],
    ]);
    const p = await t.judge(t.e);
    assert.equal(p.question, 'Q?');
    assert.match(JSON.stringify(t.llm.requests[1]!.messages.at(-1)), /格式有误/);
  });
});
