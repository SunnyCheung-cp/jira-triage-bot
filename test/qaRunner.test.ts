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
  const run = { caseId: 'QA-1', url: 'u', device: 'desktop' as const, width: 1440, check: { kind: 'page' as const, path: '/', texts: ['x'] } };
  it('在 E2E 目录里跑；用例走临时文件，env 只有 PATH / HOME / QA_RUNS_FILE / QA_SHOTS；每条结果一行', async () => {
    let seen: { cwd: string; env?: Record<string, string>; timeoutMs: number } | undefined;
    const exec: Exec = async (_c, _a, o) => {
      seen = { cwd: o.cwd, timeoutMs: o.timeoutMs, ...(o.env ? { env: o.env } : {}) };
      const { readFileSync } = await import('node:fs');
      assert.equal(JSON.parse(readFileSync(o.env!.QA_RUNS_FILE!, 'utf8'))[0].caseId, 'QA-1');
      return { code: 0, stdout: `[log]\nQA_RESULT ${JSON.stringify({ caseId: 'QA-1', url: 'u', device: 'desktop', ok: true })}\n`, stderr: '', timedOut: false };
    };
    process.env.SLACK_BOT_TOKEN = 'xoxb-secret';
    const r = await runQa(exec, '/ws/e2e', [run], '/data/qa');
    assert.equal(r?.results[0]?.ok, true);
    assert.equal(r?.timedOut, false);
    assert.equal(seen!.cwd, '/ws/e2e');
    assert.deepEqual(Object.keys(seen!.env!).sort(), ['HOME', 'PATH', 'QA_RUNS_FILE', 'QA_SHOTS']);
    assert.ok(!JSON.stringify(seen!.env).includes('xoxb'));
  });
  it('超时：保留已经跑完的结果，并标出超时；超时按用例数放宽', async () => {
    let timeout = 0;
    const exec: Exec = async (_c, _a, o) => {
      timeout = o.timeoutMs;
      return { code: 1, stdout: `QA_RESULT ${JSON.stringify({ caseId: 'QA-1', url: 'u', device: 'desktop', ok: true })}\n`, stderr: '', timedOut: true };
    };
    const r = await runQa(exec, '/ws/e2e', Array.from({ length: 40 }, () => run), '/d');
    assert.equal(r?.results.length, 1);
    assert.equal(r?.timedOut, true);
    assert.ok(timeout >= 40 * 60_000);
  });
  it('一条结果都没有、也没超时：返回 undefined（脚本跑不起来）', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: 'boom', timedOut: false });
    assert.equal(await runQa(exec, '/ws/e2e', [run], '/d'), undefined);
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
