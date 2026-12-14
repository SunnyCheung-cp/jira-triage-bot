import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Exec } from '../src/fix/exec.js';
import { parseQaDoc } from '../src/qa/cases.js';
import { caseResults, qaSummary, runQa, type QaRunResult } from '../src/qa/runner.js';

const DOC = `## QA cases
| ID | Ticket | Case | Steps | Expected | Stage | Device | Check | Result |
|---|---|---|---|---|---|---|---|---|
| QA-1 | B2C-1 | Strip | Open | ok | 2,3 | desktop | auto:page /pricing "Sale" | |
| QA-2 | B2C-2 | Price | Open | ok | 2 | phone | manual | |
| QA-3 | B2C-3 | Event | Open | ok | - | desktop | auto:event / CT_Home_View promotion_id | |
`;
const { cases } = parseQaDoc(DOC);

describe('runQa', () => {
  it('在 E2E 目录里跑，只给 PATH / HOME / QA_RUNS / QA_SHOTS；读最后一行 JSON', async () => {
    let seen: { cwd: string; env?: Record<string, string> } | undefined;
    const exec: Exec = async (_c, _a, o) => {
      seen = { cwd: o.cwd, ...(o.env ? { env: o.env } : {}) };
      return { code: 0, stdout: `[log]\n${JSON.stringify([{ caseId: 'QA-1', url: 'u', device: 'desktop', ok: true }])}\n`, stderr: '', timedOut: false };
    };
    process.env.SLACK_BOT_TOKEN = 'xoxb-secret';
    const r = await runQa(exec, '/ws/e2e', [{ caseId: 'QA-1', url: 'u', device: 'desktop', width: 1440, check: { kind: 'page', path: '/', texts: ['x'] } }], '/data/qa');
    assert.equal(r?.[0]?.ok, true);
    assert.equal(seen!.cwd, '/ws/e2e');
    assert.deepEqual(Object.keys(seen!.env!).sort(), ['HOME', 'PATH', 'QA_RUNS', 'QA_SHOTS']);
    assert.ok(!JSON.stringify(seen!.env).includes('xoxb'));
  });
  it('脚本跑不起来返回 undefined', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: 'boom', timedOut: false });
    assert.equal(await runQa(exec, '/ws/e2e', [], '/d'), undefined);
  });
});

describe('caseResults / qaSummary', () => {
  const runs: QaRunResult[] = [
    { caseId: 'QA-1', url: 'https://s/pricing?promo_stage=2', stage: 2, device: 'desktop', ok: true },
    { caseId: 'QA-1', url: 'https://s/pricing?promo_stage=3', stage: 3, device: 'desktop', ok: false, reason: '没找到 "Sale"' },
    { caseId: 'QA-3', url: 'https://s/', device: 'desktop', ok: true },
  ];
  it('一条用例所有组合都过才算过；失败写第一个原因和组合；手动用例不填', () => {
    const r = caseResults(cases, runs, 'staging-ct-v2026-12-15', '12-15');
    assert.deepEqual(r, { 'QA-1': '❌ 12-15 stage 3 desktop：没找到 "Sale"', 'QA-3': '✅ 12-15 staging-ct-v2026-12-15' });
  });
  it('摘要：通过 N / M，列出失败的用例和单号', () => {
    const t = qaSummary(cases, caseResults(cases, runs, 'tag', '12-15'));
    assert.match(t, /🧾 \*QA 用例\*：自动 1 \/ 2 通过/);
    assert.match(t, /❌ QA-1（B2C-1）Strip：stage 3 desktop：没找到 "Sale"/);
    assert.match(t, /手动 1 条等 QA/);
  });
});
