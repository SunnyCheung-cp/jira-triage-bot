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
  /** CircleCI 在提交上写的 context（每个环境的部署 job） */
  ci: Record<DeployEnv, string>;
  /** 冒烟检查的页面路径 */
  paths: string[];
}

/** 每个仓库的 tag 前缀和冒烟页面（见各仓库 .circleci/config.yml） */
const CT_CI = { dev: 'ci/circleci: build-dev-ct', staging: 'ci/circleci: build-staging-ct' };
export const DEPLOY_REPOS: Record<string, { prefix: Record<DeployEnv, string>; ci: Record<DeployEnv, string>; paths: string[] }> = {
  'career-takes-web': { prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, ci: CT_CI, paths: ['/', '/pricing'] },
  // pathfinder-web 还有 QuickTakes 的 build-dev / build-staging，只认 -ct 的
  'pathfinder-web': { prefix: { dev: 'dev-ct-v', staging: 'staging-ct-v' }, ci: CT_CI, paths: ['/career/'] },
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
  // CircleCI 只认 [a-z]? 的后缀
  if (next > 'z'.charCodeAt(0)) throw new Error(`今天的 ${prefix} tag 已经用到 z 了，明天再发或手动处理`);
  return `${base}${String.fromCharCode(next)}`;
}

export interface CommitStatus {
  context: string;
  state: string;
  updated_at: string;
  target_url?: string | null;
}

/**
 * 这次部署的 CircleCI 结果：statuses 来自合并后的 commit status（每个 context 只有最新一条），
 * 只认这个环境的 context，而且是打 tag 之后更新的。同一个提交重复打 tag 时，上次的 success 还挂在提交上，不能算。
 */
export function ciState(statuses: CommitStatus[], context: string, pushedAt: string): { state: 'pending' | 'success' | 'failure'; url?: string } {
  const since = Date.parse(pushedAt);
  const s = statuses.find((x) => x.context === context && Date.parse(x.updated_at) >= since);
  if (!s) return { state: 'pending' };
  const url = s.target_url ? { url: s.target_url } : {};
  if (s.state === 'success') return { state: 'success', ...url };
  if (s.state === 'failure' || s.state === 'error') return { state: 'failure', ...url };
  return { state: 'pending', ...url };
}

/** 这些文件变了才会改变页面（只改文档不会换 JS 文件名，冒烟检查不能等它变） */
export function buildChanged(files: string[]): boolean {
  return files.some((f) => !/(^|\/)(README|CLAUDE)\.md$|^docs\/|^\.claude\/|\.md$/i.test(f));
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
  /** 这些提交里有会改变页面的文件 */
  changed: boolean;
}

export interface RepoStatus {
  repo: DeployRepo;
  head: string;
  env: Record<DeployEnv, EnvStatus>;
  /** 本地分支和远端的关系（本地不存在或未设置上游时为 undefined） */
  localVsRemote?: 'up-to-date' | 'ahead' | 'behind' | 'diverged';
  /** 本地落后/领先/分歧的提交数 */
  localDiff?: { ahead: number; behind: number };
}

/** 分支头和各环境最新 tag 的差距 */
export async function deployStatus(gh: Exec, r: DeployRepo, cwd: string): Promise<RepoStatus> {
  const head = (await ghJson<{ commit: { sha: string } }>(gh, ['api', `repos/${r.slug}/branches/${encodeURIComponent(r.branch)}`], cwd)).commit.sha;
  const env = {} as Record<DeployEnv, EnvStatus>;
  for (const e of ['dev', 'staging'] as const) {
    const tag = (await listTags(gh, r.slug, r.prefix[e], cwd)).at(-1);
    if (!tag) {
      env[e] = { pending: [{ sha: head, message: '（这个环境还没有 tag）' }], changed: true };
      continue;
    }
    const cmp = await ghJson<{ status: string; commits: { sha: string; commit: { message: string } }[]; files?: { filename: string }[] }>(gh, ['api', `repos/${r.slug}/compare/${tag}...${head}`], cwd);
    const ahead = cmp.status === 'ahead' || cmp.status === 'diverged';
    env[e] = {
      tag,
      pending: ahead ? cmp.commits.map((c) => ({ sha: c.sha, message: c.commit.message.split('\n')[0]! })) : [],
      // compare 最多返回 300 个文件；拿不到文件列表时按会变处理
      changed: ahead && (cmp.files ? buildChanged(cmp.files.map((f) => f.filename)) || cmp.files.length >= 300 : true),
    };
  }

  // 检查本地分支和远端的关系
  let localVsRemote: RepoStatus['localVsRemote'];
  let localDiff: RepoStatus['localDiff'];
  try {
    const repoPath = `${cwd}/${r.repo}`;
    // 先 fetch 一下，确保远端信息是最新的
    await gh('git', ['-C', repoPath, 'fetch', 'origin', r.branch], { cwd: repoPath, timeoutMs: 60_000 });

    // 检查本地分支是否存在
    const branchCheck = await gh('git', ['-C', repoPath, 'rev-parse', '--verify', r.branch], { cwd: repoPath, timeoutMs: 10_000 });
    if (branchCheck.code !== 0) {
      // 本地分支不存在，跳过检查
      localVsRemote = undefined;
    } else {
      // 比较本地分支和远端分支
      const revList = await gh('git', ['-C', repoPath, 'rev-list', '--left-right', '--count', `${r.branch}...origin/${r.branch}`], { cwd: repoPath, timeoutMs: 10_000 });
      if (revList.code === 0) {
        const [ahead = '0', behind = '0'] = revList.stdout.trim().split(/\s+/);
        const aheadNum = parseInt(ahead, 10);
        const behindNum = parseInt(behind, 10);

        if (aheadNum === 0 && behindNum === 0) {
          localVsRemote = 'up-to-date';
        } else if (aheadNum > 0 && behindNum === 0) {
          localVsRemote = 'ahead';
          localDiff = { ahead: aheadNum, behind: 0 };
        } else if (aheadNum === 0 && behindNum > 0) {
          localVsRemote = 'behind';
          localDiff = { ahead: 0, behind: behindNum };
        } else {
          localVsRemote = 'diverged';
          localDiff = { ahead: aheadNum, behind: behindNum };
        }
      }
    }
  } catch {
    // 检查失败时静默跳过
    localVsRemote = undefined;
  }

  return { repo: r, head, env, localVsRemote, localDiff };
}
