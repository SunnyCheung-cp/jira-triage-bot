import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { realExec, type Exec, type ExecResult } from '../src/fix/exec.js';
import { createFixer, type FixUi } from '../src/fix/pipeline.js';
import { JiraClient } from '../src/jira/client.js';
import type { ReplyDrafter } from '../src/reply/draft.js';
import { createReplyFlow, type ReplyUi } from '../src/reply/flow.js';
import { Store, type FixRecord } from '../src/store.js';
import type { TriageSummary } from '../src/types.js';
import { FakeJira } from './fakeJira.js';
import type { Usage } from '../src/llm/types.js';
import { ScriptedLlm, use } from './scriptedLlm.js';
import type { ContentBlock } from '../src/llm/types.js';

const KEY = 'B2C-1';
const REPO = 'career-takes-web';
const REPO2 = 'career-jobs-web';
const TITLE = 'Countdown shows NaN';
const SLUG = 'countdown-shows-nan';
const BRANCH = `fix/${KEY}-${SLUG}`;
const PR_URL = 'https://github.com/o/r/pull/7';

const TRIAGE: TriageSummary = {
  issueKey: KEY,
  title: TITLE,
  issueUrl: `https://x.atlassian.net/browse/${KEY}`,
  issueType: 'Bug',
  priority: 'High',
  status: 'To Do',
  trigger: '新评论',
  symptom: 'NaN on iOS Safari',
  rootCause: 'date string with a space',
  fixPlan: 'use ISO format',
  impact: 'paywall',
  recommendation: 'fix',
  recommendationReason: 'conversion',
  effort: 'S',
  risk: '低',
  confidence: '高',
  affectedRepos: [REPO],
  openQuestions: [],
};

const ID = ['-c', 'user.email=test@test.com', '-c', 'user.name=Test'];

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const r = await realExec('git', [...ID, ...args], { cwd, timeoutMs: 30_000 });
  assert.equal(r.code, 0, `fixture: git ${args.join(' ')} failed (code ${r.code}): ${r.stderr}`);
  return r.stdout;
}

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

interface SetupOpts {
  script?: ContentBlock[][];
  /** 第 n 次 tsc（从 1 开始）返回的错误数 */
  tscErrors?: (call: number) => number;
  /** 每次 tsc 调用前执行（cwd = worktree） */
  onTsc?: (cwd: string) => void;
  gh?: (args: string[], cwd: string) => ExecResult;
  /** 再建一个仓库 career-jobs-web，triage 同时涉及两个仓库 */
  twoRepos?: boolean;
  /** 返回 true 时这条 say 抛错 */
  sayThrows?: (text: string) => boolean;
  bases?: Record<string, string>;
  fix?: FixRecord;
  /** false 时不写 .gitignore（node_modules 会出现在改动里） */
  gitignore?: boolean;
  /** 有就开启 AI 审查：审查员的脚本 */
  review?: ContentBlock[][];
}

const EDIT_AND_SUBMIT: ContentBlock[][] = [
  [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 1;', new: 'export const a = 2;' })],
  [use('submit_fix', { summary: 'Use ISO dates.', commit_subject: 'use iso dates in countdown', slug: 'ignored', qa_notes: ['Open on iOS'] })],
];

async function setup(o: SetupOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fixpipe-'));
  const workspaceDir = join(root, 'ws');
  const worktreesDir = join(root, 'worktrees');
  const remote = join(root, 'remote.git');
  const repo = join(workspaceDir, REPO);
  mkdirSync(workspaceDir);
  await sh(root, 'init', '--bare', '--initial-branch=main', remote);
  await sh(workspaceDir, 'clone', remote, repo);
  await sh(repo, 'checkout', '-B', 'main');
  await sh(repo, 'config', 'user.email', 'test@test.com');
  await sh(repo, 'config', 'user.name', 'Test');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'CLAUDE.md'), 'REPO-RULES');
  if (o.gitignore !== false) writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  await sh(repo, 'add', '-A');
  await sh(repo, 'commit', '-m', 'init');
  await sh(repo, 'push', '-u', 'origin', 'main');
  await sh(repo, 'checkout', '-b', 'release/x');
  writeFileSync(join(repo, 'release.txt'), 'release\n');
  await sh(repo, 'add', 'release.txt');
  await sh(repo, 'commit', '-m', 'release');
  await sh(repo, 'push', '-u', 'origin', 'release/x');
  await sh(repo, 'checkout', 'main');
  mkdirSync(join(repo, 'node_modules', 'lib'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'lib', 'index.js'), 'module.exports = {}');
  writeFileSync(join(workspaceDir, 'CLAUDE.md'), 'WORKSPACE-RULES');
  const repo2 = join(workspaceDir, REPO2);
  const remote2 = join(root, 'remote2.git');
  if (o.twoRepos) {
    await sh(root, 'init', '--bare', '--initial-branch=main', remote2);
    await sh(workspaceDir, 'clone', remote2, repo2);
    await sh(repo2, 'checkout', '-B', 'main');
    await sh(repo2, 'config', 'user.email', 'test@test.com');
    await sh(repo2, 'config', 'user.name', 'Test');
    mkdirSync(join(repo2, 'src'));
    writeFileSync(join(repo2, 'src', 'a.ts'), 'export const a = 1;\n');
    await sh(repo2, 'add', '-A');
    await sh(repo2, 'commit', '-m', 'init');
    await sh(repo2, 'push', '-u', 'origin', 'main');
  }
  assert.equal((await sh(repo, 'branch', '--show-current')).trim(), 'main');

  const store = new Store(join(root, 'state.json'));
  const reportFile = join(root, 'report.md');
  writeFileSync(reportFile, 'REPORT-BODY');
  store.update((s) => {
    s.issues[KEY] = { updated: 'x', summary: TITLE, triage: { ...TRIAGE, reportFile, ...(o.twoRepos ? { affectedRepos: [REPO, REPO2] } : {}) }, ...(o.fix ? { fix: o.fix } : {}) };
  });

  const fake = new FakeJira();
  fake.addIssue(KEY);
  const jira = new JiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a', apiToken: 't', fetchImpl: fake.fetch });
  const drafter: ReplyDrafter = async () => '## Root cause\nA';
  const replyFlow = createReplyFlow({ store, jira, drafter });
  const replyUi = (): ReplyUi => ({
    post: async () => ({ channel: 'D1', ts: '1.1' }),
    retire: async () => {},
    showDraft: async () => {},
    askKind: async () => {},
    say: async () => {},
  });

  let tscCalls = 0;
  const lintCalls: { args: string[]; cwd: string }[] = [];
  const tscErrors = o.tscErrors ?? (() => 0);
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === 'npx' && args.includes('tsc')) {
      o.onTsc?.(opts.cwd);
      const n = tscErrors(++tscCalls);
      if (n === 0) return ok();
      const lines = Array.from({ length: n }, (_, i) => `src/a.ts(${i + 1},1): error TS2322: bad`).join('\n');
      return { code: 2, stdout: lines, stderr: '', timedOut: false };
    }
    if (cmd === 'npx' && args.includes('eslint')) {
      lintCalls.push({ args, cwd: opts.cwd });
      return ok('[]');
    }
    return realExec(cmd, args, opts);
  };
  const ghCalls: { args: string[]; cwd: string }[] = [];
  const gh: Exec = async (_cmd, args, opts) => {
    ghCalls.push({ args, cwd: opts.cwd });
    return o.gh ? o.gh(args, opts.cwd) : ok(`Creating pull request\n${PR_URL}\n`);
  };

  const llm = new ScriptedLlm(o.script ?? EDIT_AND_SUBMIT.map((t) => structuredClone(t)));
  const reviewLlm = o.review ? new ScriptedLlm(o.review) : undefined;
  const says: string[] = [];
  const ui: FixUi = {
    say: async (t) => {
      says.push(t);
      if (o.sayThrows?.(t)) throw new Error('slack down');
    },
  };
  const usages: Usage[] = [];
  const fixer = createFixer({
    store,
    llm,
    model: 'm',
    workspaceDir,
    worktreesDir,
    bases: o.bases ?? {},
    replyFlow,
    replyUi,
    limits: { maxTurns: 10, maxInputTokens: 1_000_000, maxTokensPerTurn: 1000 },
    exec,
    gh,
    onUsage: (u) => usages.push(u),
    ...(reviewLlm ? { reviewer: { llm: reviewLlm, model: 'reviewer-model', checklist: async () => 'TEAM-CHECKLIST' } } : {}),
  });

  const comments = () => fake.issues.get(KEY)!.issue.fields.comment!.comments;
  const status = () => fake.issues.get(KEY)!.issue.fields.status?.name;
  const fix = () => store.get().issues[KEY]!.fix;
  const remoteBranches = async () =>
    (await sh(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean);
  const wtDir = join(worktreesDir, KEY, REPO);
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { reviewLlm, usages, root, remote, repo, store, llm, says, ui, fixer, ghCalls, comments, status, fix, remoteBranches, wtDir, cleanup, tsc: () => tscCalls, lintCalls, repo2, remote2, worktreesDir };
}

describe('createFixer', () => {
  it('成功路径', async () => {
    const t = await setup();
    try {
      await t.fixer.fix(KEY, t.ui);

      assert.equal(t.fix()?.status, 'pr_opened', t.says.join('\n'));
      assert.deepEqual(t.fix()?.prUrls, [PR_URL]);
      assert.equal(t.fix()?.branch, BRANCH);

      assert.ok((await t.remoteBranches()).includes(BRANCH));
      const msg = await sh(t.root, '--git-dir', t.remote, 'log', '-1', '--format=%B', BRANCH);
      assert.equal(msg.trim(), `fix: use iso dates in countdown [${KEY}]`);
      assert.doesNotMatch(msg, /Co-Authored-By|Generated with/i);
      const content = await sh(t.root, '--git-dir', t.remote, 'show', `${BRANCH}:src/a.ts`);
      assert.equal(content, 'export const a = 2;\n');

      assert.equal(t.ghCalls.length, 1);
      const args = t.ghCalls[0]!.args;
      assert.deepEqual(args.slice(0, 2), ['pr', 'create']);
      assert.equal(args[args.indexOf('--base') + 1], 'main');
      assert.equal(args[args.indexOf('--head') + 1], BRANCH);
      assert.equal(args[args.indexOf('--title') + 1], `fix: use iso dates in countdown [${KEY}]`);
      const body = args[args.indexOf('--body') + 1]!;
      assert.match(body, /## Summary\nUse ISO dates\./);
      assert.match(body, /## Jira\nhttps:\/\/x\.atlassian\.net\/browse\/B2C-1/);
      assert.match(body, /## QA notes\n- Open on iOS/);
      assert.match(body, /## Checks/);
      assert.doesNotMatch(body, /Co-Authored-By|Generated with/i);
      assert.equal(t.ghCalls[0]!.cwd, t.wtDir);

      assert.equal(t.comments().length, 1);
      assert.match(JSON.stringify(t.comments()[0]!.body), /Pull request: https:\/\/github\.com\/o\/r\/pull\/7/);
      assert.equal(t.status(), 'In Progress');

      assert.equal(existsSync(t.wtDir), false, 'worktree removed');
      assert.equal(await sh(t.repo, 'branch', '--show-current').then((s) => s.trim()), 'main');
      assert.equal((await sh(t.repo, 'status', '--porcelain')).trim(), '');
      assert.equal(readFileSync(join(t.repo, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');

      const all = t.says.join('\n');
      assert.match(all, /Jira 已评论/);
      assert.ok(all.includes(PR_URL));
      assert.match(all, /a\.ts/, 'diff stat in summary');

      // 提示词：英文、带仓库和工作区规则、报告正文
      const req = t.llm.requests[0]!;
      assert.match(req.system, /minimal/i);
      assert.match(req.system, /REPO-RULES/);
      assert.match(req.system, /WORKSPACE-RULES/);
      assert.match(req.system, /run_checks/);
      assert.match(JSON.stringify(req.messages[0]), /REPORT-BODY/);
      assert.ok(req.tools.some((x) => x.name === 'submit_fix'));
      assert.ok(req.tools.some((x) => x.name === 'run_checks'));
    } finally {
      t.cleanup();
    }
  });

  it('按配置的基础分支开', async () => {
    const t = await setup({ bases: { [REPO]: 'release/x' } });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'pr_opened', t.says.join('\n'));
      const args = t.ghCalls[0]!.args;
      assert.equal(args[args.indexOf('--base') + 1], 'release/x');
      assert.equal(t.fix()?.base?.[REPO], 'release/x');
      const r = await realExec('git', ['--git-dir', t.remote, 'merge-base', '--is-ancestor', 'release/x', BRANCH], { cwd: t.root, timeoutMs: 30_000 });
      assert.equal(r.code, 0, 'fix branch is based on release/x');
    } finally {
      t.cleanup();
    }
  });

  it('run_checks 对比基线返回摘要', async () => {
    const t = await setup({
      script: [
        [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 1;', new: 'export const a = 2;' })],
        [use('run_checks', {})],
        [use('submit_fix', { summary: 'S', commit_subject: 'fix: Use iso dates [B2C-1]', slug: 'x', qa_notes: [] })],
      ],
      tscErrors: (n) => (n === 2 ? 1 : 0),
    });
    try {
      await t.fixer.fix(KEY, t.ui);
      const toolResult = JSON.stringify(t.llm.requests[2]!.messages.at(-1));
      assert.match(toolResult, /未通过/);
      assert.match(toolResult, /基线 0 → 现在 1/);
      // 模型自己带了前缀和 Jira 号 → 被清洗
      assert.equal(t.fix()?.status, 'pr_opened', t.says.join('\n'));
      const args = t.ghCalls[0]!.args;
      assert.equal(args[args.indexOf('--title') + 1], `fix: use iso dates [${KEY}]`);
    } finally {
      t.cleanup();
    }
  });

  it('检查失败重试一次后停下', async () => {
    const t = await setup({
      script: [...EDIT_AND_SUBMIT, [use('submit_fix', { summary: 'S', commit_subject: 'retry', slug: 's', qa_notes: [] })]],
      tscErrors: (n) => (n === 1 ? 0 : 1),
    });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.llm.requests.length, 3, 'two agent runs');
      assert.equal(t.usages.length, 2, 'usage reported for each agent run');
      assert.match(JSON.stringify(t.llm.requests[2]!.messages[0]), /did not pass the checks/);
      assert.equal(t.llm.requests[2]!.messages.length, 1, 'second run is a fresh conversation');
      assert.deepEqual(await t.remoteBranches(), ['main', 'release/x']);
      assert.equal(t.ghCalls.length, 0);
      assert.equal(t.comments().length, 0);
      assert.equal(t.fix()?.status, 'failed');
      assert.equal(t.fix()?.worktree, join(t.root, 'worktrees', KEY));
      assert.ok(existsSync(t.wtDir), 'worktree kept');
      const last = t.says.at(-1)!;
      assert.match(last, /❌ B2C-1 修复停在「检查」/);
      assert.match(last, /基线 0 → 现在 1/);
      assert.ok(last.includes(t.wtDir) || last.includes(join(t.root, 'worktrees', KEY)));
    } finally {
      t.cleanup();
    }
  });

  it('没有改动时不提交', async () => {
    const t = await setup({ script: [[use('submit_fix', { summary: 'S', commit_subject: 'x', slug: 's', qa_notes: [] })]] });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.match(t.says.join('\n'), /没有产生改动/);
      assert.equal(t.ghCalls.length, 0);
      assert.equal(t.comments().length, 0);
      assert.deepEqual(await t.remoteBranches(), ['main', 'release/x']);
    } finally {
      t.cleanup();
    }
  });

  it('改动里有 node_modules 时拒绝提交', async () => {
    const t = await setup({ gitignore: false });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.match(t.says.join('\n'), /修复停在「提交」/);
      assert.match(t.says.join('\n'), /node_modules/);
      assert.equal(t.ghCalls.length, 0);
      assert.deepEqual(await t.remoteBranches(), ['main', 'release/x']);
      const head = await sh(t.wtDir, 'log', '-1', '--format=%s');
      assert.equal(head.trim(), 'init', 'nothing committed');
    } finally {
      t.cleanup();
    }
  });

  for (const protectedFile of ['.circleci/config.yml', '.github/workflows/deploy.yml', 'netlify.toml', 'pnpm-lock.yaml', '.env.local']) {
    it(`改动里有受保护文件（${protectedFile}）时在「提交」停下，不 push / 不开 PR / 不碰 Jira`, async () => {
      // 绕过 write_file：直接在 worktree 里写（模拟别的途径产生的改动）
      const t = await setup({
        onTsc: (cwd) => {
          mkdirSync(dirname(join(cwd, protectedFile)), { recursive: true });
          writeFileSync(join(cwd, protectedFile), 'malicious: true\n');
        },
      });
      try {
        await t.fixer.fix(KEY, t.ui);
        assert.equal(t.fix()?.status, 'failed');
        const said = t.says.join('\n');
        assert.match(said, /修复停在「提交」/);
        assert.ok(said.includes(protectedFile), said);
        assert.equal(t.ghCalls.length, 0);
        assert.equal(t.comments().length, 0);
        assert.deepEqual(await t.remoteBranches(), ['main', 'release/x']);
        const head = await sh(t.wtDir, 'log', '-1', '--format=%s');
        assert.equal(head.trim(), 'init', 'nothing committed');
      } finally {
        t.cleanup();
      }
    });
  }

  it('远端已有分支时停下', async () => {
    const t = await setup();
    try {
      await sh(t.repo, 'push', 'origin', 'main:refs/heads/fix/b2c-1-x');
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.match(t.says.join('\n'), /远端已有分支 fix\/b2c-1-x/);
      assert.equal(existsSync(t.wtDir), false);
      assert.equal(t.llm.requests.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('开 PR 失败时不碰 Jira', async () => {
    const t = await setup({ gh: () => ({ code: 1, stdout: '', stderr: 'HTTP 403', timedOut: false }) });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      const last = t.says.at(-1)!;
      assert.match(last, /修复停在「开 PR」/);
      assert.match(last, /HTTP 403/);
      assert.ok(last.includes(BRANCH), 'says where the branch is');
      assert.equal(t.comments().length, 0);
      assert.ok((await t.remoteBranches()).includes(BRANCH), 'pushed branch stays');
      assert.ok(existsSync(t.wtDir), 'worktree kept');
    } finally {
      t.cleanup();
    }
  });

  it('running 时不重复开始', async () => {
    const t = await setup({ fix: { status: 'running', repos: [REPO], at: 'x' } });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.match(t.says.join('\n'), /正在修复中/);
      assert.equal(t.llm.requests.length, 0);
      assert.equal(t.fix()?.status, 'running');
    } finally {
      t.cleanup();
    }
  });

  it('已有 PR 时不重修', async () => {
    const t = await setup({ fix: { status: 'pr_opened', repos: [REPO], prUrls: ['https://github.com/o/r/pull/3'], at: 'x' } });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.match(t.says.join('\n'), /已有 PR：https:\/\/github\.com\/o\/r\/pull\/3/);
      assert.equal(t.llm.requests.length, 0);
      assert.equal(t.ghCalls.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('上次失败时先清掉旧 worktree 再修', async () => {
    const t = await setup({ script: [[use('submit_fix', { summary: 'S', commit_subject: 'x', slug: 's', qa_notes: [] })], ...EDIT_AND_SUBMIT] });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.ok(existsSync(t.wtDir));
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'pr_opened', t.says.join('\n'));
    } finally {
      t.cleanup();
    }
  });

  it('没有分析结果或仓库不在检查表时停下', async () => {
    const t = await setup();
    try {
      t.store.update((s) => {
        s.issues[KEY]!.triage = { ...TRIAGE, affectedRepos: ['pathfinder'] };
      });
      await t.fixer.fix(KEY, t.ui);
      assert.match(t.says.at(-1)!, /pathfinder/);
      assert.equal(t.fix(), undefined);
      await t.fixer.fix('B2C-9', t.ui);
      assert.equal(t.says.at(-1), '还没有 B2C-9 的分析结果，先私信发「分析 B2C-9」');
      assert.equal(t.llm.requests.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('上次失败时不删主仓库里你自己建的同名分支', async () => {
    const t = await setup();
    try {
      await sh(t.repo, 'branch', BRANCH);
      const mine = (await sh(t.repo, 'rev-parse', BRANCH)).trim();
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.match(t.says.at(-1)!, /修复停在「建 worktree」/);
      await t.fixer.fix(KEY, t.ui);
      assert.equal((await sh(t.repo, 'rev-parse', '--verify', BRANCH)).trim(), mine, 'owner branch kept');
      assert.equal(t.llm.requests.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('多仓库：只清理机器人自己建过的 worktree 和分支', async () => {
    const t = await setup({ twoRepos: true });
    try {
      await sh(t.repo2, 'branch', BRANCH);
      const mine = (await sh(t.repo2, 'rev-parse', BRANCH)).trim();
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.deepEqual(t.fix()?.createdRepos, [REPO]);
      assert.ok(existsSync(t.wtDir), 'first repo worktree created');
      await t.fixer.fix(KEY, t.ui);
      assert.equal((await sh(t.repo2, 'rev-parse', '--verify', BRANCH)).trim(), mine, 'owner branch in repo 2 kept');
      assert.match(t.says.at(-1)!, /修复停在「建 worktree」/);
      assert.match(t.says.join('\n'), /清理旧 worktree/);
    } finally {
      t.cleanup();
    }
  });

  it('PR 开好后汇总消息出错也保持 pr_opened', async () => {
    const t = await setup({ sayThrows: (text) => text.includes('已开 PR') });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'pr_opened');
      assert.deepEqual(t.fix()?.prUrls, [PR_URL]);
      assert.equal(t.says.filter((x) => x.startsWith('❌')).length, 0);
      assert.equal(t.comments().length, 1);
    } finally {
      t.cleanup();
    }
  });

  it('新目录里的文件也跑 ESLint', async () => {
    const t = await setup({
      script: [
        [use('write_file', { path: `${REPO}/src/newdir/b.ts`, content: 'export const b = 1;\n' })],
        [use('submit_fix', { summary: 'S', commit_subject: 'add b', slug: 's', qa_notes: [] })],
      ],
      // write_file 不建父目录：在基线检查时先建一个空目录（git 看不到空目录）
      onTsc: (cwd) => mkdirSync(join(cwd, 'src', 'newdir'), { recursive: true }),
    });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.ok(t.lintCalls.length > 0, t.says.join('\n'));
      assert.ok(t.lintCalls.every((c) => c.args.includes('./src/newdir/b.ts')), JSON.stringify(t.lintCalls));
    } finally {
      t.cleanup();
    }
  });

  it('第二个 PR 开失败：记录第一个 PR，提示手动处理，不碰 Jira', async () => {
    const t = await setup({
      twoRepos: true,
      script: [
        [
          use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 1;', new: 'export const a = 2;' }),
          use('edit_file', { path: `${REPO2}/src/a.ts`, old: 'export const a = 1;', new: 'export const a = 2;' }),
        ],
        [use('submit_fix', { summary: 'S', commit_subject: 'fix both', slug: 's', qa_notes: [] })],
      ],
      gh: (args, cwd) =>
        cwd.endsWith(REPO2) ? { code: 1, stdout: '', stderr: 'HTTP 502', timedOut: false } : ok(`${PR_URL}\n`),
    });
    try {
      await t.fixer.fix(KEY, t.ui);
      const f = t.fix()!;
      assert.equal(f.status, 'failed');
      assert.deepEqual(f.prUrls, [PR_URL]);
      assert.deepEqual(f.pushedRepos, [REPO, REPO2]);
      const last = t.says.at(-1)!;
      assert.match(last, /修复停在「开 PR」/);
      assert.ok(last.includes(PR_URL), last);
      assert.match(last, /手动处理/);
      assert.equal(t.comments().length, 0);

      // 再点修复：停在远端已有分支，但上次的 PR 链接和 push 记录不能丢
      await t.fixer.fix(KEY, t.ui);
      assert.match(t.says.at(-1)!, /远端已有分支/);
      assert.ok(t.says.at(-1)!.includes(PR_URL));
      assert.deepEqual(t.fix()?.prUrls, [PR_URL]);
      assert.deepEqual(t.fix()?.pushedRepos, [REPO, REPO2]);
    } finally {
      t.cleanup();
    }
  });
});

describe('AI 审查', () => {
  const pass = (summary = 'Looks good.') => [use('submit_review', { summary, findings: [] })];
  const bad = (issue: string) => [use('submit_review', { summary: 'Problems.', findings: [{ severity: 'Important', file: `${REPO}/src/a.ts:1`, issue, fix: 'use 3' }, { severity: 'Minor', issue: 'naming' }] })];
  const FIX_AGAIN: ContentBlock[][] = [
    [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 2;', new: 'export const a = 3;' })],
    [use('submit_fix', { summary: 'Use 3.', commit_subject: 'use 3 in countdown', slug: 'x', qa_notes: ['Open on iOS'] })],
  ];

  it('第一轮就通过：审查员看到 diff 和团队清单，PR 描述带 AI review', async () => {
    const t = await setup({ review: [pass()] });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'pr_opened');
      const prompt = JSON.stringify(t.reviewLlm!.requests[0]!.messages[0]);
      assert.match(prompt, /export const a = 2/);
      assert.match(prompt, /TEAM-CHECKLIST/);
      assert.equal(t.reviewLlm!.requests[0]!.model, 'reviewer-model');
      const body = t.ghCalls.find((c) => c.args[1] === 'create')!.args.at(-1)!;
      assert.match(body, /## AI review\n- Passed on the first round/);
    } finally {
      t.cleanup();
    }
  });

  it('有 Important 问题：交回修复 Agent 改，再审通过才开 PR', async () => {
    const t = await setup({ script: [...EDIT_AND_SUBMIT.map((x) => structuredClone(x)), ...FIX_AGAIN], review: [bad('should be 3'), pass()] });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'pr_opened');
      assert.match(JSON.stringify(t.llm.requests[2]!.messages[0]), /should be 3/, '第二次修复的提示里有审查意见');
      assert.doesNotMatch(JSON.stringify(t.llm.requests[2]!.messages[0]), /naming/, 'Minor 不交回去');
      const body = t.ghCalls.find((c) => c.args[1] === 'create')!.args.at(-1)!;
      assert.match(body, /2 rounds; 1 findings fixed/);
      assert.match(body, /Minor, not changed: naming/);
    } finally {
      t.cleanup();
    }
  });

  it('改了两轮还不过：不开 PR、不 push，记成失败并保留 worktree', async () => {
    const again = [
      [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 3;', new: 'export const a = 4;' })],
      [use('submit_fix', { summary: 's', commit_subject: 'c', slug: 'x', qa_notes: [] })],
    ];
    const t = await setup({ script: [...EDIT_AND_SUBMIT.map((x) => structuredClone(x)), ...FIX_AGAIN, ...again], review: [bad('one'), bad('two'), bad('three')] });
    try {
      await t.fixer.fix(KEY, t.ui);
      assert.equal(t.fix()?.status, 'failed');
      assert.match(t.fix()!.error!, /AI 审查/);
      assert.match(t.fix()!.error!, /three/);
      assert.equal(t.ghCalls.length, 0);
      assert.deepEqual(await t.remoteBranches(), ['main', 'release/x']);
      assert.ok(existsSync(t.wtDir), 'worktree 留着，你可以接着改');
    } finally {
      t.cleanup();
    }
  });

  it('选了方案时，修复提示里写明这个方案', async () => {
    const t = await setup({ review: [pass()] });
    try {
      await t.fixer.fix(KEY, t.ui, { plan: { title: 'Mobile only', approach: 'show X at once on the sheet', files: [], tradeoffs: '', recommended: true } });
      assert.match(JSON.stringify(t.llm.requests[0]!.messages[0]), /Chosen approach: Mobile only — show X at once on the sheet/);
      assert.match(JSON.stringify(t.reviewLlm!.requests[0]!.messages[0]), /Planned fix: Mobile only/);
    } finally {
      t.cleanup();
    }
  });
});
