import type { Exec } from '../fix/exec.js';
import { ciState, ENV_HOST, listTags, nextTagName, scriptAsset, type CommitStatus, type DeployEnv, type DeployRepo } from './deploy.js';

export interface DeployDeps {
  gh: Exec;
  cwd: string;
  fetchText: (url: string) => Promise<{ status: number; text: string }>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** 进度（发在部署线程里） */
  say: (text: string) => Promise<void>;
  /** CircleCI 失败步骤的日志（没有 token 时返回 undefined） */
  ciLog?: (jobUrl: string) => Promise<string | undefined>;
}

export interface DeployTarget {
  repo: DeployRepo;
  sha: string;
  /** 这次有新提交：部署后页面的 JS 文件名应该变（同一个提交重新部署时不会变） */
  expectChange: boolean;
}

export type EnvResult =
  | { ok: true; tags: { repo: string; tag: string }[] }
  | { ok: false; repo: string; tag?: string; stage: 'tag' | 'ci' | 'smoke'; reason: string; url?: string; log?: string };

const CI_TIMEOUT_MS = 30 * 60_000;
const SMOKE_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 60_000;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function pageAsset(d: DeployDeps, url: string): Promise<{ status: number; asset?: string }> {
  const r = await d.fetchText(url).catch(() => ({ status: 0, text: '' }));
  const asset = scriptAsset(r.text);
  return { status: r.status, ...(asset ? { asset } : {}) };
}

/**
 * 把一个环境部署好：记下页面现在的 JS → 用 GitHub API 在目标提交上建 tag → 等 CircleCI（只认打 tag 之后的状态）
 * → 冒烟检查（页面 200，有新提交时等 JS 文件名变了）。任何一步失败就停，返回失败的仓库和原因。
 */
export async function deployEnv(d: DeployDeps, env: DeployEnv, targets: DeployTarget[], date: string): Promise<EnvResult> {
  const host = ENV_HOST[env];
  const tagged: { t: DeployTarget; tag: string; pushedAt: string; before?: string }[] = [];
  for (const t of targets) {
    const before = (await pageAsset(d, `${host}${t.repo.paths[0]}`)).asset;
    let tag: string | undefined;
    try {
      tag = nextTagName(t.repo.prefix[env], date, await listTags(d.gh, t.repo.slug, t.repo.prefix[env], d.cwd));
      const pushedAt = d.now().toISOString();
      const r = await d.gh('gh', ['api', `repos/${t.repo.slug}/git/refs`, '-f', `ref=refs/tags/${tag}`, '-f', `sha=${t.sha}`], { cwd: d.cwd, timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `code ${r.code}`);
      tagged.push({ t, tag, pushedAt, ...(before ? { before } : {}) });
      await d.say(`🏷 ${t.repo.repo}：打了 \`${tag}\`（${t.sha.slice(0, 7)}），等 CircleCI…`);
    } catch (err) {
      return { ok: false, repo: t.repo.repo, ...(tag ? { tag } : {}), stage: 'tag', reason: `打 tag 失败：${errMsg(err)}` };
    }
  }

  // CircleCI：每分钟查一次，所有仓库都成功才往下走
  const waiting = new Set(tagged);
  const start = d.now().getTime();
  while (waiting.size) {
    for (const w of [...waiting]) {
      // 合并后的 status：每个 context 只有最新的一条（逐条的 statuses 接口会同时返回旧的 pending）
      const statuses = await d.gh('gh', ['api', `repos/${w.t.repo.slug}/commits/${w.t.sha}/status`], { cwd: d.cwd, timeoutMs: 60_000 })
        .then((r) => (r.code === 0 ? ((JSON.parse(r.stdout) as { statuses?: CommitStatus[] }).statuses ?? []) : []))
        .catch(() => [] as CommitStatus[]);
      const ci = ciState(statuses, w.t.repo.ci[env], w.pushedAt);
      if (ci.state === 'success') {
        waiting.delete(w);
        await d.say(`✅ ${w.t.repo.repo}：CircleCI 部署完成（${w.tag}）`);
      } else if (ci.state === 'failure') {
        const log = ci.url ? await d.ciLog?.(ci.url).catch(() => undefined) : undefined;
        return { ok: false, repo: w.t.repo.repo, tag: w.tag, stage: 'ci', reason: 'CircleCI 部署失败', ...(ci.url ? { url: ci.url } : {}), ...(log ? { log } : {}) };
      }
    }
    if (!waiting.size) break;
    if (d.now().getTime() - start > CI_TIMEOUT_MS) {
      const w = [...waiting][0]!;
      return { ok: false, repo: w.t.repo.repo, tag: w.tag, stage: 'ci', reason: `等了 ${CI_TIMEOUT_MS / 60_000} 分钟 CircleCI 还没结果` };
    }
    await d.sleep(POLL_MS);
  }

  // 冒烟：每个页面 200；有新提交时，第一个页面的 JS 要换成新的
  for (const w of tagged) {
    const smokeStart = d.now().getTime();
    for (;;) {
      const pages = await Promise.all(w.t.repo.paths.map(async (p) => ({ p, ...(await pageAsset(d, `${host}${p}`)) })));
      const bad = pages.find((x) => x.status !== 200);
      const fresh = !w.t.expectChange || !w.before || pages[0]!.asset !== w.before;
      if (!bad && fresh) break;
      if (d.now().getTime() - smokeStart > SMOKE_TIMEOUT_MS) {
        const reason = bad ? `${host}${bad.p} 返回 ${bad.status || '打不开'}` : `${host}${w.t.repo.paths[0]} 还是旧版本（${w.before}），可能是 CloudFront 缓存没刷新`;
        return { ok: false, repo: w.t.repo.repo, tag: w.tag, stage: 'smoke', reason: `冒烟检查没过：${reason}` };
      }
      await d.sleep(POLL_MS);
    }
    await d.say(`🔎 ${w.t.repo.repo}：${w.t.repo.paths.map((p) => `${host}${p}`).join('、')} 正常`);
  }
  return { ok: true, tags: tagged.map((w) => ({ repo: w.t.repo.repo, tag: w.tag })) };
}
