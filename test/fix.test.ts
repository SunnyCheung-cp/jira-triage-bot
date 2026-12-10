import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { autoFixGate, evaluateAutoFix } from '../src/fix/gate.js';
import { resetInterruptedFixes } from '../src/fix/pipeline.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { parseFixBases } from '../src/fix/repos.js';
import type { TriageSummary } from '../src/types.js';
import type { Exec } from '../src/fix/exec.js';
import { parseTsErrors, runTypecheck, runLint, compareChecks } from '../src/fix/checks.js';

describe('parseFixBases', () => {
  it('按仓库读 env', () => {
    const result = parseFixBases({
      FIX_BASE_PATHFINDER_WEB: 'release/x',
      FIX_BASE_CAREER_TAKES_WEB: 'main',
      OTHER: 'y',
    });
    assert.deepEqual(result, {
      'pathfinder-web': 'release/x',
      'career-takes-web': 'main',
    });
  });

  it('未配的仓库不出现', () => {
    const result = parseFixBases({ FIX_BASE_PATHFINDER_WEB: 'release/x' });
    assert.deepEqual(result, { 'pathfinder-web': 'release/x' });
  });

  it('空环境返回空对象', () => {
    assert.deepEqual(parseFixBases({}), {});
  });
});

describe('autoFixGate', () => {
  const baseTriage: TriageSummary = {
    issueKey: 'B2C-1',
    title: 't',
    issueType: 'Bug',
    priority: 'High',
    status: 'To Do',
    trigger: '新评论',
    symptom: 's',
    rootCause: 'r',
    fixPlan: 'f',
    impact: 'i',
    recommendation: 'fix',
    recommendationReason: 'why',
    effort: 'S',
    risk: '低',
    confidence: '高',
    affectedRepos: ['pathfinder-web'],
    openQuestions: [],
  };

  it('门槛全部满足才自动修', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(result.ok);
    if (result.ok) {
      assert.equal(result.repo, 'pathfinder-web');
    }
  });

  it('confidence 不是高则不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, confidence: '中' },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /置信度/);
    }
  });

  it('effort 不是 S 则不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, effort: 'M' },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /工作量/);
    }
  });

  it('risk 不是低则不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, risk: '中' },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /风险/);
    }
  });

  it('涉及多个仓库不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, affectedRepos: ['pathfinder-web', 'career-takes-web'] },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /多个仓库/);
    }
  });

  it('未知仓库不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, affectedRepos: ['unknown-repo'] },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /unknown-repo/);
    }
  });

  it('本地分支与基础分支不同则不满足', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: true,
      localBranch: 'feat/x',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /本地在/);
      assert.match(result.reason, /feat\/x/);
    }
  });

  it('已有 running 状态的修复不满足', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: true,
      localBranch: 'main',
      base: 'main',
      fix: { status: 'running', repos: ['pathfinder-web'], at: '2026-12-08T00:00:00Z' },
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /修复中/);
    }
  });

  it('已有 pr_opened 状态的修复不满足，reason 含 PR 链接', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: true,
      localBranch: 'main',
      base: 'main',
      fix: {
        status: 'pr_opened',
        repos: ['pathfinder-web'],
        at: '2026-12-08T00:00:00Z',
        prUrls: ['https://github.com/x/y/pull/123'],
      },
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /已有 PR/);
      assert.match(result.reason, /123/);
    }
  });

  it('已有 failed 状态的修复不满足', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: true,
      localBranch: 'main',
      base: 'main',
      fix: { status: 'failed', repos: ['pathfinder-web'], at: '2026-12-08T00:00:00Z', error: 'x' },
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /失败/);
    }
  });

  it('recommendation 不是 fix 不满足', () => {
    const result = autoFixGate({
      triage: { ...baseTriage, recommendation: 'defer' },
      autoFix: true,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /建议/);
    }
  });

  it('AUTO_FIX 关时提示符合条件', () => {
    const result = autoFixGate({
      triage: baseTriage,
      autoFix: false,
      localBranch: 'main',
      base: 'main',
    });
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.match(result.reason, /符合自动修复条件/);
      assert.match(result.reason, /AUTO_FIX/);
    }
  });
});

describe('parseTsErrors', () => {
  it('按文件计数', () => {
    const output = `
src/a.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.
src/a.ts(10,5): error TS2345: Argument of type 'null' is not assignable to parameter of type 'string'.
src/b.tsx(3,4): error TS7006: Parameter 'x' implicitly has an 'any' type.
some other line
    `;
    const result = parseTsErrors(output);
    assert.equal(result.get('src/a.ts'), 2);
    assert.equal(result.get('src/b.tsx'), 1);
    assert.equal(result.size, 2);
  });

  it('空输出返回空 Map', () => {
    const result = parseTsErrors('');
    assert.equal(result.size, 0);
  });
});

describe('runTypecheck', () => {
  it('code 0 返回 total 0', async () => {
    const fakeExec: Exec = async () => ({ code: 0, stdout: '', stderr: '', timedOut: false });
    const result = await runTypecheck(fakeExec, 'pathfinder-web', '/tmp/repo');
    assert.ok(result.ok);
    assert.equal(result.total, 0);
    assert.equal(result.byFile.size, 0);
  });

  it('code !== 0 且有错误解析出来返回 ok: true', async () => {
    const fakeExec: Exec = async () => ({
      code: 1,
      stdout: 'src/a.ts(1,2): error TS2322: ...\nsrc/b.ts(3,4): error TS7006: ...',
      stderr: '',
      timedOut: false,
    });
    const result = await runTypecheck(fakeExec, 'pathfinder-web', '/tmp/repo');
    assert.ok(result.ok);
    assert.equal(result.total, 2);
    assert.equal(result.byFile.get('src/a.ts'), 1);
    assert.equal(result.byFile.get('src/b.ts'), 1);
  });

  it('code !== 0 且没解析出错误返回 ok: false', async () => {
    const fakeExec: Exec = async () => ({
      code: 1,
      stdout: 'some output with no errors',
      stderr: '',
      timedOut: false,
    });
    const result = await runTypecheck(fakeExec, 'pathfinder-web', '/tmp/repo');
    assert.ok(!result.ok);
    assert.ok(result.error);
  });

  it('timedOut 返回 ok: false', async () => {
    const fakeExec: Exec = async () => ({
      code: 1,
      stdout: '',
      stderr: '',
      timedOut: true,
    });
    const result = await runTypecheck(fakeExec, 'pathfinder-web', '/tmp/repo');
    assert.ok(!result.ok);
    assert.match(result.error!, /超时/);
  });

  it('code 127 返回 ok: false', async () => {
    const fakeExec: Exec = async () => ({
      code: 127,
      stdout: '',
      stderr: 'command not found',
      timedOut: false,
    });
    const result = await runTypecheck(fakeExec, 'pathfinder-web', '/tmp/repo');
    assert.ok(!result.ok);
    assert.match(result.error!, /未找到/);
  });
});

describe('runLint', () => {
  it('只检查脚本文件', async () => {
    let receivedFiles: string[] = [];
    const fakeExec: Exec = async (cmd, args) => {
      receivedFiles = args.filter((arg) => !arg.startsWith('-'));
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    await runLint(fakeExec, '/tmp/repo', ['a.ts', 'README.md', 'b.tsx']);
    assert.ok(!receivedFiles.includes('./README.md'));
    assert.ok(receivedFiles.includes('./a.ts'));
    assert.ok(receivedFiles.includes('./b.tsx'));
  });

  it('文件名不能被当成 ESLint 参数：每个文件都加 ./ 前缀', async () => {
    let received: string[] = [];
    const fakeExec: Exec = async (_cmd, args) => {
      received = args;
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    const files = ['--config=x.mjs', '-c.js', 'src/a.ts', './src/b.ts'];
    await runLint(fakeExec, '/tmp/repo', files);
    const fixed = ['--no-install', 'eslint', '--format', 'json'];
    assert.deepEqual(received.slice(0, fixed.length), fixed);
    const fileArgs = received.slice(fixed.length);
    assert.deepEqual(fileArgs, ['./--config=x.mjs', './-c.js', './src/a.ts', './src/b.ts']);
    for (const a of fileArgs) assert.ok(!a.startsWith('-'), `file arg parsed as option: ${a}`);
  });

  it('只有非脚本文件时不调用 exec', async () => {
    let called = false;
    const fakeExec: Exec = async () => {
      called = true;
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    const result = await runLint(fakeExec, '/tmp/repo', ['README.md', 'package.json']);
    assert.ok(!called);
    assert.ok(result.ok);
    assert.equal(result.errors.length, 0);
  });

  it('ESLint 有 error (severity 2) 不通过', async () => {
    const fakeExec: Exec = async () => ({
      code: 1,
      stdout: JSON.stringify([
        {
          filePath: 'src/a.ts',
          messages: [{ line: 10, message: 'Missing semicolon', severity: 2 }],
        },
      ]),
      stderr: '',
      timedOut: false,
    });
    const result = await runLint(fakeExec, '/tmp/repo', ['src/a.ts']);
    assert.ok(!result.ok);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!, /src\/a\.ts:10/);
  });

  it('ESLint 只有 warning (severity 1) 通过', async () => {
    const fakeExec: Exec = async () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          filePath: 'src/a.ts',
          messages: [{ line: 10, message: 'Consider using const', severity: 1 }],
        },
      ]),
      stderr: '',
      timedOut: false,
    });
    const result = await runLint(fakeExec, '/tmp/repo', ['src/a.ts']);
    assert.ok(result.ok);
    assert.equal(result.errors.length, 0);
  });

  it('JSON 解析失败返回 ok: false', async () => {
    const fakeExec: Exec = async () => ({
      code: 1,
      stdout: 'invalid json',
      stderr: 'some error message here',
      timedOut: false,
    });
    const result = await runLint(fakeExec, '/tmp/repo', ['src/a.ts']);
    assert.ok(!result.ok);
    assert.ok(result.errors.length > 0);
    assert.match(result.errors[0]!, /some error/);
  });
});

describe('compareChecks', () => {
  it('基线 198 → 198 通过', () => {
    const baseline = {
      ok: true,
      total: 198,
      byFile: new Map([['src/a.ts', 100], ['src/b.ts', 98]]),
    };
    const after = {
      ok: true,
      total: 198,
      byFile: new Map([['src/a.ts', 100], ['src/b.ts', 98]]),
    };
    const result = compareChecks(baseline, after, ['src/c.ts'], { ok: true, errors: [] });
    assert.ok(result.ok);
  });

  it('基线 198 → 199 不通过', () => {
    const baseline = { ok: true, total: 198, byFile: new Map([['src/a.ts', 100]]) };
    const after = { ok: true, total: 199, byFile: new Map([['src/a.ts', 101]]) };
    const result = compareChecks(baseline, after, ['src/a.ts'], { ok: true, errors: [] });
    assert.ok(!result.ok);
    assert.match(result.summary, /198.*→.*199/);
  });

  it('改动文件里新增错误不通过', () => {
    const baseline = { ok: true, total: 198, byFile: new Map([['src/a.ts', 0], ['src/b.ts', 198]]) };
    const after = { ok: true, total: 198, byFile: new Map([['src/a.ts', 1], ['src/b.ts', 197]]) };
    const result = compareChecks(baseline, after, ['src/a.ts'], { ok: true, errors: [] });
    assert.ok(!result.ok);
    assert.match(result.summary, /src\/a\.ts/);
  });

  it('after.ok false 不通过', () => {
    const baseline = { ok: true, total: 198, byFile: new Map() };
    const after = { ok: false, total: 0, byFile: new Map(), error: 'timeout' };
    const result = compareChecks(baseline, after, [], { ok: true, errors: [] });
    assert.ok(!result.ok);
  });

  it('lint 不通过则不通过', () => {
    const baseline = { ok: true, total: 198, byFile: new Map() };
    const after = { ok: true, total: 198, byFile: new Map() };
    const result = compareChecks(baseline, after, [], { ok: false, errors: ['src/a.ts:10 error'] });
    assert.ok(!result.ok);
    assert.match(result.summary, /src\/a\.ts:10/);
  });

  it('summary 只显示前 20 条 ESLint 错误', () => {
    const baseline = { ok: true, total: 0, byFile: new Map() };
    const after = { ok: true, total: 0, byFile: new Map() };
    const errors = Array.from({ length: 30 }, (_, i) => `src/file${i}.ts:1 error`);
    const result = compareChecks(baseline, after, [], { ok: false, errors });
    assert.ok(!result.ok);
    const lines = result.summary.split('\n');
    const errorLines = lines.filter((line) => line.includes('src/file'));
    assert.ok(errorLines.length <= 20);
  });
});

describe('evaluateAutoFix', () => {
  const triage: TriageSummary = {
    issueKey: 'B2C-1',
    title: 't',
    issueType: 'Bug',
    priority: 'High',
    status: 'To Do',
    trigger: '新评论',
    symptom: 's',
    rootCause: 'r',
    fixPlan: 'f',
    impact: 'i',
    recommendation: 'fix',
    recommendationReason: 'why',
    effort: 'S',
    risk: '低',
    confidence: '高',
    affectedRepos: ['pathfinder-web'],
    openQuestions: [],
  };
  const gitExec = (branch: string, originHead = 'origin/main'): { exec: Exec; calls: string[][] } => {
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push(args);
      if (args.includes('--show-current')) return { code: 0, stdout: `${branch}\n`, stderr: '', timedOut: false };
      if (args.includes('symbolic-ref')) return { code: 0, stdout: `${originHead}\n`, stderr: '', timedOut: false };
      return { code: 1, stdout: '', stderr: 'unexpected', timedOut: false };
    };
    return { exec, calls };
  };

  it('本地分支等于配置的基础分支时通过', async () => {
    const { exec, calls } = gitExec('release/x');
    const r = await evaluateAutoFix({ triage, autoFix: true, bases: { 'pathfinder-web': 'release/x' }, workspaceDir: '/ws', exec });
    assert.deepEqual(r, { ok: true, repo: 'pathfinder-web' });
    assert.deepEqual(calls[0]?.slice(0, 2), ['-C', '/ws/pathfinder-web']);
  });

  it('没配基础分支时用 origin/HEAD', async () => {
    const { exec } = gitExec('develop');
    const r = await evaluateAutoFix({ triage, autoFix: true, bases: {}, workspaceDir: '/ws', exec });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /本地在 develop，修复基础是 main/);
  });

  it('多仓库时不调用 git', async () => {
    const { exec, calls } = gitExec('main');
    const r = await evaluateAutoFix({
      triage: { ...triage, affectedRepos: ['pathfinder-web', 'career-takes-web'] },
      autoFix: true,
      bases: {},
      workspaceDir: '/ws',
      exec,
    });
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
  });

  it('git 出错时不抛，给出原因', async () => {
    const exec: Exec = async () => ({ code: 128, stdout: '', stderr: 'not a git repository', timedOut: false });
    const r = await evaluateAutoFix({ triage, autoFix: true, bases: {}, workspaceDir: '/ws', exec });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /not a git repository/);
  });

  it('detached HEAD 不自动修', async () => {
    const { exec } = gitExec('');
    const r = await evaluateAutoFix({ triage, autoFix: true, bases: {}, workspaceDir: '/ws', exec });
    assert.equal(r.ok, false);
  });

  it('AUTO_FIX 关闭时提示符合条件', async () => {
    const { exec } = gitExec('main');
    const r = await evaluateAutoFix({ triage, autoFix: false, bases: {}, workspaceDir: '/ws', exec });
    assert.deepEqual(r, { ok: false, reason: '符合自动修复条件（AUTO_FIX 未开启）' });
  });
});

describe('resetInterruptedFixes', () => {
  it('把 running 改成 failed，保留其它字段', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'fix-reset-')), 'state.json'));
    store.update((s) => {
      s.issues['B2C-1'] = {
        updated: 'u',
        summary: 's',
        fix: { status: 'running', repos: ['pathfinder-web'], createdRepos: ['pathfinder-web'], branch: 'fix/B2C-1-x', worktree: '/w/B2C-1', at: 'a' },
      };
      s.issues['B2C-2'] = { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['pathfinder-web'], prUrls: ['https://p/1'], at: 'a' } };
      s.issues['B2C-3'] = { updated: 'u', summary: 's' };
    });
    assert.deepEqual(resetInterruptedFixes(store), ['B2C-1']);
    const f = store.get().issues['B2C-1']?.fix;
    assert.equal(f?.status, 'failed');
    assert.equal(f?.error, '进程重启，上次修复中断');
    assert.deepEqual(f?.createdRepos, ['pathfinder-web']);
    assert.equal(f?.branch, 'fix/B2C-1-x');
    assert.equal(f?.worktree, '/w/B2C-1');
    assert.equal(store.get().issues['B2C-2']?.fix?.status, 'pr_opened');
    assert.deepEqual(resetInterruptedFixes(store), []);
  });
});

describe('evaluateAutoFix 经办人', () => {
  it('不是我的任务只分析不自动修，也不读本地分支', async () => {
    let gitCalls = 0;
    const exec: Exec = async () => {
      gitCalls++;
      return { code: 0, stdout: 'main\n', stderr: '', timedOut: false };
    };
    const triage: TriageSummary = {
      issueKey: 'B2C-1', title: 't', issueType: 'Bug', priority: 'High', status: 'To Do', trigger: '新评论',
      symptom: 's', rootCause: 'r', fixPlan: 'f', impact: 'i', recommendation: 'fix', recommendationReason: 'why',
      effort: 'S', risk: '低', confidence: '高', affectedRepos: ['pathfinder-web'], openQuestions: [],
    };
    const r = await evaluateAutoFix({ triage, autoFix: true, bases: {}, workspaceDir: '/tmp', exec, assignedToMe: false });
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.reason, /不是你的任务/);
    assert.equal(gitCalls, 0);
  });
});

describe('重修的分支名', () => {
  it('没修过用原来的名字；打回后重修加 -r2、-r3', async () => {
    const { fixBranchName, blockingBranches } = await import('../src/fix/pipeline.js');
    assert.equal(fixBranchName('B2C-1', 'Pay X', []), 'fix/B2C-1-pay-x');
    assert.equal(fixBranchName('B2C-1', 'Pay X', [{ branch: 'fix/B2C-1-pay-x' }]), 'fix/B2C-1-r2-pay-x');
    assert.equal(fixBranchName('B2C-1', 'Pay X', [{ branch: 'a' }, { branch: 'b' }]), 'fix/B2C-1-r3-pay-x');
    assert.deepEqual(blockingBranches(['fix/B2C-1-pay-x', 'fix/B2C-1-other'], [{ branch: 'fix/B2C-1-pay-x' }]), ['fix/B2C-1-other']);
  });
});

describe('archiveFix', () => {
  it('打回后旧修复归档，可以重修；修复中的不动', async () => {
    const { archiveFix } = await import('../src/fix/pipeline.js');
    const done = { status: 'pr_opened' as const, repos: ['pathfinder-web'], branch: 'fix/B2C-1-x', prUrls: ['p'], at: 'a', followup: { seen: [], checks: [], merged: { p: 'abc1234' }, closed: [] } };
    const r = archiveFix({ updated: 'u', summary: 's', fix: done, sweptUpdated: 'u' });
    assert.equal(r.fix, undefined);
    assert.equal(r.sweptUpdated, undefined);
    const withPlan = archiveFix({ updated: 'u', summary: 's', fix: done, plan: { options: [], channel: 'D', ts: '1', doneAt: 'x', chosen: 0 } });
    assert.equal(withPlan.plan, undefined, '打回后上次选的方案作废');
    assert.deepEqual(r.fixHistory, [done]);
    const running = { updated: 'u', summary: 's', fix: { ...done, status: 'running' as const } };
    assert.deepEqual(archiveFix(running), running);
    assert.deepEqual(archiveFix({ updated: 'u', summary: 's' }), { updated: 'u', summary: 's' });
    const failed = { updated: 'u', summary: 's', fix: { status: 'failed' as const, repos: ['pathfinder-web'], createdRepos: ['pathfinder-web'], at: 'a', error: 'x' } };
    assert.deepEqual(archiveFix(failed), failed, '失败的修复留着：重修时要靠它清理 worktree');
    const open = { updated: 'u', summary: 's', fix: { ...done, prUrls: ['p', 'q'] } };
    assert.deepEqual(archiveFix(open), open, '还有没合并的 PR：不归档');
    const allDone = { ...open, fix: { ...open.fix, followup: { ...open.fix.followup, closed: ['q'] } } };
    assert.equal(archiveFix(allDone).fix, undefined, 'PR 都合并或关掉了：归档');
  });
});
