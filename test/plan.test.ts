import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planReasons } from '../src/fix/plan.js';
import type { TriageSummary } from '../src/types.js';

const base: TriageSummary = {
  issueKey: 'B2C-1', title: 't', issueType: 'Bug', priority: 'P2', status: 'Backlog', trigger: 'x',
  symptom: 's', rootCause: 'r', fixPlan: 'f', impact: 'i', recommendation: 'fix', recommendationReason: 'w',
  effort: 'S', risk: '低', confidence: '高', affectedRepos: ['pathfinder-web'], openQuestions: [],
  fixOptions: [{ title: 'A', approach: 'a', files: ['pathfinder-web/src/a.ts'], tradeoffs: '', recommended: true }],
  sensitive: false,
};

describe('planReasons', () => {
  it('只有一种明显的修法、S、低风险、单仓库、不碰敏感区：直接修', () => {
    assert.deepEqual(planReasons(base), []);
    assert.deepEqual(planReasons({ ...base, fixOptions: undefined, sensitive: undefined }), [], '旧的分析结果没有这两个字段');
  });

  it('任一条成立就先发方案卡，并说明原因', () => {
    const two = [...base.fixOptions!, { title: 'B', approach: 'b', files: [], tradeoffs: '', recommended: false }];
    assert.deepEqual(planReasons({ ...base, fixOptions: two }), ['有 2 种修法']);
    assert.deepEqual(planReasons({ ...base, effort: 'M' }), ['工作量 M']);
    assert.deepEqual(planReasons({ ...base, risk: '中' }), ['风险中']);
    assert.deepEqual(planReasons({ ...base, affectedRepos: ['pathfinder-web', 'career-takes-web'] }), ['跨仓库']);
    assert.deepEqual(planReasons({ ...base, sensitive: true }), ['碰到付费墙 / 登录 / 埋点 / 共享配置']);
    assert.equal(planReasons({ ...base, effort: 'L', risk: '高', sensitive: true }).length, 3);
  });
});
