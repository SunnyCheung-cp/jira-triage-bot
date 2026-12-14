import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DeployEnv, RepoStatus } from '../src/deploy/deploy.js';
import { createDeployFlow } from '../src/deploy/flow.js';
import type { DeployTarget, EnvResult } from '../src/deploy/run.js';
import { Store } from '../src/store.js';

const repo = {
  repo: 'pathfinder-web',
  slug: 'o/pathfinder-web',
  branch: 'release/x',
  prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' },
  ci: { dev: 'ci/circleci: build-dev-ct', staging: 'ci/circleci: build-staging-ct' },
  paths: ['/career/'],
};

interface Opts {
  problems?: string[];
  results?: Partial<Record<DeployEnv, EnvResult[]>>;
}

/** 模拟 GitHub：打了 tag 的环境就算部署到了当时的分支头；head 可以在中途前进 */
function setup(o: Opts = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'dep-')), 'state.json'));
  const gh = { head: 'aaa1111', deployed: { dev: 'old0000', staging: 'old0000' } as Record<DeployEnv, string> };
  const status = async (): Promise<RepoStatus> => {
    const env = (e: DeployEnv) => ({
      tag: `${e}-old`,
      pending: gh.deployed[e] === gh.head ? [] : [{ sha: gh.head, message: 'fix: x [B2C-1]' }, { sha: 'bbb', message: 'fix: y [B2C-2]' }],
      changed: gh.deployed[e] !== gh.head,
    });
    return { repo, head: gh.head, env: { dev: env('dev'), staging: env('staging') } };
  };
  const events: string[] = [];
  const deployed: { env: DeployEnv; sha: string; expectChange: boolean }[] = [];
  const res = { dev: [...(o.results?.dev ?? [])], staging: [...(o.results?.staging ?? [])] };
  const prechecked: string[] = [];
  const transitions: string[] = [];
  let n = 0;
  const flow = createDeployFlow({
    store,
    repos: () => [repo],
    status,
    precheck: async (env, targets) => {
      prechecked.push(`${env}@${targets.map((t) => t.sha).join(',')}`);
      return { problems: o.problems ?? [], notes: ['note'], errors: { 'pathfinder-web': 205 } };
    },
    deployEnv: async (env, targets: DeployTarget[]) => {
      for (const t of targets) deployed.push({ env, sha: t.sha, expectChange: t.expectChange });
      const r = res[env].shift() ?? { ok: true, tags: [{ repo: 'pathfinder-web', tag: `${env}-new` }] };
      // 打了 tag 就算到了这个环境（不管 CI 成没成）
      gh.deployed[env] = targets[0]!.sha;
      return r;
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
      getIssue: async (key) => ({
        id: key,
        key,
        fields: {
          summary: `${key} t`,
          created: 'x',
          updated: 'x',
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          assignee: key === 'B2C-2' ? { accountId: 'other', displayName: 'Dora' } : { accountId: 'me', displayName: 'Sunny' },
        },
      }),
      transitionTo: async (key) => {
        transitions.push(key);
        return 'moved';
      },
      issueUrl: (k) => `https://j/${k}`,
    },
    myAccountId: () => 'me',
    log: () => undefined,
    date: () => '2026-12-10',
    afterStaging: async () => void events.push('e2e'),
  });
  const runId = () => Object.keys(store.get().deploy?.runs ?? {}).at(-1)!;
  const act = async (a: Parameters<typeof flow.act>[1]) => {
    const r = await flow.act(runId(), a);
    await flow.idle();
    return typeof r === 'string' ? r : r.text;
  };
  return { flow, store, gh, events, deployed, prechecked, transitions, runId, act };
}

describe('createDeployFlow', () => {
  it('有没部署的提交才问；同一个分支头只问一次（除非你私信「部署」）', async () => {
    const t = setup();
    assert.equal(await t.flow.ask(false), undefined);
    assert.equal(await t.flow.ask(false), undefined);
    assert.equal(t.events.filter((e) => e.startsWith('card')).length, 1);
    await t.flow.ask(true);
    assert.equal(t.events.filter((e) => e.startsWith('card')).length, 2);
    t.gh.deployed = { dev: t.gh.head, staging: t.gh.head };
    assert.match((await t.flow.ask(true))!, /都是最新的/);
  });

  it('发 staging：只部署 staging（不先发 dev）；最后只列出你的、还没到 In STG 的单，点了才改', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.act('staging');
    assert.deepEqual(t.deployed.map((d) => d.env), ['staging']);
    assert.ok(t.events.some((e) => e.startsWith('block ✅ staging')));
    assert.deepEqual(t.transitions, []);
    const r = await t.act('markStg');
    assert.deepEqual(t.transitions, ['B2C-1'], 'B2C-2 是别人的单');
    assert.match(r, /1 个改成 In STG/);
    assert.equal(t.store.get().deploy?.errors?.['pathfinder-web'], 205, '部署成功后才记 typecheck 错误数');
  });

  it('只部署卡片上那个提交：点之前分支又前进了，也不带上新的', async () => {
    const t = setup();
    await t.flow.ask(true);
    t.gh.head = 'ccc3333';
    await t.act('staging');
    assert.deepEqual(t.deployed.map((d) => d.sha), ['aaa1111']);
    assert.ok(t.prechecked.every((p) => p.endsWith('@aaa1111')), '预检的也是这个提交');
    assert.ok(t.events.some((e) => e.includes('又有新提交')));
  });

  it('dev 失败后重试：重新部署 dev（不跳过），不会顺手发 staging', async () => {
    const t = setup({ results: { dev: [{ ok: false, repo: 'pathfinder-web', tag: 'dev-new', stage: 'ci', reason: 'CircleCI 部署失败', log: 'ERR' }] } });
    await t.flow.ask(true);
    await t.act('dev');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev']);
    assert.ok(t.events.some((e) => e.includes('dev 部署没成功')));
    await t.act('retry');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev', 'dev']);
    assert.ok(!t.events.some((e) => e.includes('跳过')));
    assert.ok(t.events.includes('block ✅ dev 部署好了'));
  });

  it('冒烟没过后重试：页面可能已经是新的，不再等 JS 文件名变', async () => {
    const t = setup({ results: { staging: [{ ok: false, repo: 'pathfinder-web', tag: 'staging-new', stage: 'smoke', reason: '还是旧版本' }] } });
    await t.flow.ask(true);
    await t.act('staging');
    await t.act('retry');
    const staging = t.deployed.filter((d) => d.env === 'staging');
    assert.deepEqual(staging.map((d) => d.expectChange), [true, false]);
  });

  it('预检有问题：停下来问你；点停止不会把变多的错误数当成基线', async () => {
    const t = setup({ problems: ['typecheck 198 → 205'] });
    await t.flow.ask(true);
    await t.act('staging');
    assert.deepEqual(t.deployed, []);
    await t.act('stop');
    assert.equal(t.store.get().deploy?.errors?.['pathfinder-web'], undefined);
  });

  it('预检有问题点继续：部署这个环境；之后推到 staging 时再预检', async () => {
    const t = setup({ problems: ['p'] });
    await t.flow.ask(true);
    await t.act('dev');
    assert.equal(t.deployed.length, 0);
    await t.act('go');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev']);
    await t.act('promote');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev'], 'staging 也预检，有问题再问');
    await t.act('go');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev', 'staging']);
  });

  it('只发 dev：部署完问要不要推到 staging', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.act('dev');
    assert.ok(t.events.includes('block ✅ dev 部署好了'));
    await t.act('promote');
    assert.deepEqual(t.deployed.map((d) => d.env), ['dev', 'staging']);
  });

  it('重启时还在跑的部署：改成等你决定，并发一张重试 / 停止卡', async () => {
    const t = setup();
    await t.flow.ask(true);
    t.store.update((s) => {
      const r = s.deploy!.runs![t.runId()]!;
      r.status = 'running';
      r.envs = ['staging'];
    });
    await t.flow.resetInterrupted();
    assert.equal(t.store.get().deploy!.runs![t.runId()]!.status, 'waiting');
    assert.ok(t.events.some((e) => e.includes('部署中断')));
    await t.act('retry');
    assert.deepEqual(t.deployed.map((d) => d.env), ['staging']);
  });

  it('正在部署时点别的卡：按钮留着（again）', async () => {
    const t = setup();
    await t.flow.ask(true);
    const first = t.runId();
    await t.flow.ask(true);
    const second = t.runId();
    const p = t.flow.act(first, 'staging');
    const busy = await t.flow.act(second, 'dev');
    assert.equal(typeof busy === 'string' ? '' : busy.again, true);
    await p;
    await t.flow.idle();
  });

  it('停止后按钮不再起作用', async () => {
    const t = setup();
    await t.flow.ask(true);
    await t.act('skip');
    assert.match(await t.act('staging'), /已经结束/);
  });
});

describe('staging 部署后跑 E2E', () => {
  it('只在 staging 部署成功后跑一次；dev 和失败时不跑', async () => {
    const ok = setup();
    await ok.flow.ask(true);
    await ok.act('dev');
    assert.ok(!ok.events.includes('e2e'));
    await ok.act('promote');
    assert.equal(ok.events.filter((e) => e === 'e2e').length, 1);
    const bad = setup({ results: { staging: [{ ok: false, repo: 'pathfinder-web', stage: 'ci', reason: 'x' }] } });
    await bad.flow.ask(true);
    await bad.act('staging');
    assert.ok(!bad.events.includes('e2e'));
  });
});
