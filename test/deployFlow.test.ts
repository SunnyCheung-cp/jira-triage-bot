import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RepoStatus } from '../src/deploy/deploy.js';
import { createDeployFlow } from '../src/deploy/flow.js';
import type { EnvResult } from '../src/deploy/run.js';
import { Store } from '../src/store.js';

const repo = { repo: 'pathfinder-web', slug: 'o/pathfinder-web', branch: 'release/x', prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, paths: ['/career/'] };
const status = (devPending: number, stgPending: number): RepoStatus => ({
  repo,
  head: 'abc1234',
  env: {
    dev: { tag: 'dev-ct-v2026-12-09', pending: Array.from({ length: devPending }, (_, i) => ({ sha: `d${i}`, message: `fix: d [B2C-${i + 1}]` })) },
    staging: { tag: 'staging-ct-v2026-12-09', pending: Array.from({ length: stgPending }, (_, i) => ({ sha: `s${i}`, message: `fix: s [B2C-${i + 1}]` })) },
  },
});

function setup(o: { status?: RepoStatus; problems?: string[]; results?: Partial<Record<'dev' | 'staging', EnvResult[]>> } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'dep-')), 'state.json'));
  const events: string[] = [];
  const deployed: string[] = [];
  const res = { dev: [...(o.results?.dev ?? [])], staging: [...(o.results?.staging ?? [])] };
  let n = 0;
  const transitions: string[] = [];
  const flow = createDeployFlow({
    store,
    repos: () => [repo],
    status: async () => o.status ?? status(1, 2),
    precheck: async () => ({ problems: o.problems ?? [], notes: ['note'], errors: { 'pathfinder-web': 198 } }),
    deployEnv: async (env) => {
      deployed.push(env);
      return res[env].shift() ?? { ok: true, tags: [{ repo: 'pathfinder-web', tag: `${env}-tag` }] };
    },
    explain: async () => '缺少环境变量',
    ui: {
      card: async (text) => {
        events.push(`card ${text}`);
        return { channel: 'D', ts: `c${++n}` };
      },
      block: async (_t, text) => {
        events.push(`block ${text}`);
        return { channel: 'D', ts: `b${++n}` };
      },
      say: async (_t, text) => void events.push(`say ${text}`),
    },
    jira: {
      getIssue: async (key) => ({ id: key, key, fields: { summary: `${key} t`, created: 'x', updated: 'x', status: { name: key === 'B2C-2' ? 'In STG' : 'In Progress', statusCategory: { key: 'indeterminate' } } } }),
      transitionTo: async (key) => {
        transitions.push(key);
        return 'moved';
      },
      issueUrl: (k) => `https://j/${k}`,
    },
    log: () => undefined,
    date: () => '2026-12-10',
  });
  const runId = () => Object.keys(store.get().deploy?.runs ?? {})[0]!;
  return { flow, store, events, deployed, transitions, runId };
}

describe('createDeployFlow', () => {
  it('有没部署的提交才问；同一个分支头只问一次（除非你私信「部署」）', async () => {
    const t = setup();
    assert.equal(await t.flow.ask(false), undefined);
    assert.equal(await t.flow.ask(false), undefined);
    assert.equal(t.events.filter((e) => e.startsWith('card')).length, 1);
    await t.flow.ask(true);
    assert.equal(t.events.filter((e) => e.startsWith('card')).length, 2);
    const fresh = setup({ status: status(0, 0) });
    assert.match((await fresh.flow.ask(true))!, /都是最新的/);
  });

  it('dev + staging：依次部署，最后列出还没到 In STG 的单，点了才改', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.flow.act(t.runId(), 'both');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev', 'staging']);
    assert.ok(t.events.some((e) => e.startsWith('block ✅ staging')));
    assert.deepEqual(t.transitions, [], '没点之前不改状态');
    const r = await t.flow.act(t.runId(), 'markStg');
    assert.deepEqual(t.transitions, ['B2C-1'], 'B2C-2 已经是 In STG');
    assert.match(r, /1 个改成 In STG/);
    assert.equal(t.store.get().deploy?.errors?.['pathfinder-web'], 198, '记下这次的 typecheck 错误数');
  });

  it('只发 dev：部署完问要不要推到 staging', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.flow.act(t.runId(), 'dev');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev']);
    assert.ok(t.events.includes('block ✅ dev 部署好了'), '问要不要推到 staging');
    await t.flow.act(t.runId(), 'promote');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev', 'staging']);
  });

  it('预检有问题：停下来问你；点继续才部署', async () => {
    const t = setup({ problems: ['typecheck 198 → 199'] });
    await t.flow.ask(true);
    await t.flow.act(t.runId(), 'both');
    await t.flow.idle();
    assert.deepEqual(t.deployed, []);
    assert.ok(t.events.some((e) => e.includes('预检有问题')));
    await t.flow.act(t.runId(), 'go');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev'], 'staging 也预检一次（env 不一样），有问题再问');
    assert.equal(t.events.filter((e) => e.includes('预检有问题')).length, 2);
    await t.flow.act(t.runId(), 'go');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev', 'staging']);
  });

  it('失败：失败卡带 AI 解释；重试从失败的环境接着来', async () => {
    const t = setup({ results: { staging: [{ ok: false, repo: 'pathfinder-web', tag: 'staging-tag', stage: 'ci', reason: 'CircleCI 部署失败', log: 'ERR' }] } });
    await t.flow.ask(true);
    await t.flow.act(t.runId(), 'both');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev', 'staging']);
    assert.ok(t.events.some((e) => e.includes('staging 部署没成功')));
    await t.flow.act(t.runId(), 'retry');
    await t.flow.idle();
    assert.deepEqual(t.deployed, ['dev', 'staging', 'staging']);
  });

  it('同时只跑一个部署；停止后按钮不再起作用', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.flow.act(t.runId(), 'skip');
    assert.match(await t.flow.act(t.runId(), 'both'), /已经结束/);
  });
});
