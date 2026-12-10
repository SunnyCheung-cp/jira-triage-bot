import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { blockingFindings, formatFindings, reviewChanges, reviewSection } from '../src/fix/review.js';
import type { TriageSummary } from '../src/types.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

const triage = { issueKey: 'B2C-1', title: 'X shows late', rootCause: 'shared delay', fixPlan: 'mobile only', symptom: 's' } as TriageSummary;

describe('reviewChanges', () => {
  it('把 diff、分析、选定方案和团队清单交给审查员；只给只读工具', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rv-'));
    writeFileSync(join(root, 'a.ts'), 'x');
    const llm = new ScriptedLlm([
      [use('read_file', { path: 'a.ts' })],
      [use('submit_review', { summary: 'One real issue.', findings: [{ severity: 'Important', file: 'pathfinder-web/src/a.ts:3', issue: 'desktop also changes', fix: 'guard with isMobile' }, { severity: 'Minor', issue: 'naming' }] })],
    ]);
    const r = await reviewChanges({
      llm,
      model: 'sonnet',
      root,
      diff: 'DIFF-BODY',
      triage,
      plan: { title: 'Mobile only', approach: 'sheet only', files: [], tradeoffs: '', recommended: true },
      checklist: 'TEAM-CHECKLIST',
    });
    assert.equal(r.findings.length, 2);
    assert.equal(r.summary, 'One real issue.');
    const prompt = JSON.stringify(llm.requests[0]!.messages[0]);
    for (const s of ['DIFF-BODY', 'shared delay', 'Mobile only', 'TEAM-CHECKLIST']) assert.match(prompt, new RegExp(s));
    const names = llm.requests[0]!.tools.map((t) => t.name);
    assert.ok(names.includes('read_file'));
    for (const n of names) assert.doesNotMatch(n, /write|edit|run_checks/, n);
  });
});

describe('blockingFindings / formatFindings / reviewSection', () => {
  const findings = [
    { severity: 'Critical' as const, file: 'a.ts:1', issue: 'crash', fix: 'null check' },
    { severity: 'Minor' as const, issue: 'naming' },
    { severity: 'Important' as const, issue: 'desktop changes' },
  ];
  it('只有 Critical / Important 交回去改', () => {
    assert.deepEqual(blockingFindings(findings).map((f) => f.issue), ['crash', 'desktop changes']);
    assert.equal(formatFindings(blockingFindings(findings)), '- [Critical] a.ts:1 crash → null check\n- [Important] desktop changes');
  });
  it('PR 描述里的 AI review 一节（英文）', () => {
    assert.equal(reviewSection({ rounds: 2, fixed: 2, minor: ['naming'] }), '## AI review\n- 2 rounds; 2 findings fixed before this PR\n- Minor, not changed: naming');
    assert.equal(reviewSection({ rounds: 1, fixed: 0, minor: [] }), '## AI review\n- Passed on the first round');
  });
});
