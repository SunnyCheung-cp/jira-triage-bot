import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runLint, runTypecheck } from '../fix/checks.js';
import type { Exec } from '../fix/exec.js';
import { addDetachedWorktreeAt, fetchOrigin, removeWorktree } from '../fix/git.js';
import type { DeployEnv } from './deploy.js';
import type { DeployTarget } from './run.js';

/** 两个仓库必须一样的 env 变量（大促窗口、优惠码、promotion_id） */
export const SHARED_ENV_KEYS = ['VITE_NEW_YEAR_SALE_START_DATE', 'VITE_NEW_YEAR_SALE_END_DATE', 'VITE_NEW_YEAR_SALE_PROMO_CODE', 'VITE_PROMOTION_ID'];

/** CircleCI 部署时下载的 env 文件（.circleci/config.yml）；prod 只读，用在上线检查 */
const ENV_FILES: Record<DeployEnv | 'prod', { 'career-takes-web': string; 'pathfinder-web': string }> = {
  dev: {
    'career-takes-web': 's3://s3-dev-edkey-environment-variables/env_vars_careertakes_web.env',
    'pathfinder-web': 's3://s3-dev-edkey-environment-variables/env_vars_careertakes_web_career.env',
  },
  staging: {
    'career-takes-web': 's3://s3-staging-edkey-environment-variables/env_vars_careertakes_web.env',
    'pathfinder-web': 's3://s3-staging-edkey-environment-variables/env_vars_careertakes_web_career.env',
  },
  prod: {
    'career-takes-web': 's3://s3-prod-edkey-environment-variables/env_vars_careertakes_web.env',
    'pathfinder-web': 's3://s3-prod-edkey-environment-variables/env_vars_careertakes_web_career.env',
  },
};

/** 读 S3 上的 env 文件（只读，需要本机有 AWS 凭证）；读不到返回 undefined */
export async function readEnvFile(exec: Exec, env: DeployEnv | 'prod', repo: 'career-takes-web' | 'pathfinder-web', cwd: string): Promise<string | undefined> {
  const r = await exec('aws', ['s3', 'cp', ENV_FILES[env][repo], '-'], { cwd, timeoutMs: 60_000 }).catch(() => undefined);
  return r?.code === 0 ? r.stdout : undefined;
}

function parseEnv(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    m.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  return m;
}

/** 两份 env 里共享变量不一致的地方（一边没设也算） */
export function envMismatch(a: string, b: string, keys = SHARED_ENV_KEYS): string[] {
  const ea = parseEnv(a);
  const eb = parseEnv(b);
  return keys.filter((k) => ea.get(k) !== eb.get(k)).map((k) => `${k}：${ea.get(k) ?? '（没设）'} ≠ ${eb.get(k) ?? '（没设）'}`);
}

export interface PrecheckDeps {
  exec: Exec;
  gh: Exec;
  workspaceDir: string;
  worktreesDir: string;
}

export interface PrecheckResult {
  /** 要你决定继续还是停的问题 */
  problems: string[];
  /** 只是告诉你（例如没检查 env） */
  notes: string[];
  /** 这次的 typecheck 错误数（下次部署对比用） */
  errors: Record<string, number>;
}

/**
 * 部署前检查：typecheck 错误数不比上次部署多、这次改动的文件 ESLint 没错、两个仓库共享的 env 一致、目标分支上还有没合并的 PR。
 * 在 detached worktree 里跑（不动主仓库）；只读 S3、只读 GitHub。
 */
export async function runPrechecks(d: PrecheckDeps, env: DeployEnv, targets: (DeployTarget & { prevTag?: string })[], prevErrors: Record<string, number>): Promise<PrecheckResult> {
  const out: PrecheckResult = { problems: [], notes: [], errors: {} };
  for (const t of targets) {
    const repo = t.repo.repo;
    const repoDir = join(d.workspaceDir, repo);
    const wt = join(d.worktreesDir, `deploy-${repo}`);
    try {
      await fetchOrigin(d.exec, repoDir);
      // 上次部署的 tag 不一定在分支历史里，单独取一次（只更新 refs/tags，不动工作区）
      await d.exec('git', ['-C', repoDir, 'fetch', 'origin', '--tags', '--quiet'], { cwd: repoDir, timeoutMs: 120_000 });
      if (existsSync(wt)) await removeWorktree(d.exec, repoDir, wt);
      await addDetachedWorktreeAt(d.exec, repoDir, wt, t.sha);
      const tc = await runTypecheck(d.exec, repo, wt);
      if (!tc.ok) out.problems.push(`${repo}：typecheck 跑不起来（${tc.error ?? '未知错误'}）`);
      else {
        out.errors[repo] = tc.total;
        const prev = prevErrors[repo];
        if (prev !== undefined && tc.total > prev) out.problems.push(`${repo}：typecheck 错误 ${prev} → ${tc.total}（比上次部署多）`);
        else out.notes.push(`${repo}：typecheck ${tc.total} 个错误${prev === undefined ? '（第一次记录）' : `（上次 ${prev}）`}`);
      }
      if (t.prevTag) {
        const diff = await d.exec('git', ['-C', wt, 'diff', '--name-only', `${t.prevTag}...HEAD`], { cwd: wt, timeoutMs: 60_000 });
        if (diff.code !== 0) out.notes.push(`${repo}：拿不到 ${t.prevTag} 以来的改动，这次没跑 ESLint`);
        const files = diff.code === 0 ? diff.stdout.split('\n').filter((f) => f && existsSync(join(wt, f))) : [];
        if (files.length) {
          const lint = await runLint(d.exec, wt, files);
          if (!lint.ok) out.problems.push(`${repo}：这次改动的文件 ESLint 有错：\n${lint.errors.slice(0, 5).join('\n')}`);
        }
      }
    } catch (err) {
      out.problems.push(`${repo}：预检出错（${err instanceof Error ? err.message : String(err)}）`);
    } finally {
      if (existsSync(wt)) await removeWorktree(d.exec, repoDir, wt).catch(() => undefined);
    }
    const prs = await d.gh('gh', ['pr', 'list', '--repo', t.repo.slug, '--base', t.repo.branch, '--state', 'open', '--json', 'number,title,url'], { cwd: d.workspaceDir, timeoutMs: 60_000 });
    if (prs.code === 0) {
      const open = JSON.parse(prs.stdout) as { number: number; title: string; url: string }[];
      if (open.length) out.notes.push(`${repo}：还有 ${open.length} 个没合并的 PR 指向 ${t.repo.branch}（不会带上）：${open.slice(0, 3).map((p) => `<${p.url}|#${p.number}>`).join(' ')}`);
    }
  }

  // 两个 ct 仓库共享的 env：读 S3（需要本机有 AWS 凭证）
  const [ct, pf] = await Promise.all([readEnvFile(d.exec, env, 'career-takes-web', d.workspaceDir), readEnvFile(d.exec, env, 'pathfinder-web', d.workspaceDir)]);
  if (ct === undefined || pf === undefined) out.notes.push(`没检查 ${env} 的 env（读不到 S3，本机可能没有 AWS 凭证）`);
  else {
    const diff = envMismatch(ct, pf);
    if (diff.length) out.problems.push(`${env} 上两个仓库的 env 不一致：\n${diff.join('\n')}`);
    else out.notes.push(`${env} 两个仓库的大促时间 / 优惠码 / promotion_id 一致`);
  }
  return out;
}
