import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ciState, commitKeys, nextTagName, scriptAsset } from '../src/deploy/deploy.js';

describe('nextTagName', () => {
  it('今天还没有就不带后缀；有了就按 a、b、c 往后排', () => {
    assert.equal(nextTagName('staging-ct-v', '2026-12-10', ['staging-ct-v2026-12-09', 'staging-ct-v2026-12-09a']), 'staging-ct-v2026-12-10');
    assert.equal(nextTagName('staging-ct-v', '2026-12-09', ['staging-ct-v2026-12-09', 'staging-ct-v2026-12-09a']), 'staging-ct-v2026-12-09b');
    assert.equal(nextTagName('dev-ct-v', '2026-12-09', ['dev-ct-v2026-12-09']), 'dev-ct-v2026-12-09a');
    assert.equal(nextTagName('staging-ct-v', '2026-12-07', ['staging-ct-v2026-12-07d', 'staging-ct-v2026-12-07e']), 'staging-ct-v2026-12-07f', '没有不带后缀的那个也接着排');
  });
});

describe('ciState', () => {
  const pushedAt = '2026-12-10T10:00:00Z';
  const st = (context: string, state: string, updated_at: string) => ({ context, state, updated_at, target_url: 'https://circleci.com/gh/o/r/7' });
  it('只看这个环境的 context（精确匹配），而且是打 tag 之后更新的', () => {
    const statuses = [st('ci/circleci: build-staging-ct', 'success', '2026-12-07T00:00:00Z'), st('ci/circleci: build-dev-ct', 'success', '2026-12-10T10:05:00Z'), st('ci/circleci: build-dev', 'failure', '2026-12-10T10:05:00Z')];
    assert.equal(ciState(statuses, 'ci/circleci: build-staging-ct', pushedAt).state, 'pending', '旧的 staging 成功不算');
    assert.equal(ciState(statuses, 'ci/circleci: build-dev-ct', pushedAt).state, 'success', 'QuickTakes 的 build-dev 失败不影响');
  });
  it('失败带上 job 链接', () => {
    const r = ciState([st('ci/circleci: build-staging-ct', 'failure', '2026-12-10T10:09:00Z')], 'ci/circleci: build-staging-ct', pushedAt);
    assert.equal(r.state, 'failure');
    assert.match(r.url!, /^https:\/\/circleci\.com\//);
  });
});

describe('nextTagName 用完 z', () => {
  it('同一天已经到 z 了：拒绝，不打一个 CircleCI 不认的 tag', () => {
    assert.throws(() => nextTagName('staging-ct-v', '2026-12-10', ['staging-ct-v2026-12-10', 'staging-ct-v2026-12-10z']), /z/);
  });
});

describe('buildChanged', () => {
  it('只改了文档 / CLAUDE.md / .claude 的提交不算会改变页面', async () => {
    const { buildChanged } = await import('../src/deploy/deploy.js');
    assert.equal(buildChanged(['README.md', 'docs/a.md', 'CLAUDE.md', '.claude/commands/x.md']), false);
    assert.equal(buildChanged(['README.md', 'src/a.tsx']), true);
    assert.equal(buildChanged([]), false);
  });
});

describe('scriptAsset', () => {
  it('取页面引用的入口 JS 文件名（部署后它会变）', () => {
    assert.equal(scriptAsset('<html><script type="module" crossorigin src="/career/assets/index-Ab12.js"></script>'), '/career/assets/index-Ab12.js');
    assert.equal(scriptAsset('<html>no script</html>'), undefined);
  });
});

describe('commitKeys', () => {
  it('从提交信息里找 B2C 任务号，去重', () => {
    assert.deepEqual(commitKeys(['fix: a [B2C-1]', 'Merge pull request #63 from o/fix/B2C-5030-x', 'feat: b [B2C-1] [OPS-2]', 'chore: c']), ['B2C-1', 'B2C-5030']);
  });
});

describe('deployEnv', () => {
  const repo = { repo: 'pathfinder-web', slug: 'o/pathfinder-web', branch: 'release/x', prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, ci: { dev: 'ci/circleci: build-dev-ct', staging: 'ci/circleci: build-staging-ct' }, paths: ['/career/'] };
  async function setup(o: { ci: string[]; assets: string[]; status?: number }) {
    const { deployEnv } = await import('../src/deploy/run.js');
    const calls: string[][] = [];
    let ciN = 0;
    let assetN = 0;
    let clock = Date.parse('2026-12-10T10:00:00Z');
    const gh = async (_c: string, args: string[]) => {
      calls.push(args);
      const j = args.join(' ');
      const out = (x: unknown) => ({ code: 0, stdout: typeof x === 'string' ? x : JSON.stringify(x), stderr: '', timedOut: false });
      if (j.includes('matching-refs')) return out('refs/tags/staging-ct-v2026-12-09\n');
      if (j.includes('git/refs')) return out({ ref: 'refs/tags/x' });
      assert.doesNotMatch(j, /\/statuses/, '用合并后的 status，不用逐条的 statuses');
      if (j.includes('/status')) {
        // 合并后的状态：每个 context 只有最新的一条
        const state = o.ci[Math.min(ciN++, o.ci.length - 1)]!;
        return out({ statuses: state === 'none' ? [] : [{ context: 'ci/circleci: build-staging-ct', state, updated_at: new Date(clock).toISOString(), target_url: 'https://circleci.com/gh/o/pathfinder-web/77' }] });
      }
      return { code: 1, stdout: '', stderr: `no route ${j}`, timedOut: false };
    };
    const progress: string[] = [];
    const deps = {
      gh,
      cwd: '/ws',
      fetchText: async () => ({ status: o.status ?? 200, text: `<script type="module" src="${o.assets[Math.min(assetN++, o.assets.length - 1)]}"></script>` }),
      sleep: async (ms: number) => void (clock += ms),
      now: () => new Date(clock),
      say: async (t: string) => void progress.push(t),
      ciLog: async () => 'npm ERR! build failed',
    };
    return { run: () => deployEnv(deps, 'staging', [{ repo, sha: 'abc1234', expectChange: true }], '2026-12-10'), calls, progress };
  }

  it('打 tag → 等 CircleCI 成功 → 页面换成新 JS：成功', async () => {
    const t = await setup({ ci: ['none', 'pending', 'success'], assets: ['/old.js', '/old.js', '/new.js'] });
    const r = await t.run();
    assert.deepEqual(r, { ok: true, tags: [{ repo: 'pathfinder-web', tag: 'staging-ct-v2026-12-10' }] });
    const create = t.calls.find((c) => c.join(' ').includes('git/refs'))!;
    assert.deepEqual(create.slice(0, 2), ['api', 'repos/o/pathfinder-web/git/refs']);
    assert.ok(create.includes('ref=refs/tags/staging-ct-v2026-12-10'));
    assert.ok(create.includes('sha=abc1234'));
    for (const c of t.calls) assert.doesNotMatch(c.join(' '), /prod-/, '不碰生产');
  });

  it('CircleCI 失败：返回失败原因、job 链接和日志', async () => {
    const t = await setup({ ci: ['pending', 'failure'], assets: ['/old.js'] });
    const r = await t.run();
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.stage, 'ci');
      assert.equal(r.url, 'https://circleci.com/gh/o/pathfinder-web/77');
      assert.match(r.log!, /build failed/);
    }
  });

  it('页面一直是旧 JS（缓存没刷新）：超时算冒烟失败', async () => {
    const t = await setup({ ci: ['success'], assets: ['/old.js'] });
    const r = await t.run();
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.stage, 'smoke');
  });

  it('页面打不开：冒烟失败', async () => {
    const t = await setup({ ci: ['success'], assets: ['/old.js', '/new.js'], status: 502 });
    const r = await t.run();
    assert.equal(r.ok, false);
  });
});

describe('envMismatch', () => {
  it('两个仓库的 env 文件里，共享的变量（大促时间、优惠码、promotion_id）值不一样时列出来', async () => {
    const { envMismatch, SHARED_ENV_KEYS } = await import('../src/deploy/prechecks.js');
    const ct = 'VITE_NEW_YEAR_SALE_START_DATE=2027-01-04T00:00:00-08:00\nVITE_NEW_YEAR_SALE_END_DATE="2027-02-02T23:59:59-08:00"\nVITE_PROMOTION_ID=ct_nys_2027\n# VITE_X=1\nOTHER=a';
    const pf = 'export VITE_NEW_YEAR_SALE_START_DATE=2027-01-04T00:00:00-08:00\nVITE_NEW_YEAR_SALE_END_DATE=2027-02-03T23:59:59-08:00\nVITE_PROMOTION_ID=ct_nys_2027\nOTHER=b';
    assert.ok(SHARED_ENV_KEYS.includes('VITE_NEW_YEAR_SALE_PROMO_CODE'));
    assert.deepEqual(envMismatch(ct, pf), ['VITE_NEW_YEAR_SALE_END_DATE：2027-02-02T23:59:59-08:00 ≠ 2027-02-03T23:59:59-08:00']);
    assert.deepEqual(envMismatch(ct, ct), []);
  });
});

describe('circleciLog', () => {
  it('从 job 链接找到失败的步骤，读它的输出（token 只发给 circleci.com）', async () => {
    const { circleciLog } = await import('../src/deploy/circleci.js');
    const seen: { url: string; token?: string }[] = [];
    const fetchJson = async (url: string, headers: Record<string, string> = {}) => {
      seen.push({ url, token: headers['Circle-Token'] });
      if (url.startsWith('https://circleci.com/api/v1.1/project/github/o/pathfinder-web/77')) {
        return { steps: [{ name: 'install', actions: [{ status: 'success', output_url: 'https://out/1' }] }, { name: 'Build', actions: [{ status: 'failed', output_url: 'https://out/2' }] }] };
      }
      if (url === 'https://out/2') return [{ message: 'line1\n' }, { message: 'npm ERR! build failed' }];
      throw new Error(`unexpected ${url}`);
    };
    const log = await circleciLog(fetchJson, 'TOKEN', 'https://circleci.com/gh/o/pathfinder-web/77');
    assert.equal(log, '[Build]\nline1\nnpm ERR! build failed');
    assert.equal(seen[0]!.token, 'TOKEN');
    assert.equal(seen[1]!.token, undefined, '输出链接不带 token');
  });

  it('没有 token 或链接不是 CircleCI job：不读', async () => {
    const { circleciLog } = await import('../src/deploy/circleci.js');
    const fetchJson = async () => {
      throw new Error('should not fetch');
    };
    assert.equal(await circleciLog(fetchJson, undefined, 'https://circleci.com/gh/o/r/1'), undefined);
    assert.equal(await circleciLog(fetchJson, 'T', 'https://evil.com/gh/o/r/1'), undefined);
  });
});
