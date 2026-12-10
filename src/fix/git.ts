import { readdirSync, symlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Exec } from './exec.js';

const GIT_TIMEOUT_MS = 120_000;

/**
 * 执行 git 命令，失败抛 Error，消息带 stderr 前 300 字
 */
async function git(exec: Exec, dir: string, args: string[]): Promise<string> {
  const result = await exec('git', ['-C', dir, ...args], { cwd: dir, timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) {
    const msg = result.stderr.trim().slice(0, 300) || `git ${args[0]} failed with code ${result.code}`;
    throw new Error(msg);
  }
  return result.stdout;
}

/**
 * 获取当前分支名
 */
export async function currentBranch(exec: Exec, repoDir: string): Promise<string> {
  const output = await git(exec, repoDir, ['branch', '--show-current']);
  return output.trim();
}

/**
 * 获取默认分支名（从 origin/HEAD 推断，失败返回 'main'）
 */
export async function defaultBranch(exec: Exec, repoDir: string): Promise<string> {
  try {
    const output = await git(exec, repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const ref = output.trim();
    // 去掉 origin/ 前缀
    return ref.replace(/^origin\//, '');
  } catch {
    return 'main';
  }
}

/**
 * fetch origin
 */
export async function fetchOrigin(exec: Exec, repoDir: string): Promise<void> {
  await git(exec, repoDir, ['fetch', 'origin']);
}

/**
 * 列出远端以 fix/<key>- 开头的分支（不区分大小写）
 */
export async function remoteFixBranches(exec: Exec, repoDir: string, key: string): Promise<string[]> {
  const output = await git(exec, repoDir, ['ls-remote', '--heads', 'origin']);
  const lines = output.split('\n').filter((line) => line.trim());

  const branches: string[] = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1]) {
      const ref = parts[1];
      const branchName = ref.replace(/^refs\/heads\//, '');
      if (branchName.toLowerCase().startsWith(`fix/${key.toLowerCase()}-`)) {
        branches.push(branchName);
      }
    }
  }
  return branches;
}

/**
 * 字符串转 slug：小写、非字母数字换成连字符、合并、去首尾、最长 40，空时 'fix'
 */
export function slugify(raw: string): string {
  let slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length > 40) {
    slug = slug.slice(0, 40).replace(/-+$/, '');
  }

  return slug || 'fix';
}

/**
 * 添加 worktree，从基础分支建新分支，并链接 node_modules
 */
export async function addWorktree(
  exec: Exec,
  repoDir: string,
  wtDir: string,
  branch: string,
  base: string
): Promise<void> {
  // 只建新分支 + 新目录；不动主仓库的 HEAD / 当前分支
  await git(exec, repoDir, ['worktree', 'add', '-b', branch, wtDir, `origin/${base}`]);
  linkNodeModules(repoDir, wtDir);
}

/** 不建本地分支的 worktree（detached HEAD 在 origin/<ref>）：主仓库里同名的本地分支完全不碰 */
export async function addDetachedWorktree(exec: Exec, repoDir: string, wtDir: string, ref: string): Promise<void> {
  await git(exec, repoDir, ['worktree', 'add', '--detach', wtDir, `origin/${ref}`]);
  linkNodeModules(repoDir, wtDir);
}

/** detached worktree 在某个提交上（部署预检要检查的正是卡片上的那个提交） */
export async function addDetachedWorktreeAt(exec: Exec, repoDir: string, wtDir: string, commit: string): Promise<void> {
  await git(exec, repoDir, ['worktree', 'add', '--detach', wtDir, commit]);
  linkNodeModules(repoDir, wtDir);
}

/** 把 HEAD 推到远端分支（不 force，只能快进） */
export async function pushHeadTo(exec: Exec, wtDir: string, branch: string): Promise<void> {
  await git(exec, wtDir, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
}

function linkNodeModules(repoDir: string, wtDir: string): void {
  // 创建 node_modules 目录
  const wtNodeModules = join(wtDir, 'node_modules');
  mkdirSync(wtNodeModules, { recursive: true });

  // 链接主仓库的 node_modules，跳过 .tmp
  const repoNodeModules = join(repoDir, 'node_modules');
  try {
    const entries = readdirSync(repoNodeModules);
    for (const entry of entries) {
      if (entry === '.tmp') continue;
      const target = join(repoNodeModules, entry);
      const link = join(wtNodeModules, entry);
      symlinkSync(target, link);
    }
  } catch (err: any) {
    // node_modules 不存在时忽略
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * 删除 worktree 和本地分支
 */
export async function removeWorktree(
  exec: Exec,
  repoDir: string,
  wtDir: string,
  branch?: string
): Promise<void> {
  await git(exec, repoDir, ['worktree', 'remove', '--force', wtDir]);

  if (branch) {
    // 分支不存在不报错；存在但删不掉（如被检出）要抛错。不按 stderr 文案判断（git 可能是本地化的）
    const probe = await exec(
      'git',
      ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS },
    );
    if (probe.code === 0) {
      await git(exec, repoDir, ['branch', '-D', branch]);
    }
  }
}

/**
 * 获取已修改的文件列表（含未暂存和已暂存；-uall 把新目录展开成具体文件）。
 * 用 -z：路径不加引号、不转义（带空格 / 非 ASCII 的名字原样返回）；
 * 重命名 / 复制条目是 `XY 新路径\0原路径\0`，只保留新路径。
 */
export async function changedFiles(exec: Exec, wtDir: string): Promise<string[]> {
  const fields = (await git(exec, wtDir, ['status', '--porcelain', '-z', '-uall'])).split('\0');
  const files: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue; // 末尾的空字段
    const xy = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (xy.includes('R') || xy.includes('C')) i++; // 跳过原路径
  }
  return files;
}

/**
 * 提交所有改动，返回短 SHA
 */
export async function commitAll(exec: Exec, wtDir: string, message: string): Promise<string> {
  await git(exec, wtDir, ['add', '-A']);
  await git(exec, wtDir, ['commit', '-m', message]);
  const output = await git(exec, wtDir, ['rev-parse', '--short', 'HEAD']);
  return output.trim();
}

/**
 * 推送分支到远端
 */
export async function pushBranch(exec: Exec, wtDir: string, branch: string): Promise<void> {
  await git(exec, wtDir, ['push', '-u', 'origin', branch]);
}

/**
 * 获取 diff stat
 */
export async function diffStat(exec: Exec, wtDir: string, base: string): Promise<string> {
  return git(exec, wtDir, ['diff', '--stat', `origin/${base}...HEAD`]);
}

/** worktree 里还没提交的改动（含新文件），给 AI 审查看 */
export async function worktreeDiff(exec: Exec, wtDir: string): Promise<string> {
  // intent-to-add：新文件也出现在 diff 里（只改 worktree 自己的 index）
  await git(exec, wtDir, ['add', '-A', '-N']);
  return git(exec, wtDir, ['diff', 'HEAD']);
}
