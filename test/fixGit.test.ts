import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { realExec, type Exec, type ExecResult } from '../src/fix/exec.js';
import {
  addWorktree,
  changedFiles,
  commitAll,
  currentBranch,
  defaultBranch,
  diffStat,
  fetchOrigin,
  pushBranch,
  remoteFixBranches,
  removeWorktree,
  slugify,
} from '../src/fix/git.js';

const ID = ['-c', 'user.email=test@test.com', '-c', 'user.name=Test'];

/** 跑一条 fixture 用的 git 命令；非 0 退出码直接让测试失败（不能静默吞掉）。 */
async function sh(cwd: string, ...args: string[]): Promise<string> {
  const r = await realExec('git', [...ID, ...args], { cwd, timeoutMs: 30_000 });
  assert.equal(r.code, 0, `fixture: git ${args.join(' ')} failed (code ${r.code}): ${r.stderr}`);
  return r.stdout;
}

/**
 * 临时目录：bare 远端 + clone 成 repo，main 和 release/x 都已 push，
 * repo 停在 main，repo/node_modules/{lib,.tmp}。不依赖全局 init.defaultBranch。
 */
async function makeFixture(): Promise<{ root: string; remote: string; repo: string }> {
  const root = mkdtempSync(join(tmpdir(), 'fixgit-'));
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  await sh(root, 'init', '--bare', '--initial-branch=main', remote);
  await sh(root, 'clone', remote, repo);
  await sh(repo, 'checkout', '-B', 'main');
  writeFileSync(join(repo, 'README.md'), '# Test\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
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
  mkdirSync(join(repo, 'node_modules', '.tmp'));
  writeFileSync(join(repo, 'node_modules', '.tmp', 'build.json'), '{}');
  assert.equal((await sh(repo, 'branch', '--show-current')).trim(), 'main', 'fixture must end on main');
  return { root, remote, repo };
}

describe('git helpers', () => {
  describe('defaultBranch', () => {
    it('读 origin/HEAD 指向的分支，去掉 origin/', async () => {
      const { root, repo } = await makeFixture();
      try {
        // 指向非 main 的分支，保证不是靠兜底值通过
        await sh(repo, 'remote', 'set-head', 'origin', 'release/x');
        assert.equal(await defaultBranch(realExec, repo), 'release/x');
        await sh(repo, 'remote', 'set-head', 'origin', '--auto');
        assert.equal(await defaultBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('origin/HEAD 不存在时返回 main', async () => {
      const root = mkdtempSync(join(tmpdir(), 'fixgit-'));
      try {
        const repo = join(root, 'repo');
        await sh(root, 'init', '--initial-branch=trunk', repo);
        assert.equal(await defaultBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('remoteFixBranches', () => {
    it('返回远端 fix/<key>- 开头的分支，不区分大小写', async () => {
      const { root, repo } = await makeFixture();
      try {
        await sh(repo, 'push', 'origin', 'main:refs/heads/fix/b2c-1-old');
        await sh(repo, 'push', 'origin', 'main:refs/heads/fix/b2c-10-other');
        await fetchOrigin(realExec, repo);
        assert.deepEqual(await remoteFixBranches(realExec, repo, 'B2C-1'), ['fix/b2c-1-old']);
        assert.deepEqual(await remoteFixBranches(realExec, repo, 'B2C-2'), []);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('slugify', () => {
    it('转小写，替换非字母数字为连字符，合并，截断', () => {
      assert.equal(slugify('Fix NaN on iOS Safari!!'), 'fix-nan-on-ios-safari');
      assert.equal(slugify(''), 'fix');
      assert.equal(slugify('a'.repeat(50)), 'a'.repeat(40));
      assert.equal(slugify('!!!'), 'fix');
      assert.equal(slugify('---abc---'), 'abc');
    });
  });

  describe('addWorktree', () => {
    it('从基础分支建 worktree，链接 node_modules，不影响主仓库分支', async () => {
      const { root, repo } = await makeFixture();
      try {
        const mainHeadBefore = (await sh(repo, 'rev-parse', 'HEAD')).trim();
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/test-1', 'release/x');

        assert.equal(await currentBranch(realExec, wtDir), 'fix/test-1');
        const wtHead = (await sh(wtDir, 'rev-parse', 'HEAD')).trim();
        const releaseHead = (await sh(repo, 'rev-parse', 'origin/release/x')).trim();
        assert.equal(wtHead, releaseHead);

        const libLink = join(wtDir, 'node_modules', 'lib');
        assert.ok(lstatSync(join(wtDir, 'node_modules')).isDirectory());
        assert.ok(lstatSync(libLink).isSymbolicLink());
        assert.equal(readlinkSync(libLink), join(repo, 'node_modules', 'lib'));
        assert.ok(!existsSync(join(wtDir, 'node_modules', '.tmp')));

        // 主仓库（主人的工作目录）分支和 HEAD 都不能变
        assert.equal(await currentBranch(realExec, repo), 'main');
        assert.equal((await sh(repo, 'rev-parse', 'HEAD')).trim(), mainHeadBefore);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('分支已存在时抛错，带 stderr', async () => {
      const { root, repo } = await makeFixture();
      try {
        await assert.rejects(
          addWorktree(realExec, repo, join(root, 'wt'), 'release/x', 'main'),
          // stderr 可能是本地化的（主人的 Mac 是中文 git），不按英文文案匹配
          (err: Error) => err.message.length > 0 && err.message.length <= 300,
        );
        assert.equal(await currentBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('changedFiles', () => {
    it('新目录里的文件逐个列出（不是只给目录名）', async () => {
      const { root, repo } = await makeFixture();
      try {
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/b2c-1-dirs', 'main');
        mkdirSync(join(wtDir, 'src', 'newdir'), { recursive: true });
        writeFileSync(join(wtDir, 'src', 'newdir', 'b.ts'), 'export const b = 1;\n');
        writeFileSync(join(wtDir, 'src', 'newdir', 'c.ts'), 'export const c = 1;\n');
        assert.deepEqual((await changedFiles(realExec, wtDir)).sort(), ['src/newdir/b.ts', 'src/newdir/c.ts']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('带空格和非 ASCII 的文件名原样返回（不带引号、不转义）', async () => {
      const { root, repo } = await makeFixture();
      try {
        mkdirSync(join(repo, 'src'));
        writeFileSync(join(repo, 'src', 'a b.ts'), 'export const a = 1;\n');
        writeFileSync(join(repo, 'src', '页面.ts'), 'export const b = 1;\n');
        writeFileSync(join(repo, 'README.md'), '# changed\n');
        assert.deepEqual((await changedFiles(realExec, repo)).sort(), ['README.md', 'src/a b.ts', 'src/页面.ts']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('重命名只返回新路径（含空格 / 非 ASCII）', async () => {
      const { root, repo } = await makeFixture();
      try {
        await sh(repo, 'mv', 'README.md', '说明 文档.md');
        assert.deepEqual(await changedFiles(realExec, repo), ['说明 文档.md']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('提交和 push', () => {
    it('worktree 里改文件 → changedFiles → commitAll → pushBranch → diffStat', async () => {
      const { root, remote, repo } = await makeFixture();
      try {
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/b2c-1-test', 'release/x');
        writeFileSync(join(wtDir, 'release.txt'), 'changed\n');

        assert.deepEqual(await changedFiles(realExec, wtDir), ['release.txt']);

        const sha = await commitAll(realExec, wtDir, 'fix: change release [B2C-1]');
        assert.match(sha, /^[0-9a-f]{4,12}$/);
        assert.deepEqual(await changedFiles(realExec, wtDir), []);
        const committed = await sh(wtDir, 'show', '--name-only', '--format=', 'HEAD');
        assert.equal(committed.trim(), 'release.txt');

        await pushBranch(realExec, wtDir, 'fix/b2c-1-test');
        const heads = await sh(root, 'ls-remote', '--heads', remote);
        assert.ok(heads.includes('refs/heads/fix/b2c-1-test'));

        const stat = await diffStat(realExec, wtDir, 'release/x');
        assert.ok(stat.includes('release.txt'), stat);
        assert.equal(await currentBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('changedFiles 处理重命名，取新文件名', async () => {
      const { root, repo } = await makeFixture();
      try {
        await sh(repo, 'mv', 'README.md', 'README2.md');
        assert.deepEqual(await changedFiles(realExec, repo), ['README2.md']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('diffStat 基础分支不存在时抛错', async () => {
      const { root, repo } = await makeFixture();
      try {
        await assert.rejects(diffStat(realExec, repo, 'no-such-base'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('removeWorktree', () => {
    it('清理 worktree 目录和本地分支', async () => {
      const { root, repo } = await makeFixture();
      try {
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/test-1', 'main');
        await removeWorktree(realExec, repo, wtDir, 'fix/test-1');
        assert.ok(!existsSync(wtDir));
        assert.equal((await sh(repo, 'branch', '--list', 'fix/test-1')).trim(), '');
        assert.equal(await currentBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('分支不存在时不报错', async () => {
      const { root, repo } = await makeFixture();
      try {
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/test-1', 'main');
        await removeWorktree(realExec, repo, wtDir, 'fix/never-created');
        assert.ok(!existsSync(wtDir));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('分支删不掉（例如被主仓库检出）时抛错，而不是静默吞掉', async () => {
      const { root, repo } = await makeFixture();
      try {
        const wtDir = join(root, 'wt');
        await addWorktree(realExec, repo, wtDir, 'fix/test-1', 'main');
        await assert.rejects(removeWorktree(realExec, repo, wtDir, 'main'));
        assert.equal(await currentBranch(realExec, repo), 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('exec 约定', () => {
    function recorder(fail?: (args: string[]) => boolean): { exec: Exec; calls: { cmd: string; args: string[]; cwd: string; timeoutMs: number }[] } {
      const calls: { cmd: string; args: string[]; cwd: string; timeoutMs: number }[] = [];
      const exec: Exec = async (cmd, args, opts): Promise<ExecResult> => {
        calls.push({ cmd, args, ...opts });
        if (fail?.(args)) return { code: 128, stdout: '', stderr: 'E'.repeat(1000), timedOut: false };
        if (args.includes('rev-parse')) return { code: 0, stdout: 'abc1234\n', stderr: '', timedOut: false };
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      };
      return { exec, calls };
    }

    it('每次都是 git -C <dir> ...，超时 120_000ms，从不带 --force 推送', async () => {
      const { exec, calls } = recorder();
      const root = mkdtempSync(join(tmpdir(), 'fixgit-'));
      try {
        await currentBranch(exec, '/r');
        await defaultBranch(exec, '/r');
        await fetchOrigin(exec, '/r');
        await remoteFixBranches(exec, '/r', 'B2C-1');
        await addWorktree(exec, join(root, 'repo'), join(root, 'wt'), 'fix/b2c-1-x', 'main');
        await removeWorktree(exec, '/r', '/w', 'fix/b2c-1-x');
        await changedFiles(exec, '/w');
        await commitAll(exec, '/w', 'fix: x [B2C-1]');
        await pushBranch(exec, '/w', 'fix/b2c-1-x');
        await diffStat(exec, '/w', 'main');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      assert.ok(calls.length >= 10);
      for (const c of calls) {
        assert.equal(c.cmd, 'git');
        assert.equal(c.args[0], '-C', `missing -C: ${c.args.join(' ')}`);
        assert.equal(c.timeoutMs, 120_000);
      }
      const push = calls.find((c) => c.args.includes('push'));
      assert.deepEqual(push?.args.slice(2), ['push', '-u', 'origin', 'fix/b2c-1-x']);
      const wtAdd = calls.find((c) => c.args.includes('worktree') && c.args.includes('add'));
      assert.deepEqual(wtAdd?.args.slice(2), ['worktree', 'add', '-b', 'fix/b2c-1-x', join(root, 'wt'), 'origin/main']);
      const diff = calls.find((c) => c.args.includes('diff'));
      assert.deepEqual(diff?.args.slice(2), ['diff', '--stat', 'origin/main...HEAD']);
    });

    it('失败时抛 Error，消息带 stderr 前 300 字', async () => {
      const { exec } = recorder(() => true);
      for (const run of [
        () => currentBranch(exec, '/r'),
        () => fetchOrigin(exec, '/r'),
        () => remoteFixBranches(exec, '/r', 'K'),
        () => addWorktree(exec, '/r', '/w', 'b', 'main'),
        () => removeWorktree(exec, '/r', '/w'),
        () => changedFiles(exec, '/w'),
        () => commitAll(exec, '/w', 'm'),
        () => pushBranch(exec, '/w', 'b'),
        () => diffStat(exec, '/w', 'main'),
      ]) {
        await assert.rejects(run, (err: Error) => err.message.includes('E'.repeat(300)) && !err.message.includes('E'.repeat(301)));
      }
    });
  });
});
