import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { realExec, type Exec, type ExecResult } from '../src/fix/exec.js';
import { createFollowupFixer } from '../src/followup/agent.js';
import { ScriptedLlm, use } from './scriptedLlm.js';
import type { ContentBlock } from '../src/llm/types.js';

const KEY = 'B2C-1';
const REPO = 'pathfinder-web';
const BRANCH = `fix/${KEY}-x`;
const URL = 'https://github.com/o/pathfinder-web/pull/7';
const ID = ['-c', 'user.email=t@t.com', '-c', 'user.name=T'];
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const r = await realExec('git', [...ID, ...args], { cwd, timeoutMs: 30_000 });
  assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

async function setup(script: ContentBlock[][], tsc: (n: number) => number = () => 0) {
  const root = mkdtempSync(join(tmpdir(), 'fu-agent-'));
  const ws = join(root, 'ws');
  const remote = join(root, 'remote.git');
  const repo = join(ws, REPO);
  mkdirSync(ws);
  await sh(root, 'init', '--bare', '--initial-branch=main', remote);
  await sh(ws, 'clone', remote, repo);
  await sh(repo, 'checkout', '-B', 'main');
  await sh(repo, 'config', 'user.email', 't@t.com');
  await sh(repo, 'config', 'user.name', 'T');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  await sh(repo, 'add', '-A');
  await sh(repo, 'commit', '-m', 'init');
  await sh(repo, 'push', '-u', 'origin', 'main');
  // 修复 PR 的分支：已在远端，本地分支已在修复收尾时删掉
  await sh(repo, 'checkout', '-b', BRANCH);
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
  await sh(repo, 'commit', '-am', 'fix: a [B2C-1]');
  await sh(repo, 'push', '-u', 'origin', BRANCH);
  await sh(repo, 'checkout', 'main');
  await sh(repo, 'branch', '-D', BRANCH);

  let tscCalls = 0;
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === 'npx' && args.includes('tsc')) {
      const n = tsc(++tscCalls);
      return n ? { code: 2, stdout: Array.from({ length: n }, (_, i) => `src/a.ts(${i + 1},1): error TS1: bad`).join('\n'), stderr: '', timedOut: false } : ok();
    }
    if (cmd === 'npx' && args.includes('eslint')) return ok('[]');
    return realExec(cmd, args, opts);
  };
  const ghCalls: string[][] = [];
  const gh: Exec = async (_c, args) => {
    ghCalls.push(args);
    return ok();
  };
  const fixer = createFollowupFixer({
    llm: new ScriptedLlm(script),
    model: 'm',
    workspaceDir: ws,
    worktreesDir: join(root, 'worktrees'),
    limits: { maxTurns: 8, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
    exec,
    gh,
  });
  const remoteLog = async () => (await sh(root, '--git-dir', remote, 'log', '--format=%s', BRANCH)).trim().split('\n');
  const job = { key: KEY, pr: { url: URL, repo: REPO, branch: BRANCH }, items: [{ id: 'review:R1', by: 'dora', body: 'use 3 instead' }] };
  return { fixer, ghCalls, remoteLog, job, repo };
}

describe('createFollowupFixer', () => {
  it('按意见改代码：检查通过后提交并 push 到同一个分支，再回复 PR', async () => {
    const t = await setup([
      [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 2;', new: 'export const a = 3;' })],
      [use('submit_followup', { changed: true, reply: 'Changed it to 3.', commit_subject: 'use 3 for a' })],
    ]);
    const r = await t.fixer.respond(t.job);
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.deepEqual((await t.remoteLog())[0], 'fix: use 3 for a [B2C-1]');
    const comment = t.ghCalls.find((c) => c[0] === 'pr' && c[1] === 'comment')!;
    assert.equal(comment[2], URL);
    assert.match(comment[4]!, /^Changed it to 3\.\n\nUpdated in [0-9a-f]+\.$/);
    assert.equal((await sh(t.repo, 'branch', '--show-current')).trim(), 'main', '主仓库不切分支');
  });

  it('不碰主仓库里同名的本地分支（你在上面没 push 的提交还在）', async () => {
    const t = await setup([
      [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 2;', new: 'export const a = 3;' })],
      [use('submit_followup', { changed: true, reply: 'Done.', commit_subject: 'use 3 for a' })],
    ]);
    await sh(t.repo, 'checkout', '-b', BRANCH, `origin/${BRANCH}`);
    writeFileSync(join(t.repo, 'mine.txt'), 'local work\n');
    await sh(t.repo, 'add', 'mine.txt');
    await sh(t.repo, 'commit', '-m', 'my local tweak');
    await sh(t.repo, 'checkout', 'main');
    const r = await t.fixer.respond(t.job);
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.equal((await sh(t.repo, 'log', '-1', '--format=%s', BRANCH)).trim(), 'my local tweak');
    assert.equal((await t.remoteLog())[0], 'fix: use 3 for a [B2C-1]');
  });

  it('只回答问题：不提交、不 push，只发评论', async () => {
    const t = await setup([[use('submit_followup', { changed: false, reply: 'It is needed because X.' })]]);
    const r = await t.fixer.respond(t.job);
    assert.ok(!('error' in r));
    assert.deepEqual(await t.remoteLog(), ['fix: a [B2C-1]', 'init']);
    assert.equal(t.ghCalls.filter((c) => c[1] === 'comment').length, 1);
  });

  it('检查一直不过：不 push、不评论，返回原因', async () => {
    const t = await setup(
      [
        [use('edit_file', { path: `${REPO}/src/a.ts`, old: 'export const a = 2;', new: 'export const a = 3;' })],
        [use('submit_followup', { changed: true, reply: 'r', commit_subject: 's' })],
        [use('submit_followup', { changed: true, reply: 'r', commit_subject: 's' })],
      ],
      (n) => (n === 1 ? 0 : 1),
    );
    const r = await t.fixer.respond(t.job);
    assert.ok('error' in r);
    assert.match(r.error, /检查/);
    assert.deepEqual(await t.remoteLog(), ['fix: a [B2C-1]', 'init']);
    assert.equal(t.ghCalls.length, 0);
  });

  it('不是机器人的修复分支：直接拒绝', async () => {
    const t = await setup([]);
    const r = await t.fixer.respond({ ...t.job, pr: { ...t.job.pr, branch: 'feature/mine' } });
    assert.ok('error' in r);
    assert.equal(t.ghCalls.length, 0);
  });
});
