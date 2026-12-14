import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RepoStatus } from '../src/deploy/deploy.js';
import { checklistReminderDue, renderChecklist, runChecklist } from '../src/release/checklist.js';
import type { State } from '../src/store.js';

const repo = (name: string) => ({ repo: name, slug: `o/${name}`, branch: 'release/x', prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, ci: { dev: 'a', staging: 'b' }, paths: ['/'] });
const status = (name: string, stagingPending: number): RepoStatus => ({
  repo: repo(name),
  head: 'h',
  env: { dev: { pending: [], changed: false }, staging: { tag: 't', pending: Array.from({ length: stagingPending }, () => ({ sha: 's', message: 'm' })), changed: true } },
});
const child = (key: string, status: string) => ({ id: key, key, fields: { summary: `${key} t`, created: 'x', updated: 'x', status: { name: status, statusCategory: { key: status === 'Closed' ? 'done' : 'indeterminate' } } } });
const PROD = 'VITE_NEW_YEAR_SALE_START_DATE=2027-01-04T00:00:00-08:00\nVITE_NEW_YEAR_SALE_END_DATE=2027-02-02T23:59:59-08:00\nVITE_NEW_YEAR_SALE_PROMO_CODE=NYS2027\nVITE_PROMOTION_ID=ct_nys_2027';
const STG_TEST = PROD.replace('2027-01-04T00:00:00-08:00', '2026-12-04T18:00:00-08:00');

function deps(o: { stagingPending?: number; env?: Partial<Record<string, string | undefined>>; children?: ReturnType<typeof child>[]; openPrs?: number; state?: Partial<State> } = {}) {
  const env: Record<string, string | undefined> = { 'staging:career-takes-web': PROD, 'staging:pathfinder-web': PROD, 'prod:career-takes-web': PROD, 'prod:pathfinder-web': PROD, ...o.env };
  return {
    status: async () => [status('career-takes-web', 0), status('pathfinder-web', o.stagingPending ?? 0)],
    readEnv: async (e: 'staging' | 'prod', r: string) => env[`${e}:${r}`],
    children: async () => o.children ?? [child('B2C-1', 'QA PASSED'), child('B2C-2', 'Closed')],
    openPrs: async () => (o.openPrs ? [{ repo: 'pathfinder-web', prs: Array.from({ length: o.openPrs }, (_, i) => ({ number: i + 1, title: 't', url: `u${i}` })) }] : []),
    state: () => ({ issues: {}, ...o.state }) as State,
  };
}

describe('runChecklist', () => {
  it('都准备好了：每项都是 ✅', async () => {
    const items = await runChecklist(deps());
    assert.deepEqual(items.filter((i) => i.state !== 'ok').map((i) => i.label), ['生产部署']);
  });

  it('staging 还是测试日期、两个仓库生产 env 不一致、有单没过 QA、有没合并的 PR、staging 落后', async () => {
    const items = await runChecklist(
      deps({
        stagingPending: 2,
        env: { 'staging:pathfinder-web': STG_TEST, 'prod:pathfinder-web': PROD.replace('NYS2027', 'NYS2026') },
        children: [child('B2C-1', 'In STG'), child('B2C-2', 'QA PASSED')],
        openPrs: 1,
        state: { issues: { 'B2C-9': { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['pathfinder-web'], prUrls: ['https://github.com/o/r/pull/9'], at: 'a' } } } },
      }),
    );
    const bad = Object.fromEntries(items.filter((i) => i.state === 'bad').map((i) => [i.label, i.detail ?? '']));
    assert.match(bad['staging 已部署最新代码']!, /pathfinder-web 落后 2 个提交/);
    assert.match(bad['生产 env 两个仓库一致']!, /VITE_NEW_YEAR_SALE_PROMO_CODE/);
    assert.match(bad['staging 改回生产的大促时间']!, /pathfinder-web.*VITE_NEW_YEAR_SALE_START_DATE/);
    assert.match(bad['release 子单都过了 QA']!, /B2C-1（In STG）/);
    assert.match(bad['没有没合并的 PR']!, /pathfinder-web 1 个/);
    assert.match(bad['机器人的修复 PR 都合并了']!, /B2C-9/);
  });

  it('读不到 S3（没有 AWS 凭证）：env 两项标成没检查，不算失败', async () => {
    const items = await runChecklist(deps({ env: { 'prod:career-takes-web': undefined } }));
    const skip = items.filter((i) => i.state === 'skip').map((i) => i.label);
    assert.ok(skip.includes('生产 env 两个仓库一致'));
  });
});

describe('renderChecklist', () => {
  it('列出每一项，生产部署只是提醒（永远手动）', () => {
    const t = renderChecklist({ key: 'B2C-4971' }, '2027-01-04', [
      { label: 'staging 已部署最新代码', state: 'ok' },
      { label: 'release 子单都过了 QA', state: 'bad', detail: 'B2C-1（In STG）' },
      { label: '生产 env 两个仓库一致', state: 'skip', detail: '读不到 S3' },
      { label: '生产部署', state: 'info', detail: '手动打 prod-ct-v 的 tag' },
    ], new Date('2026-12-31T02:00:00Z'));
    assert.match(t, /📋 \*B2C-4971 上线检查\* · 2027-01-04 上线（还有 4 天）/);
    assert.match(t, /✅ staging 已部署最新代码/);
    assert.match(t, /❌ release 子单都过了 QA：B2C-1（In STG）/);
    assert.match(t, /⚪ 生产 env 两个仓库一致：读不到 S3/);
    assert.match(t, /ℹ️ 生产部署：手动/);
    assert.match(t, /还有 1 项没准备好/);
  });
});

describe('checklistReminderDue', () => {
  it('上线前 7、3、1 天的 10:00 各提醒一次（醒来补上）', () => {
    const at = (iso: string) => new Date(iso);
    assert.equal(checklistReminderDue('2027-01-04', at('2026-12-28T02:30:00Z'), []), '7');
    assert.equal(checklistReminderDue('2027-01-04', at('2026-12-28T02:30:00Z'), ['7']), undefined);
    assert.equal(checklistReminderDue('2027-01-04', at('2026-12-28T01:00:00Z'), []), undefined, '10:00 之前不发');
    assert.equal(checklistReminderDue('2027-01-04', at('2027-01-02T03:00:00Z'), ['7']), '3', '错过了就补最近的那次');
    assert.equal(checklistReminderDue('2027-01-04', at('2027-01-03T03:00:00Z'), ['7', '3']), '1');
    assert.equal(checklistReminderDue('2027-01-04', at('2027-01-05T03:00:00Z'), []), undefined, '上线之后不提醒');
  });
});

describe('上线检查：QA 用例', () => {
  it('有失败或没跑的、或有子单没有用例：❌；都过了：✅；没有文档：❌', async () => {
    const base = deps();
    const withQa = (qa: Awaited<ReturnType<NonNullable<Parameters<typeof runChecklist>[0]['qa']>>>) => ({ ...base, qa: async () => qa });
    const find = async (d: Parameters<typeof runChecklist>[0]) => (await runChecklist(d)).find((i) => i.label === 'QA 用例都通过了')!;
    assert.equal((await find(withQa({ autoPass: 2, auto: 2, manualPass: 1, manual: 1, failed: [], without: [], invalid: [] }))).state, 'ok');
    const invalid = await find(withQa({ autoPass: 2, auto: 2, manualPass: 1, manual: 1, failed: [], without: [], invalid: ['QA-7'] }));
    assert.equal(invalid.state, 'bad', '格式不对的用例不能让这一项变成 ✅');
    assert.match(invalid.detail!, /QA-7 格式不对/);
    const jiraDown = await find({ ...base, qa: async () => { throw new Error('Jira 503'); } });
    assert.equal(jiraDown.state, 'skip');
    assert.match(jiraDown.detail!, /Jira 503/);
    const bad = await find(withQa({ autoPass: 1, auto: 2, manualPass: 0, manual: 1, failed: ['QA-2'], without: ['B2C-9'], invalid: [] }));
    assert.equal(bad.state, 'bad');
    assert.match(bad.detail!, /自动 1 \/ 2 · 手动 0 \/ 1/);
    assert.match(bad.detail!, /QA-2 没过/);
    assert.match(bad.detail!, /B2C-9 没有用例/);
    assert.equal((await find(withQa(undefined))).state, 'bad');
    assert.match((await find(withQa(undefined))).detail!, /docs\/releases/);
    assert.equal((await runChecklist(base)).some((i) => i.label === 'QA 用例都通过了'), false, '没接 QA 时不显示这一项');
  });
});
