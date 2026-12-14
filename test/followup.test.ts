import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Exec } from '../src/fix/exec.js';
import { feedbackItems, failedChecks, parsePrUrl, prView, stagingDeploy, type InlineComment, type PrView } from '../src/followup/gh.js';

/** 按参数前缀返回固定输出的假 gh；记下每次调用 */
function fakeGh(routes: [string, unknown][]): { gh: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const gh: Exec = async (_cmd, args) => {
    calls.push(args);
    const joined = args.join(' ');
    const hit = routes.find(([prefix]) => joined.startsWith(prefix));
    if (!hit) return { code: 1, stdout: '', stderr: `no route: ${joined}`, timedOut: false };
    return { code: 0, stdout: typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]), stderr: '', timedOut: false };
  };
  return { gh, calls };
}

const view = (x: Partial<PrView> = {}): PrView => ({
  state: 'OPEN',
  headRefName: 'fix/B2C-1-x',
  author: { login: 'sunny' },
  reviews: [],
  comments: [],
  statusCheckRollup: [],
  ...x,
});

describe('parsePrUrl', () => {
  it('取出仓库和 PR 号', () => {
    assert.deepEqual(parsePrUrl('https://github.com/elmtree-askmo/pathfinder-web/pull/63'), { slug: 'elmtree-askmo/pathfinder-web', repo: 'pathfinder-web', number: 63 });
    assert.equal(parsePrUrl('https://example.com/x'), undefined);
    assert.equal(parsePrUrl('https://github.com/a/b/pull/1;rm'), undefined);
  });
});

describe('prView', () => {
  it('用 gh pr view 读 PR，参数是数组', async () => {
    const { gh, calls } = fakeGh([['pr view', view({ state: 'MERGED', mergeCommit: { oid: 'abc' } })]]);
    const v = await prView(gh, 'https://github.com/o/r/pull/1', '/ws');
    assert.equal(v.state, 'MERGED');
    assert.equal(v.mergeCommit?.oid, 'abc');
    assert.equal(calls[0]![0], 'pr');
    assert.equal(calls[0]![2], 'https://github.com/o/r/pull/1');
  });
});

describe('feedbackItems', () => {
  it('收集别人的 review、评论和行内评论；跳过作者自己、机器人和空内容', () => {
    const v = view({
      reviews: [
        { id: 'R1', author: { login: 'dora' }, body: 'Please rename', state: 'CHANGES_REQUESTED' },
        { id: 'R2', author: { login: 'dora' }, body: '', state: 'APPROVED' },
        { id: 'R3', author: { login: 'sunny' }, body: 'self note', state: 'COMMENTED' },
      ],
      comments: [
        { id: 'C1', author: { login: 'coderabbitai[bot]' }, body: 'auto review' },
        { id: 'C2', author: { login: 'vishal' }, body: 'Why this change?' },
        { id: 'C3', author: { login: 'app/netlify', is_bot: true }, body: 'Deploy preview ready' },
        { id: 'C4', author: { login: 'copilot-pull-request-reviewer' , is_bot: true }, body: 'Copilot review' },
        { id: 'C5', author: { login: 'random' }, authorAssociation: 'NONE', body: 'please add my feature' },
      ],
    });
    const inline: InlineComment[] = [
      { id: 9, user: { login: 'dora', type: 'User' }, body: 'off by one', path: 'src/a.ts', line: 3 },
      { id: 10, user: { login: 'sunny', type: 'User' }, body: 'mine', path: 'src/a.ts', line: 4 },
      { id: 11, user: { login: 'ci', type: 'Bot' }, body: 'bot', path: 'src/a.ts', line: 5 },
    ];
    inline.push({ id: 12, user: { login: 'outsider', type: 'User' }, author_association: 'CONTRIBUTOR', body: 'drive-by', path: 'src/a.ts', line: 6 });
    const items = feedbackItems(v, inline);
    assert.deepEqual(items.map((i) => i.id), ['review:R1', 'comment:C2', 'inline:9'], '机器人和仓库外的人不算');
    assert.deepEqual(items[2], { id: 'inline:9', by: 'dora', body: 'off by one', where: 'src/a.ts:3' });
  });
});

describe('failedChecks', () => {
  it('列出失败的检查（check run 和 commit status 两种格式）', () => {
    const v = view({
      statusCheckRollup: [
        { name: 'build', conclusion: 'FAILURE' },
        { name: 'lint', conclusion: 'SUCCESS' },
        { context: 'ci/circleci: test', state: 'ERROR' },
        { context: 'ci/circleci: other', state: 'PENDING' },
      ],
    });
    assert.deepEqual(failedChecks(v), ['build', 'ci/circleci: test']);
  });
});

describe('stagingDeploy', () => {
  const refs = ['refs/tags/staging-ct-v2026-12-08', 'refs/tags/staging-ct-v2026-12-10', 'refs/tags/staging-ct-v2026-12-09b'].join('\n');

  it('按前缀列出全部 staging tag，取最新的；包含合并提交且部署成功', async () => {
    const { gh, calls } = fakeGh([
      ['api --paginate repos/o/r/git/matching-refs/tags/staging-ct-v', refs],
      ['api repos/o/r/compare/abc1234...staging-ct-v2026-12-10', { status: 'ahead' }],
      ['api repos/o/r/commits/staging-ct-v2026-12-10/status', { state: 'success' }],
    ]);
    assert.deepEqual(await stagingDeploy(gh, 'o/r', 'abc1234', 'staging-ct-v', '/ws'), { tag: 'staging-ct-v2026-12-10', state: 'success' });
    assert.ok(calls.some((c) => c.join(' ').includes('compare/abc1234...staging-ct-v2026-12-10')));
  });

  it('合并提交和 tag 是同一个提交也算', async () => {
    const { gh } = fakeGh([
      ['api --paginate repos/o/r/git/matching-refs', refs],
      ['api repos/o/r/compare', { status: 'identical' }],
      ['api repos/o/r/commits', { state: 'pending' }],
    ]);
    assert.deepEqual(await stagingDeploy(gh, 'o/r', 'abc1234', 'staging-ct-v', '/ws'), { tag: 'staging-ct-v2026-12-10', state: 'pending' });
  });

  it('最新的 tag 还不包含：没有部署', async () => {
    const { gh } = fakeGh([
      ['api --paginate repos/o/r/git/matching-refs', refs],
      ['api repos/o/r/compare', { status: 'behind' }],
    ]);
    assert.equal(await stagingDeploy(gh, 'o/r', 'abc1234', 'staging-ct-v', '/ws'), undefined);
  });

  it('还没有任何 staging tag', async () => {
    const { gh } = fakeGh([['api --paginate repos/o/r/git/matching-refs', '']]);
    assert.equal(await stagingDeploy(gh, 'o/r', 'abc1234', 'staging-ct-v', '/ws'), undefined);
  });

  it('sha 不是十六进制就不调用 gh', async () => {
    const { gh, calls } = fakeGh([]);
    await assert.rejects(stagingDeploy(gh, 'o/r', 'abc;x', 'staging-ct-v', '/ws'));
    assert.equal(calls.length, 0);
  });
});

describe('createFollowup', () => {
  const URL = 'https://github.com/o/pathfinder-web/pull/7';
  async function setup(routes: [string, unknown][], fixExtra: Record<string, unknown> = {}, hooks: Record<string, unknown> = {}) {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { Store } = await import('../src/store.js');
    const { createFollowup } = await import('../src/followup/followup.js');
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'fu-')), 'state.json'));
    store.update((s) => {
      s.issues['B2C-1'] = { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['pathfinder-web'], branch: 'fix/B2C-1-x', prUrls: [URL], at: 'a', ...fixExtra } };
    });
    const events: string[] = [];
    const { gh, calls } = fakeGh(routes);
    const fu = createFollowup({
      store,
      gh,
      workspaceDir: '/ws',
      stagingPrefix: (repo) => (repo === 'pathfinder-web' ? 'staging-ct-v' : undefined),
      onFeedback: async (key, pr, items) => void events.push(`feedback ${key} ${pr.repo} ${pr.branch} ${items.map((i) => i.id).join(',')}`),
      onChecksFailed: async (key, url, names) => void events.push(`checks ${key} ${names.join(',')}`),
      onMerged: async (key) => void events.push(`merged ${key}`),
      onClosed: async (key) => void events.push(`closed ${key}`),
      onStaging: async (key, deploys) => void events.push(`stg ${key} ${deploys.map((d) => d.tag).join(',')}`),
      onStagingFailed: async (key, tag) => void events.push(`stgfail ${key} ${tag}`),
      onRoundCap: async (key, url, items) => void events.push(`cap ${key} ${items.length}`),
      ...hooks,
    });
    return { store, fu, events, calls };
  }

  it('新的 review 意见交给跟进修复，只处理一次', async () => {
    const t = await setup([
      ['pr view', view({ reviews: [{ id: 'R1', author: { login: 'dora' }, body: 'rename', state: 'COMMENTED' }] })],
      ['api repos/o/pathfinder-web/pulls/7/comments', []],
    ]);
    await t.fu.check();
    await t.fu.check();
    assert.deepEqual(t.events, ['feedback B2C-1 pathfinder-web fix/B2C-1-x review:R1']);
  });

  it('每个 PR 最多自动处理 3 轮意见，之后交给你（只通知一次）', async () => {
    let n = 0;
    const t = await setup([
      ['pr view', { toJSON: () => view({ comments: Array.from({ length: ++n }, (_, i) => ({ id: `C${i}`, author: { login: 'dora' }, body: `round ${i}` })) }) }],
      ['api repos/o/pathfinder-web/pulls/7/comments', []],
    ]);
    for (let i = 0; i < 5; i++) await t.fu.check();
    assert.deepEqual(t.events, [
      'feedback B2C-1 pathfinder-web fix/B2C-1-x comment:C0',
      'feedback B2C-1 pathfinder-web fix/B2C-1-x comment:C1',
      'feedback B2C-1 pathfinder-web fix/B2C-1-x comment:C2',
      'cap B2C-1 1',
    ]);
  });

  it('STG 动作失败：不算做完，下次再试', async () => {
    let fail = true;
    const t = await setup(
      [
        ['api --paginate repos/o/pathfinder-web/git/matching-refs/tags/staging-ct-v', 'refs/tags/staging-ct-v2026-12-10'],
        ['api repos/o/pathfinder-web/compare', { status: 'ahead' }],
        ['api repos/o/pathfinder-web/commits', { state: 'success' }],
      ],
      { followup: { seen: [], checks: [], merged: { [URL]: 'abc1234' }, closed: [] } },
      {
        onStaging: async () => {
          if (fail) throw new Error('jira 500');
        },
      },
    );
    await t.fu.check();
    assert.equal(t.store.get().issues['B2C-1']?.fix?.followup?.stgDoneAt, undefined);
    fail = false;
    await t.fu.check();
    assert.ok(t.store.get().issues['B2C-1']?.fix?.followup?.stgDoneAt);
  });

  it('检查失败只通知一次', async () => {
    const t = await setup([
      ['pr view', view({ statusCheckRollup: [{ name: 'build', conclusion: 'FAILURE' }] })],
      ['api repos/o/pathfinder-web/pulls/7/comments', []],
    ]);
    await t.fu.check();
    await t.fu.check();
    assert.deepEqual(t.events, ['checks B2C-1 build']);
  });

  it('合并后等 staging tag 部署成功，再做一次 STG 动作', async () => {
    let state = 'pending';
    const t = await setup([
      ['pr view', view({ state: 'MERGED', mergeCommit: { oid: 'abc1234' } })],
      ['api --paginate repos/o/pathfinder-web/git/matching-refs/tags/staging-ct-v', 'refs/tags/staging-ct-v2026-12-10'],
      ['api repos/o/pathfinder-web/compare', { status: 'ahead' }],
      ['api repos/o/pathfinder-web/commits', { get state() { return state; } }],
    ]);
    await t.fu.check();
    assert.deepEqual(t.events, ['merged B2C-1']);
    state = 'success';
    await t.fu.check();
    await t.fu.check();
    assert.deepEqual(t.events, ['merged B2C-1', 'stg B2C-1 staging-ct-v2026-12-10']);
    assert.equal(t.calls.filter((c) => c[0] === 'pr').length, 1, '合并后不再读 PR');
    assert.ok(t.store.get().issues['B2C-1']?.fix?.followup?.stgDoneAt);
  });

  it('部署失败通知一次，之后换了新 tag 再判断', async () => {
    const t = await setup([
      ['api --paginate repos/o/pathfinder-web/git/matching-refs/tags/staging-ct-v', 'refs/tags/staging-ct-v2026-12-10'],
      ['api repos/o/pathfinder-web/compare', { status: 'ahead' }],
      ['api repos/o/pathfinder-web/commits', { state: 'failure' }],
    ], { followup: { seen: [], checks: [], merged: { [URL]: 'abc1234' }, closed: [] } });
    await t.fu.check();
    await t.fu.check();
    assert.deepEqual(t.events, ['stgfail B2C-1 staging-ct-v2026-12-10']);
  });

  it('PR 被关掉（没合并）：通知一次，不再跟进', async () => {
    const t = await setup([['pr view', view({ state: 'CLOSED' })]]);
    await t.fu.check();
    await t.fu.check();
    assert.deepEqual(t.events, ['closed B2C-1']);
  });

  it('一个任务出错不影响其他任务', async () => {
    const t = await setup([
      ['pr view', view({ comments: [{ id: 'C1', author: { login: 'dora' }, body: 'why?' }] })],
      ['api repos/o/pathfinder-web/pulls/7/comments', []],
    ]);
    t.store.update((s) => {
      s.issues['B2C-0'] = { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['x'], prUrls: ['bad-url'], at: 'a' } };
    });
    await t.fu.check();
    assert.deepEqual(t.events, ['feedback B2C-1 pathfinder-web fix/B2C-1-x comment:C1']);
  });
});

describe('stagingComment', () => {
  it('写明 tag 和 QA 要点，不带任何承诺字眼', async () => {
    const { stagingComment } = await import('../src/followup/followup.js');
    const { decideAction } = await import('../src/autopilot/policy.js');
    const text = stagingComment([{ repo: 'pathfinder-web', tag: 'staging-ct-v2026-12-10' }], ['Open the paywall from Payment History', 'Check the X shows at once']);
    assert.equal(text, 'This fix is now on STG (pathfinder-web: staging-ct-v2026-12-10). Please verify:\n- Open the paywall from Payment History\n- Check the X shows at once');
    assert.equal(stagingComment([{ repo: 'a', tag: 't1' }, { repo: 'b', tag: 't2' }], []), 'This fix is now on STG (a: t1, b: t2). Please verify on STG.');
    const plan = { kind: 'reply' as const, confidence: '高' as const, commitment: false, summary: 's', reply: text };
    const ctx = { enabled: true, repliesToday: 0, project: 'B2C', otherComment: true, mine: true, mentionedMe: false, knownText: '' };
    assert.equal(decideAction(plan, ctx).action, 'reply', '承诺规则不会拦下这条');
  });
});

describe('findOwnerPr（接回你自己开的 PR）', () => {
  const since = '2026-12-10T00:00:00Z';
  it('只认简报之后开的（开着的）或简报之后合并的；跳过以前修复用过的分支', async () => {
    const { findOwnerPr } = await import('../src/followup/gh.js');
    const { gh, calls } = fakeGh([
      ['pr list', [
        { url: 'https://github.com/o/r/pull/9', headRefName: 'feature/B2C-12-other', state: 'OPEN', createdAt: '2026-12-10T05:00:00Z' },
        { url: 'https://github.com/o/r/pull/6', headRefName: 'fix/B2C-1-old', state: 'MERGED', createdAt: '2026-12-01T00:00:00Z', mergedAt: '2026-12-02T00:00:00Z' },
        { url: 'https://github.com/o/r/pull/8', headRefName: 'fix/b2c-1-x', state: 'CLOSED', createdAt: '2026-12-10T05:00:00Z' },
        { url: 'https://github.com/o/r/pull/7', headRefName: 'fix/B2C-1-mobile-x', state: 'OPEN', createdAt: '2026-12-10T06:00:00Z' },
      ]],
    ]);
    assert.deepEqual(await findOwnerPr(gh, 'o/r', 'B2C-1', '/ws', { since, exclude: [] }), { url: 'https://github.com/o/r/pull/7', branch: 'fix/B2C-1-mobile-x' });
    assert.deepEqual(calls[0]!.slice(0, 4), ['pr', 'list', '--repo', 'o/r']);
    assert.ok(calls[0]!.includes('@me'));
  });

  it('简报之前就合并的旧 PR（比如 QA 打回前那次）不接', async () => {
    const { findOwnerPr } = await import('../src/followup/gh.js');
    const { gh } = fakeGh([['pr list', [{ url: 'https://github.com/o/r/pull/6', headRefName: 'fix/B2C-1-old', state: 'MERGED', createdAt: '2026-12-11T00:00:00Z', mergedAt: '2026-12-09T00:00:00Z' }]]]);
    assert.equal(await findOwnerPr(gh, 'o/r', 'B2C-1', '/ws', { since, exclude: [] }), undefined);
  });

  it('简报之后合并的接；以前修复用过的分支不接', async () => {
    const { findOwnerPr } = await import('../src/followup/gh.js');
    const pr = { url: 'https://github.com/o/r/pull/7', headRefName: 'fix/B2C-1-x', state: 'MERGED', createdAt: '2026-12-10T01:00:00Z', mergedAt: '2026-12-10T02:00:00Z' };
    assert.deepEqual(await findOwnerPr(fakeGh([['pr list', [pr]]]).gh, 'o/r', 'B2C-1', '/ws', { since, exclude: [] }), { url: pr.url, branch: pr.headRefName });
    assert.equal(await findOwnerPr(fakeGh([['pr list', [pr]]]).gh, 'o/r', 'B2C-1', '/ws', { since, exclude: ['fix/B2C-1-x'] }), undefined);
  });

  it('B2C-1 不会匹配到 B2C-12 的分支', async () => {
    const { findOwnerPr } = await import('../src/followup/gh.js');
    const { gh } = fakeGh([['pr list', [{ url: 'https://github.com/o/r/pull/9', headRefName: 'fix/B2C-12-x', state: 'OPEN', createdAt: '2026-12-10T05:00:00Z' }]]]);
    assert.equal(await findOwnerPr(gh, 'o/r', 'B2C-1', '/ws', { since, exclude: [] }), undefined);
  });
});

describe('stagingComment 带用例', () => {
  it('有这张单的用例时附在后面', async () => {
    const { stagingComment } = await import('../src/followup/followup.js');
    const t = stagingComment([{ repo: 'a', tag: 't1' }], ['note'], 'Test cases:\n- QA-1 x');
    assert.equal(t, 'This fix is now on STG (a: t1). Please verify:\n- note\n\nTest cases:\n- QA-1 x');
  });
});
