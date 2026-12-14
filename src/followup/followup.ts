import type { Exec } from '../fix/exec.js';
import { logger } from '../logger.js';
import type { FixFollowup, Store } from '../store.js';
import { failedChecks, feedbackItems, inlineComments, parsePrUrl, prView, stagingDeploy, type Feedback } from './gh.js';

export interface FollowupDeps {
  store: Store;
  gh: Exec;
  /** gh 的工作目录（不依赖具体仓库，给个存在的目录就行） */
  workspaceDir: string;
  /** 仓库的 staging tag 前缀；没有就不判断 STG */
  stagingPrefix: (repo: string) => string | undefined;
  onFeedback(key: string, pr: { url: string; repo: string; branch: string }, items: Feedback[]): Promise<void>;
  onChecksFailed(key: string, url: string, names: string[]): Promise<void>;
  onMerged(key: string, url: string): Promise<void>;
  onClosed(key: string, url: string): Promise<void>;
  onStaging(key: string, deploys: { repo: string; tag: string }[]): Promise<void>;
  onStagingFailed(key: string, tag: string): Promise<void>;
  /** 这个 PR 自动处理的轮数到上限了，新意见交给你 */
  onRoundCap(key: string, url: string, items: Feedback[]): Promise<void>;
}

/** 每个 PR 最多自动处理几轮意见（防止和 review 机器人来回 push） */
export const MAX_FOLLOWUP_ROUNDS = 3;

const empty = (): FixFollowup => ({ seen: [], checks: [], merged: {}, closed: [] });

/**
 * 跟进机器人自己开的 PR：别人的新意见 → 跟进修复；检查失败 → 通知；合并 → 等 staging tag 部署成功 → STG 动作。
 * 状态先记下再调回调：回调出错也不会重复处理同一件事。
 */
export function createFollowup(d: FollowupDeps): { check(): Promise<void> } {
  const patch = (key: string, fn: (f: FixFollowup) => void) =>
    d.store.update((s) => {
      const fix = s.issues[key]?.fix;
      if (fix) fn((fix.followup ??= empty()));
    });
  const current = (key: string) => d.store.get().issues[key]?.fix?.followup ?? empty();

  async function checkIssue(key: string, urls: string[], branch: string): Promise<void> {
    for (const url of urls) {
      const pr = parsePrUrl(url);
      if (!pr) throw new Error(`不是 GitHub PR 链接：${url}`);
      const f = current(key);
      if (f.merged[url] || f.closed.includes(url)) continue;
      const v = await prView(d.gh, url, d.workspaceDir);
      if (v.state === 'MERGED') {
        const sha = v.mergeCommit?.oid;
        if (!sha) continue;
        patch(key, (x) => void (x.merged[url] = sha));
        await d.onMerged(key, url);
        continue;
      }
      if (v.state === 'CLOSED') {
        patch(key, (x) => void x.closed.push(url));
        await d.onClosed(key, url);
        continue;
      }
      const fresh = feedbackItems(v, await inlineComments(d.gh, url, d.workspaceDir)).filter((i) => !f.seen.includes(i.id));
      if (fresh.length) {
        const rounds = f.rounds?.[url] ?? 0;
        patch(key, (x) => {
          x.seen.push(...fresh.map((i) => i.id));
          if (rounds < MAX_FOLLOWUP_ROUNDS) (x.rounds ??= {})[url] = rounds + 1;
        });
        if (rounds < MAX_FOLLOWUP_ROUNDS) await d.onFeedback(key, { url, repo: pr.repo, branch: v.headRefName || branch }, fresh);
        else if (!f.capNotified?.includes(url)) {
          patch(key, (x) => void (x.capNotified ??= []).push(url));
          await d.onRoundCap(key, url, fresh);
        }
      }
      const failed = failedChecks(v).filter((n) => !f.checks.includes(n));
      if (failed.length) {
        patch(key, (x) => void x.checks.push(...failed));
        await d.onChecksFailed(key, url, failed);
      }
    }

    // 所有 PR 都合并了，才看 STG
    const f = current(key);
    if (!urls.every((u) => f.merged[u])) return;
    const deploys: { repo: string; tag: string }[] = [];
    for (const url of urls) {
      const pr = parsePrUrl(url)!;
      const prefix = d.stagingPrefix(pr.repo);
      if (!prefix) return;
      const dep = await stagingDeploy(d.gh, pr.slug, f.merged[url]!, prefix, d.workspaceDir);
      if (!dep) return;
      if (dep.state === 'failure' || dep.state === 'error') {
        if (f.stgFailedTag !== dep.tag) {
          patch(key, (x) => void (x.stgFailedTag = dep.tag));
          await d.onStagingFailed(key, dep.tag);
        }
        return;
      }
      if (dep.state !== 'success') return;
      deploys.push({ repo: pr.repo, tag: dep.tag });
    }
    // 做完才记下：评论 / 改状态失败时下次跟进再试（onStaging 自己保证不重复发评论）
    await d.onStaging(key, deploys);
    patch(key, (x) => void (x.stgDoneAt = new Date().toISOString()));
  }

  return {
    async check() {
      const open = Object.entries(d.store.get().issues).filter(([, r]) => r.fix?.status === 'pr_opened' && r.fix.prUrls?.length && !r.fix.followup?.stgDoneAt);
      for (const [key, rec] of open) {
        try {
          await checkIssue(key, rec.fix!.prUrls!, rec.fix!.branch ?? '');
        } catch (err) {
          logger.warn({ err, key }, '跟进 PR 出错');
        }
      }
    },
  };
}

/** 上 STG 后发给 QA 的英文评论（固定模板，不调模型） */
export function stagingComment(deploys: { repo: string; tag: string }[], qaNotes: string[] = [], cases = ''): string {
  const where = deploys.map((d) => `${d.repo}: ${d.tag}`).join(', ');
  const notes = qaNotes.map((n) => n.trim()).filter(Boolean);
  const head = notes.length
    ? `This fix is now on STG (${where}). Please verify:\n${notes.map((n) => `- ${n}`).join('\n')}`
    : `This fix is now on STG (${where}). Please verify on STG.`;
  // release 文档里这张单的 QA 用例
  return cases ? `${head}\n\n${cases}` : head;
}
