import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expandRuns, parseQaDoc, writeResults } from '../src/qa/cases.js';

const DOC = `# New Year Sale

Release: B2C-4971

## Behaviour
- whatever | with a pipe

## QA cases

| ID | Ticket | Case | Steps | Expected | Stage | Device | Check | Result |
|----|--------|------|-------|----------|-------|--------|-------|--------|
| QA-1 | B2C-5102 | Pricing strip | Open /pricing | "New Year Sale" visible | 2,3 | desktop,phone | auto:page /pricing "New Year Sale" "Ends in" | |
| QA-2 | B2C-5031 | Paywall price | Open from Payment History | plan_price_usd=19.99 | 2 | phone | manual | ✅ QA 12-12 |
| QA-3 | B2C-5033 | Home promotion id | Open / | has promotion_id | 2,3 | desktop | auto:event / CT_Home_View promotion_id home_page_version=nys | |
| QA-4 | B2C-5104 | A \\| B copy | Open /?x=1 | "A \\| B" shown | - | desktop | auto:page /?x=1 "A \\| B" | |
| QA-5 | B2C-5105 | Broken | x | y | 9 | tablet | auto:nope | |

## Open questions
- none
`;

describe('parseQaDoc', () => {
  it('读出 Release 和用例；三种 Check；转义的 |；坏格式进 errors', () => {
    const d = parseQaDoc(DOC);
    assert.equal(d.release, 'B2C-4971');
    assert.deepEqual(d.cases.map((c) => c.id), ['QA-1', 'QA-2', 'QA-3', 'QA-4']);
    assert.deepEqual(d.cases[0]!.check, { kind: 'page', path: '/pricing', texts: ['New Year Sale', 'Ends in'] });
    assert.deepEqual(d.cases[0]!.stages, [2, 3]);
    assert.deepEqual(d.cases[0]!.devices, ['desktop', 'phone']);
    assert.deepEqual(d.cases[1]!.check, { kind: 'manual' });
    assert.equal(d.cases[1]!.result, '✅ QA 12-12');
    assert.deepEqual(d.cases[2]!.check, { kind: 'event', path: '/', event: 'CT_Home_View', params: [{ name: 'promotion_id' }, { name: 'home_page_version', value: 'nys' }] });
    assert.equal(d.cases[3]!.title, 'A | B copy');
    assert.deepEqual(d.cases[3]!.check, { kind: 'page', path: '/?x=1', texts: ['A | B'] });
    assert.deepEqual(d.cases[3]!.stages, []);
    assert.equal(d.errors.length, 1);
    assert.match(d.errors[0]!, /QA-5/);
  });

  it('没有 QA cases 一节', () => {
    const d = parseQaDoc('# X\nRelease: B2C-1\n');
    assert.deepEqual(d.cases, []);
    assert.equal(d.release, 'B2C-1');
  });
});

describe('expandRuns', () => {
  it('每个阶段 × 设备一次；阶段 - 不加参数；路径带 ? 用 &', () => {
    const d = parseQaDoc(DOC);
    const r1 = expandRuns(d.cases[0]!);
    assert.deepEqual(r1.map((r) => [r.url, r.width]), [
      ['https://staging.careertakes.ai/pricing?promo_stage=2', 1440],
      ['https://staging.careertakes.ai/pricing?promo_stage=2', 390],
      ['https://staging.careertakes.ai/pricing?promo_stage=3', 1440],
      ['https://staging.careertakes.ai/pricing?promo_stage=3', 390],
    ]);
    assert.deepEqual(expandRuns(d.cases[3]!).map((r) => r.url), ['https://staging.careertakes.ai/?x=1']);
    assert.deepEqual(expandRuns(d.cases[1]!), [], '手动用例不跑');
  });
});

describe('writeResults', () => {
  it('只改对应行的 Result 格子，其它内容逐字节不变；删掉的 ID 进 missing', () => {
    const { md, missing } = writeResults(DOC, { 'QA-1': '✅ 12-15 staging-ct-v2026-12-15', 'QA-4': '❌ 12-15 缺 "A | B"', 'QA-9': '✅' });
    assert.deepEqual(missing, ['QA-9']);
    const lines = md.split('\n');
    const orig = DOC.split('\n');
    assert.equal(lines.length, orig.length);
    const changed = lines.map((l, i) => (l === orig[i] ? -1 : i)).filter((i) => i >= 0);
    assert.equal(changed.length, 2);
    assert.match(md, /\| auto:page \/pricing "New Year Sale" "Ends in" \| ✅ 12-15 staging-ct-v2026-12-15 \|/);
    assert.match(md, /❌ 12-15 缺 "A \\\\| B" \|$/m, '结果里的 | 要转义');
    assert.equal(parseQaDoc(md).cases[3]!.result, '❌ 12-15 缺 "A | B"');
  });
});

describe('qaProgress / casesForComment', () => {
  it('统计通过率；列出没有用例的子单', async () => {
    const { qaProgress } = await import('../src/qa/cases.js');
    const d = parseQaDoc(DOC);
    const p = qaProgress(d.cases, ['B2C-5102', 'B2C-5031', 'B2C-5033', 'B2C-5104', 'B2C-6000']);
    assert.deepEqual({ ...p, without: p.without }, { autoPass: 0, auto: 3, manualPass: 1, manual: 1, failed: [], without: ['B2C-6000'] });
  });
  it('「请验证」评论里的用例（英文，带直达链接）', async () => {
    const { casesForComment } = await import('../src/qa/cases.js');
    const d = parseQaDoc(DOC);
    const t = casesForComment(d.cases.filter((c) => c.ticket === 'B2C-5102'));
    assert.equal(t, 'Test cases:\n- QA-1 Pricing strip — Expected: "New Year Sale" visible (stage 2,3 · desktop,phone) https://staging.careertakes.ai/pricing?promo_stage=2');
    assert.equal(casesForComment([]), '');
  });
});

describe('findReleaseDoc', () => {
  it('在 docs/releases（含子目录）里找开头写着 Release: KEY 的文档', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { findReleaseDoc } = await import('../src/qa/doc.js');
    const ws = mkdtempSync(join(tmpdir(), 'rel-'));
    mkdirSync(join(ws, 'docs', 'releases', 'B2C-4904'), { recursive: true });
    writeFileSync(join(ws, 'docs', 'releases', 'other.md'), '# Other\nRelease: B2C-1\n');
    writeFileSync(join(ws, 'docs', 'releases', 'B2C-4904', 'nys.md'), '# NYS\n\nRelease: B2C-4971\n');
    writeFileSync(join(ws, 'docs', 'releases', 'notes.txt'), 'Release: B2C-4971');
    const d = await findReleaseDoc(ws, 'B2C-4971');
    assert.equal(d?.path, join(ws, 'docs', 'releases', 'B2C-4904', 'nys.md'));
    assert.equal(await findReleaseDoc(ws, 'B2C-999'), undefined);
  });
});
