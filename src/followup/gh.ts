import type { Exec } from '../fix/exec.js';

/** 读 PR 用到的 gh 调用；全部是参数数组，不经过 shell */

const GH_TIMEOUT_MS = 60_000;

export interface PrView {
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefName: string;
  author?: { login: string };
  mergeCommit?: { oid: string } | null;
  reviews: { id: string; author?: { login: string }; body: string; state: string }[];
  comments: { id: string; author?: { login: string }; body: string }[];
  /** check run（name / conclusion）和 commit status（context / state）混在一起 */
  statusCheckRollup: { name?: string; context?: string; conclusion?: string | null; state?: string }[];
}

export interface InlineComment {
  id: number;
  user?: { login: string; type?: string };
  body: string;
  path?: string;
  line?: number | null;
}

/** 别人在 PR 上留的一条意见；id 带类型前缀，跨类型不会撞 */
export interface Feedback {
  id: string;
  by: string;
  body: string;
  /** 行内评论的位置 `path:line` */
  where?: string;
}

const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;

export function parsePrUrl(url: string): { slug: string; repo: string; number: number } | undefined {
  const m = PR_URL_RE.exec(url.trim());
  return m ? { slug: `${m[1]}/${m[2]}`, repo: m[2]!, number: Number(m[3]) } : undefined;
}

async function ghJson<T>(gh: Exec, args: string[], cwd: string): Promise<T> {
  const r = await gh('gh', args, { cwd, timeoutMs: GH_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} 失败：${(r.stderr || r.stdout).trim().slice(0, 300) || `code ${r.code}`}`);
  return JSON.parse(r.stdout) as T;
}

export function prView(gh: Exec, url: string, cwd: string): Promise<PrView> {
  if (!parsePrUrl(url)) throw new Error(`不是 GitHub PR 链接：${url}`);
  return ghJson<PrView>(gh, ['pr', 'view', url, '--json', 'state,headRefName,author,mergeCommit,reviews,comments,statusCheckRollup'], cwd);
}

export function inlineComments(gh: Exec, url: string, cwd: string): Promise<InlineComment[]> {
  const pr = parsePrUrl(url);
  if (!pr) throw new Error(`不是 GitHub PR 链接：${url}`);
  return ghJson<InlineComment[]>(gh, ['api', `repos/${pr.slug}/pulls/${pr.number}/comments?per_page=100`], cwd);
}

const isBot = (login?: string, type?: string) => type === 'Bot' || /\[bot\]$/i.test(login ?? '');

/** 别人（不是 PR 作者、不是机器人）留的、有内容的意见 */
export function feedbackItems(v: PrView, inline: InlineComment[]): Feedback[] {
  const me = v.author?.login;
  const other = (login?: string, type?: string) => !!login && login !== me && !isBot(login, type);
  return [
    ...v.reviews.filter((r) => r.body.trim() && other(r.author?.login)).map((r) => ({ id: `review:${r.id}`, by: r.author!.login, body: r.body })),
    ...v.comments.filter((c) => c.body.trim() && other(c.author?.login)).map((c) => ({ id: `comment:${c.id}`, by: c.author!.login, body: c.body })),
    ...inline
      .filter((c) => c.body.trim() && other(c.user?.login, c.user?.type))
      .map((c) => ({ id: `inline:${c.id}`, by: c.user!.login, body: c.body, ...(c.path ? { where: c.line ? `${c.path}:${c.line}` : c.path } : {}) })),
  ];
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

export function failedChecks(v: PrView): string[] {
  return v.statusCheckRollup
    .filter((c) => FAILED.has((c.conclusion ?? c.state ?? '').toUpperCase()))
    .map((c) => c.name ?? c.context ?? '?');
}

/**
 * 合并提交有没有部署到 STG：取最新的 staging tag（按名字，名字里有日期），包含这个提交就返回 tag 和它的部署状态
 * （CircleCI 写在 tag 提交上的 commit status：success / pending / failure）。
 */
export async function stagingDeploy(
  gh: Exec,
  slug: string,
  sha: string,
  prefix: string,
  cwd: string,
): Promise<{ tag: string; state: string } | undefined> {
  if (!SHA_RE.test(sha)) throw new Error(`提交号格式不对：${sha}`);
  const tags = await ghJson<{ name: string }[]>(gh, ['api', `repos/${slug}/tags?per_page=100`], cwd);
  const latest = tags
    .map((t) => t.name)
    .filter((n) => n.startsWith(prefix))
    .sort()
    .at(-1);
  if (!latest) return undefined;
  const cmp = await ghJson<{ status: string }>(gh, ['api', `repos/${slug}/compare/${sha}...${latest}`], cwd);
  if (cmp.status !== 'ahead' && cmp.status !== 'identical') return undefined;
  const status = await ghJson<{ state: string }>(gh, ['api', `repos/${slug}/commits/${latest}/status`], cwd);
  return { tag: latest, state: status.state };
}
