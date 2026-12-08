import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createReplyDrafter, defaultReplyKind } from '../src/reply/draft.js';
import type { TriageSummary } from '../src/types.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

export const SUMMARY: TriageSummary = {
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
    assert.equal(text, '## Root cause\nA\n\n## After the fix\nB\n\n## QA suggestions\n- C1\n- C2');
    const req = llm.requests[0]!;
    assert.match(req.system, /English/);
    const prompt = JSON.stringify(req.messages[0]);
    assert.match(prompt, /REPORT-BODY/);
    assert.match(prompt, /kind: fix/);
    assert.deepEqual(req.tools.map((t) => t.name), ['submit_reply']);
  });

  it('no_fix 草稿一段', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { reason: 'R' })]]);
    const text = await createReplyDrafter({ llm, model: 'm' })({ summary: SUMMARY, report: '', kind: 'no_fix' });
    assert.equal(text, "## Why this doesn't need a fix\nR");
  });

  it('缺字段时报错', async () => {
    const llm = new ScriptedLlm([[use('submit_reply', { root_cause: 'A' })], [use('submit_reply', { root_cause: 'A' })]]);
    await assert.rejects(createReplyDrafter({ llm, model: 'm' })({ summary: SUMMARY, report: '', kind: 'fix' }));
    assert.match(JSON.stringify(llm.requests[1]!.messages.at(-1)), /格式有误/);
  });
});
