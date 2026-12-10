import type { Exec } from '../fix/exec.js';

/** 部署：dev / staging 都靠在 release 分支上打 tag，CircleCI 按 tag 部署。生产环境永远手动 */

export type DeployEnv = 'dev' | 'staging';

export interface DeployRepo {
  repo: string;
  /** GitHub owner/repo */
  slug: string;
  /** release 分支（= FIX_BASE_<REPO>） */
  branch: string;
  prefix: Record<DeployEnv, string>;
  /** 冒烟检查的页面路径 */
  paths: string[];
}

/** 每个仓库的 tag 前缀和冒烟页面（见各仓库 .circleci/config.yml） */
export const DEPLOY_REPOS: Record<string, { prefix: Record<DeployEnv, string>; paths: string[] }> = {
  'career-takes-web': { prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, paths: ['/', '/pricing'] },
  'pathfinder-web': { prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, paths: ['/career/'] },
};

export const ENV_HOST: Record<DeployEnv, string> = { dev: 'https://dev.careertakes.ai', staging: 'https://staging.careertakes.ai' };

const GH_TIMEOUT = 60_000;

async function ghJson<T>(gh: Exec, args: string[], cwd: string): Promise<T> {
  const r = await gh('gh', args, { cwd, timeoutMs: GH_TIMEOUT });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} 失败：${(r.stderr || r.stdout).trim().slice(0, 300) || `code ${r.code}`}`);
  return JSON.parse(r.stdout) as T;
}

/** 同一天第一次不带后缀，之后 a、b、c…（和现在手动打 tag 的习惯一样） */
export function nextTagName(prefix: string, date: string, existing: string[]): string {
  const base = `${prefix}${date}`;
  const used = existing.filter((t) => t.startsWith(base)).map((t) => t.slice(base.length));
  if (!used.length) return base;
  const letters = used.filter((u) => /^[a-z]$/.test(u)).map((u) => u.charCodeAt(0));
  const next = letters.length ? Math.max(...letters) + 1 : 'a'.charCodeAt(0);
  return `${base}${String.fromCharCode(next)}`;
}

export interface CommitStatus {
  context: string;
  state: string;
  updated_at: string;
  target_url?: string | null;
}

/**
 * 这次部署的 CircleCI 结果：只看这个环境的 context（build-dev-* / build-staging-*），而且是打 tag 之后更新的。
 * 同一个提交重复打 tag 时，上次的 success 还挂在提交上，不能算。
 */
export function ciState(statuses: CommitStatus[], env: DeployEnv, pushedAt: string): { state: 'pending' | 'success' | 'failure'; url?: string } {
  const since = Date.parse(pushedAt);
  const mine = statuses.filter((s) => s.context.toLowerCase().includes(env) && Date.parse(s.updated_at) >= since);
  const failed = mine.find((s) => s.state === 'failure' || s.state === 'error');
  if (failed) return { state: 'failure', ...(failed.target_url ? { url: failed.target_url } : {}) };
  if (mine.length && mine.every((s) => s.state === 'success')) return { state: 'success', ...(mine[0]!.target_url ? { url: mine[0]!.target_url } : {}) };
  return { state: 'pending', ...(mine[0]?.target_url ? { url: mine[0].target_url } : {}) };
}

/** 页面引用的入口 JS（部署后文件名里的 hash 会变） */
export function scriptAsset(html: string): string | undefined {
  return /<script[^>]+src="([^"]+\.js)"/.exec(html)?.[1];
}

/** 提交信息里的 B2C 任务号（去重，按出现顺序） */
export function commitKeys(messages: string[]): string[] {
  return [...new Set(messages.flatMap((m) => m.match(/\bB2C-\d+\b/g) ?? []))];
}

/** 某个前缀的全部 tag 名（matching-refs，--paginate 取完） */
export async function listTags(gh: Exec, slug: string, prefix: string, cwd: string): Promise<string[]> {
  const r = await gh('gh', ['api', '--paginate', `repos/${slug}/git/matching-refs/tags/${prefix}`, '--jq', '.[].ref'], { cwd, timeoutMs: GH_TIMEOUT });
  if (r.code !== 0) throw new Error(`gh api matching-refs 失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout
    .split('\n')
    .map((l) => l.trim().replace(/^refs\/tags\//, ''))
    .filter((n) => n.startsWith(prefix))
    .sort();
}

export interface EnvStatus {
  /** 最新的 tag；没有为 undefined */
  tag?: string;
  /** 分支头还没部署的提交（tag 之后的） */
  pending: { sha: string; message: string }[];
}

export interface RepoStatus {
  repo: DeployRepo;
  head: string;
  env: Record<DeployEnv, EnvStatus>;
}

/** 分支头和各环境最新 tag 的差距 */
export async function deployStatus(gh: Exec, r: DeployRepo, cwd: string): Promise<RepoStatus> {
  const head = (await ghJson<{ commit: { sha: string } }>(gh, ['api', `repos/${r.slug}/branches/${encodeURIComponent(r.branch)}`], cwd)).commit.sha;
  const env = {} as Record<DeployEnv, EnvStatus>;
  for (const e of ['dev', 'staging'] as const) {
    const tag = (await listTags(gh, r.slug, r.prefix[e], cwd)).at(-1);
    if (!tag) {
      env[e] = { pending: [{ sha: head, message: '（这个环境还没有 tag）' }] };
      continue;
    }
    const cmp = await ghJson<{ status: string; commits: { sha: string; commit: { message: string } }[] }>(gh, ['api', `repos/${r.slug}/compare/${tag}...${head}`], cwd);
    env[e] = { tag, pending: cmp.status === 'ahead' || cmp.status === 'diverged' ? cmp.commits.map((c) => ({ sha: c.sha, message: c.commit.message.split('\n')[0]! })) : [] };
  }
  return { repo: r, head, env };
}
