import type { Exec } from '../fix/exec.js';

/** 读 PR 用到的 gh 调用；全部是参数数组，不经过 shell */

const GH_TIMEOUT_MS = 60_000;

/** gh pr view 里的作者：机器人是 `app/<name>` + is_bot（不带 [bot] 后缀） */
export interface GhAuthor {
  login: string;
  is_bot?: boolean;
}

export interface PrView {
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefName: string;
  author?: { login: string };
  mergeCommit?: { oid: string } | null;
  reviews: { id: string; author?: GhAuthor; authorAssociation?: string; body: string; state: string }[];
  comments: { id: string; author?: GhAuthor; authorAssociation?: string; body: string }[];
  /** check run（name / conclusion）和 commit status（context / state）混在一起 */
  statusCheckRollup: { name?: string; context?: string; conclusion?: string | null; state?: string }[];
}

export interface InlineComment {
  id: number;
  user?: { login: string; type?: string };
  author_association?: string;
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

const isBot = (login?: string, bot?: boolean) => !!bot || /\[bot\]$/i.test(login ?? '') || (login ?? '').startsWith('app/');
/** 只听仓库里的人：外部评论者不能让机器人改代码（CI 会带着密钥构建） */
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const trusted = (association?: string) => !association || TRUSTED.has(association.toUpperCase());

/** 仓库里的其他人（不是 PR 作者、不是机器人）留的、有内容的意见 */
export function feedbackItems(v: PrView, inline: InlineComment[]): Feedback[] {
  const me = v.author?.login;
  const other = (login: string | undefined, bot: boolean | undefined, association: string | undefined) =>
    !!login && login !== me && !isBot(login, bot) && trusted(association);
  return [
    ...v.reviews
      .filter((r) => r.body.trim() && other(r.author?.login, r.author?.is_bot, r.authorAssociation))
      .map((r) => ({ id: `review:${r.id}`, by: r.author!.login, body: r.body })),
    ...v.comments
      .filter((c) => c.body.trim() && other(c.author?.login, c.author?.is_bot, c.authorAssociation))
      .map((c) => ({ id: `comment:${c.id}`, by: c.author!.login, body: c.body })),
    ...inline
      .filter((c) => c.body.trim() && other(c.user?.login, c.user?.type === 'Bot', c.author_association))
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
  // matching-refs 按前缀列出全部 tag（--paginate 取完所有页），不依赖 tags 接口的排序
  const r = await gh('gh', ['api', '--paginate', `repos/${slug}/git/matching-refs/tags/${prefix}`, '--jq', '.[].ref'], { cwd, timeoutMs: GH_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`gh api matching-refs 失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const latest = r.stdout
    .split('\n')
    .map((l) => l.trim().replace(/^refs\/tags\//, ''))
    .filter((n) => n.startsWith(prefix))
    .sort()
    .at(-1);
  if (!latest) return undefined;
  const cmp = await ghJson<{ status: string }>(gh, ['api', `repos/${slug}/compare/${sha}...${latest}`], cwd);
  if (cmp.status !== 'ahead' && cmp.status !== 'identical') return undefined;
  const status = await ghJson<{ state: string }>(gh, ['api', `repos/${slug}/commits/${latest}/status`], cwd);
  return { tag: latest, state: status.state };
}

/**
 * 你自己开的、分支是 fix/<KEY>-* 的 PR，用来把你修的单接回跟进流程。
 * 只认交接简报（since）之后开的、还开着的，或者 since 之后合并的；以前修复用过的分支（exclude）不认。
 * 机器人开 PR 也用你的 gh 账号，所以不能只看作者：否则会把打回前那次已合并的 PR 接回来。
 */
export async function findOwnerPr(
  gh: Exec,
  slug: string,
  key: string,
  cwd: string,
  o: { since: string; exclude: string[] },
): Promise<{ url: string; branch: string } | undefined> {
  const prs = await ghJson<{ url: string; headRefName: string; state: string; createdAt?: string; mergedAt?: string | null }[]>(
    gh,
    ['pr', 'list', '--repo', slug, '--author', '@me', '--state', 'all', '--search', key, '--json', 'url,headRefName,state,createdAt,mergedAt', '--limit', '20'],
    cwd,
  );
  const prefix = `fix/${key.toLowerCase()}-`;
  const since = Date.parse(o.since);
  const excluded = new Set(o.exclude.map((b) => b.toLowerCase()));
  const after = (t?: string | null) => !!t && Date.parse(t) > since;
  const hit = prs.find(
    (p) =>
      p.headRefName.toLowerCase().startsWith(prefix) &&
      !excluded.has(p.headRefName.toLowerCase()) &&
      parsePrUrl(p.url) &&
      ((p.state === 'OPEN' && after(p.createdAt)) || (p.state === 'MERGED' && after(p.mergedAt))),
  );
  return hit ? { url: hit.url, branch: hit.headRefName } : undefined;
}
