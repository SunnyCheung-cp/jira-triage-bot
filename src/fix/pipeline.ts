import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runAgent, type AgentLimits } from '../agent/loop.js';
import { isProtectedPath, Workspace } from '../agent/tools.js';
import { fixTools } from '../agent/writeTools.js';
import type { LlmClient, Usage } from '../llm/types.js';
import { logger } from '../logger.js';
import type { ReplyFlow, ReplyUi } from '../reply/flow.js';
import type { FixRecord, IssueRecord, Store } from '../store.js';
import type { FixOption } from '../types.js';
import { compareChecks, runLint, runTypecheck, type TypecheckBaseline } from './checks.js';
import { realExec, type Exec } from './exec.js';
import {
  addWorktree,
  changedFiles,
  commitAll,
  defaultBranch,
  diffStat,
  fetchOrigin,
  pushBranch,
  remoteFixBranches,
  removeWorktree,
  slugify,
  worktreeDiff,
} from './git.js';
import { blockingFindings, formatFindings, reviewChanges, reviewSection } from './review.js';
import { fixPrompt, fixSystemPrompt, parseSubmitFix, prBody, stripAttribution, SUBMIT_FIX_TOOL, type SubmitFix } from './prompts.js';
import { REPO_CHECKS } from './repos.js';

export { SUBMIT_FIX_TOOL } from './prompts.js';

export interface FixUi {
  say(text: string): Promise<void>;
}

export interface FixerOptions {
  store: Store;
  llm: LlmClient;
  model: string;
  /** CareerTakes 工作区根目录，各仓库是它下面的子目录 */
  workspaceDir: string;
  /** worktree 放这里：<worktreesDir>/<KEY>/<repo> */
  worktreesDir: string;
  /** 每个仓库的基础分支；没配用 origin/HEAD */
  bases: Record<string, string>;
  replyFlow: ReplyFlow;
  replyUi: (issueKey: string) => ReplyUi;
  limits: AgentLimits;
  /** 默认 realExec */
  exec?: Exec;
  /** gh 单独注入，测试里只替换它；默认 realExec */
  gh?: Exec;
  readReport?: (f: string) => Promise<string>;
  /** 每次修复 Agent 运行结束后报告 token 用量（重试那次也算） */
  onUsage?: (usage: Usage) => void;
  /** 开 PR 前的 AI 审查（另一个模型）；不给就不审 */
  reviewer?: { llm: LlmClient; model: string; checklist: () => Promise<string>; onUsage?: (usage: Usage) => void };
  /** 预算用完时返回原因：审查轮次之间再查一次，用完就停 */
  budgetBlocked?: () => string | undefined;
}

/** 按审查意见最多改几轮；还不过就不开 PR */
export const MAX_REVIEW_FIXES = 2;

interface CheckRun {
  ok: boolean;
  /** 至少一个仓库有改动 */
  any: boolean;
  summary: string;
  after: Record<string, number>;
}

const GH_TIMEOUT_MS = 120_000;
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 打回后重修：分支名加 -r2、-r3…，不和已经合并的旧分支撞名 */
export function fixBranchName(key: string, title: string, history: { branch?: string }[]): string {
  return history.length ? `fix/${key}-r${history.length + 1}-${slugify(title)}` : `fix/${key}-${slugify(title)}`;
}

/** 远端已有的 fix 分支里，除去以前修复（已归档）用过的，剩下的才挡住这次修复 */
export function blockingBranches(existing: string[], history: { branch?: string }[]): string[] {
  const old = new Set(history.map((h) => h.branch).filter(Boolean));
  return existing.filter((b) => !old.has(b));
}

/** QA 打回：上一次修复（PR 都已合并或关掉）归档到 fixHistory，这样可以重修 */
export function archiveFix(rec: IssueRecord): IssueRecord {
  // 只归档开过 PR 的；失败的记录留着，重修时靠它清理 worktree
  if (rec.fix?.status !== 'pr_opened') return rec;
  // PR 还开着（没合并也没关）：继续跟进它，不另开一个
  const f = rec.fix.followup;
  if ((rec.fix.prUrls ?? []).some((u) => !f?.merged[u] && !f?.closed.includes(u))) return rec;
  // 打回后重新来：上次选的方案也作废
  const { fix, sweptUpdated: _swept, plan: _plan, ...rest } = rec;
  return { ...rest, fixHistory: [...(rec.fixHistory ?? []), fix] };
}

export const INTERRUPTED_ERROR = '进程重启，上次修复中断';

/**
 * 启动时调用：上次进程退出时还在 running 的修复改成 failed，保留 createdRepos / branch / worktree，
 * 这样重修时能照常清理。返回被改的任务号。
 */
export function resetInterruptedFixes(store: Store): string[] {
  const keys = Object.entries(store.get().issues)
    .filter(([, rec]) => rec.fix?.status === 'running')
    .map(([key]) => key);
  if (keys.length === 0) return keys;
  store.update((s) => {
    for (const key of keys) {
      const fix = s.issues[key]?.fix;
      if (fix) s.issues[key]!.fix = { ...fix, status: 'failed', error: INTERRUPTED_ERROR };
    }
  });
  return keys;
}

export function createFixer(o: FixerOptions): { fix(issueKey: string, ui: FixUi, opts?: { plan?: FixOption }): Promise<void> } {
  const exec = o.exec ?? realExec;
  const gh = o.gh ?? realExec;
  const readReport = o.readReport ?? ((f: string) => readFile(f, 'utf8'));
  const readRules = (f: string) => readFile(f, 'utf8').catch(() => '');
  const repoDir = (repo: string) => join(o.workspaceDir, repo);
  const setFix = (key: string, fix: FixRecord) =>
    o.store.update((s) => {
      const rec = s.issues[key];
      if (rec) rec.fix = fix;
    });

  /**
   * 上次失败留下的 worktree 和本地分支。只清理记录里机器人自己建过的仓库（createdRepos），
   * 主仓库里你自己建的同名分支不会被删。旧记录没有 createdRepos 时只删还在的 worktree 目录。
   */
  async function cleanupFailed(prev: FixRecord, root: string, leftover: string[]): Promise<void> {
    for (const repo of [...leftover]) {
      const dir = repoDir(repo);
      const wt = join(root, repo);
      if (existsSync(wt)) {
        await removeWorktree(exec, dir, wt, prev.branch);
        leftover.splice(leftover.indexOf(repo), 1);
        continue;
      }
      if (prev.createdRepos && prev.branch?.startsWith('fix/')) {
        await exec('git', ['-C', dir, 'worktree', 'prune'], { cwd: dir, timeoutMs: 60_000 });
        const probe = await exec('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${prev.branch}`], { cwd: dir, timeoutMs: 60_000 });
        if (probe.code === 0) {
          const del = await exec('git', ['-C', dir, 'branch', '-D', prev.branch], { cwd: dir, timeoutMs: 60_000 });
          if (del.code !== 0) throw new Error(`删不掉旧分支 ${prev.branch}：${del.stderr.trim().slice(0, 300)}`);
        }
      }
      leftover.splice(leftover.indexOf(repo), 1);
    }
  }

  async function fix(key: string, ui: FixUi, opts: { plan?: FixOption } = {}): Promise<void> {
    const plan = opts.plan;
    const rec = o.store.get().issues[key];
    const triage = rec?.triage;
    if (!triage) {
      await ui.say(`还没有 ${key} 的分析结果，先私信发「分析 ${key}」`);
      return;
    }
    const prev = rec.fix;
    if (prev?.status === 'running') {
      await ui.say(`:sherlock-fixing: 🔧 ${key} 正在修复中`);
      return;
    }
    if (prev?.status === 'pr_opened') {
      await ui.say(`${key} 已有 PR：${(prev.prUrls ?? []).join(' ')}`);
      return;
    }
    const repos = [...triage.affectedRepos];
    if (repos.length === 0) {
      await ui.say(`${key} 的分析没有给出涉及的仓库，没法自动修复`);
      return;
    }
    const unknown = repos.filter((r) => !REPO_CHECKS[r]);
    if (unknown.length) {
      await ui.say(`${key} 涉及的仓库 ${unknown.join('、')} 不在检查表里，没法自动修复`);
      return;
    }

    const root = join(o.worktreesDir, key);
    const wt = (repo: string) => join(root, repo);
    const history = rec.fixHistory ?? [];
    const branch = fixBranchName(key, triage.title, history);
    const base: Record<string, string> = {};
    const baseline: Record<string, TypecheckBaseline> = {};
    const done: string[] = [];
    let step = '准备';
    /** 机器人自己建了 worktree + 本地分支的仓库 */
    const createdRepos: string[] = [];
    const pushedRepos: string[] = [];
    const prs: { repo: string; url: string }[] = [];
    // 上次失败的记录：还没清理掉的仓库、已 push / 已开 PR 的信息要带到新记录里，不能丢
    const failedPrev = prev?.status === 'failed' ? prev : undefined;
    const leftover = failedPrev ? [...(failedPrev.createdRepos ?? failedPrev.repos.filter((r) => existsSync(join(root, r))))] : [];
    let opened: Parameters<typeof finish>[2] | undefined;
    setFix(key, { status: 'running', repos, at: new Date().toISOString() });

    /** 第 5 步的检查；run_checks 工具和流程共用 */
    const checkAll = async (): Promise<CheckRun> => {
      const lines: string[] = [];
      const after: Record<string, number> = {};
      let ok = true;
      let any = false;
      for (const repo of repos) {
        const changed = await changedFiles(exec, wt(repo));
        if (!changed.length) {
          lines.push(`${repo}：没有改动`);
          continue;
        }
        any = true;
        const tc = await runTypecheck(exec, repo, wt(repo));
        const lint = await runLint(exec, wt(repo), changed.filter((f) => existsSync(join(wt(repo), f))));
        const report = compareChecks(baseline[repo]!, tc, changed, lint);
        after[repo] = tc.total;
        ok &&= report.ok;
        lines.push(`${repo}：${report.summary}`);
      }
      return { ok: ok && any, any, summary: lines.join('\n'), after };
    };

    try {
      if (failedPrev) {
        step = '清理旧 worktree';
        await cleanupFailed(failedPrev, root, leftover);
        done.push('清理旧 worktree');
      }

      step = '准备';
      for (const repo of repos) {
        await fetchOrigin(exec, repoDir(repo));
        const existing = blockingBranches(await remoteFixBranches(exec, repoDir(repo), key), history);
        if (existing.length) throw new Error(`远端已有分支 ${existing.join('、')}（${repo}）`);
        base[repo] = o.bases[repo] ?? (await defaultBranch(exec, repoDir(repo)));
      }
      done.push('fetch');

      step = '建 worktree';
      mkdirSync(root, { recursive: true });
      for (const repo of repos) {
        await addWorktree(exec, repoDir(repo), wt(repo), branch, base[repo]!);
        createdRepos.push(repo);
      }
      done.push(`建 worktree（${branch}）`);

      step = '基线检查';
      for (const repo of repos) {
        const b = await runTypecheck(exec, repo, wt(repo));
        if (!b.ok) throw new Error(`基线 typecheck 跑不起来（${repo}）：${b.error ?? '未知错误'}`);
        baseline[repo] = b;
      }
      done.push('基线检查');

      step = '修复 Agent';
      const ws = new Workspace(root);
      const tools = fixTools(ws, {
        runChecks: async () => {
          const r = await checkAll();
          return `${r.ok ? '通过' : '未通过'}\n${r.any ? r.summary : '还没有任何改动'}`;
        },
      });
      const workspaceRules = await readRules(join(o.workspaceDir, 'CLAUDE.md'));
      const rules = await Promise.all(
        repos.map(async (repo) => ({ repo, repoRules: await readRules(join(repoDir(repo), 'CLAUDE.md')), workspaceRules })),
      );
      const system = fixSystemPrompt(rules);
      const report = triage.reportFile ? await readReport(triage.reportFile).catch(() => '') : '';
      const runOnce = async (retry?: string, review?: string): Promise<SubmitFix> =>
        (
          await runAgent({
            llm: o.llm,
            model: o.model,
            system,
            prompt: fixPrompt(triage, report, repos, retry, plan, review),
            tools,
            finish: { spec: SUBMIT_FIX_TOOL, parse: parseSubmitFix },
            limits: o.limits,
            onUsage: o.onUsage,
          })
        ).output;

      let submit = await runOnce();
      done.push('修复 Agent');

      step = '检查';
      let checks = await checkAll();
      if (!checks.any) throw new Error('没有产生改动');
      if (!checks.ok) {
        step = '修复 Agent（重试）';
        submit = await runOnce(checks.summary);
        step = '检查';
        checks = await checkAll();
        if (!checks.any) throw new Error('没有产生改动');
        if (!checks.ok) throw new Error(`重试一次后仍未通过检查：\n${checks.summary}`);
      }
      done.push('检查通过');

      // AI 审查：另一个模型按团队清单看 diff；Critical / Important 交回去改，最多 MAX_REVIEW_FIXES 轮
      let reviewNote: string | undefined;
      if (o.reviewer) {
        const checklist = await o.reviewer.checklist().catch(() => '');
        const minor = new Set<string>();
        let fixed = 0;
        for (let round = 1; ; round++) {
          step = 'AI 审查';
          const diff = (await Promise.all(repos.map(async (r) => worktreeDiff(exec, wt(r))))).join('\n');
          const review = await reviewChanges({ llm: o.reviewer.llm, model: o.reviewer.model, root, diff, triage, ...(plan ? { plan } : {}), checklist, onUsage: o.reviewer.onUsage ?? o.onUsage });
          for (const f of review.findings) if (f.severity === 'Minor') minor.add(f.issue);
          const bad = blockingFindings(review.findings);
          if (!bad.length) {
            reviewNote = reviewSection({ rounds: round, fixed, minor: [...minor] });
            done.push(`AI 审查通过（第 ${round} 轮）`);
            break;
          }
          if (round > MAX_REVIEW_FIXES) throw new Error(`改了 ${MAX_REVIEW_FIXES} 轮仍有问题，没开 PR：\n${formatFindings(bad)}`);
          const blocked = o.budgetBlocked?.();
          if (blocked) throw new Error(`${blocked}，审查意见还没改完，没开 PR：\n${formatFindings(bad)}`);
          step = '修复 Agent（按审查意见）';
          submit = await runOnce(undefined, formatFindings(bad));
          fixed += bad.length;
          step = '检查';
          checks = await checkAll();
          if (!checks.ok) throw new Error(`按审查意见改完后未通过检查：\n${checks.summary}`);
        }
      }

      step = '提交';
      const title = stripAttribution(`fix: ${submit.commitSubject} [${key}]`);
      const changed: string[] = [];
      for (const repo of repos) {
        const files = await changedFiles(exec, wt(repo));
        // 和 write_file 同一套规则再查一次：不管改动从哪来，受保护的路径都不提交
        const bad = files.flatMap((f) => {
          const reason = isProtectedPath(f);
          return reason ? [`${f}（${reason}）`] : [];
        });
        if (bad.length) throw new Error(`改动里有受保护的路径（${repo}：${bad.slice(0, 5).join(', ')}），拒绝提交`);
        if (files.length) changed.push(repo);
      }
      for (const repo of changed) {
        const sha = await commitAll(exec, wt(repo), title);
        done.push(`提交 ${repo}@${sha}`);
      }

      step = 'push';
      for (const repo of changed) {
        await pushBranch(exec, wt(repo), branch);
        pushedRepos.push(repo);
        done.push(`push 到 origin/${branch}（${repo}）`);
      }

      step = '开 PR';
      const bodyFor = (repo: string) => ({
        summary: submit.summary,
        issueUrl: triage.issueUrl ?? key,
        qaNotes: submit.qaNotes,
        baselineErrors: baseline[repo]!.total,
        afterErrors: checks.after[repo] ?? baseline[repo]!.total,
        ...(reviewNote ? { review: reviewNote } : {}),
      });
      for (const repo of changed) {
        const args = ['pr', 'create', '--base', base[repo]!, '--head', branch, '--title', title, '--body', prBody(bodyFor(repo))];
        const r = await gh('gh', args, { cwd: wt(repo), timeoutMs: GH_TIMEOUT_MS });
        const url = r.stdout.trim().split('\n').at(-1)?.trim() ?? '';
        if (r.code !== 0 || !/^https?:\/\//.test(url)) {
          throw new Error(`gh pr create 失败（${repo}）：${(r.stderr || r.stdout).trim().slice(0, 300) || `code ${r.code}`}`);
        }
        prs.push({ repo, url });
        done.push(`开 PR ${url}`);
      }

      const warnings: string[] = [];
      if (prs.length > 1) {
        for (const pr of prs) {
          const others = prs.filter((p) => p !== pr).map((p) => p.url);
          const r = await gh('gh', ['pr', 'edit', pr.url, '--body', prBody(bodyFor(pr.repo), others)], { cwd: wt(pr.repo), timeoutMs: GH_TIMEOUT_MS });
          if (r.code !== 0) warnings.push(`⚠️ 给 ${pr.url} 加关联 PR 链接失败：${r.stderr.trim().slice(0, 200)}`);
        }
      }

      const prUrls = prs.map((p) => p.url);
      setFix(key, { status: 'pr_opened', repos, prUrls, branch, base, qaNotes: submit.qaNotes, at: new Date().toISOString() });
      opened = { prs, checks, base, warnings, changed, repos, root, branch, prUrls };
    } catch (err) {
      const reason = errMsg(err);
      const union = (a: string[], b: string[] = []) => [...new Set([...a, ...b])];
      const allCreated = union(leftover, createdRepos);
      const allPushed = union(pushedRepos, failedPrev?.pushedRepos);
      const allPrUrls = union(prs.map((p) => p.url), failedPrev?.prUrls);
      setFix(key, {
        status: 'failed',
        repos,
        error: `${step}：${reason}`,
        ...(allCreated.length ? { worktree: root } : {}),
        createdRepos: allCreated,
        ...(allPushed.length ? { pushedRepos: allPushed } : {}),
        ...(allPrUrls.length ? { prUrls: allPrUrls } : {}),
        branch: leftover.length && failedPrev?.branch ? failedPrev.branch : branch,
        base,
        at: new Date().toISOString(),
      });
      const where = allCreated.length ? `worktree 保留在 ${root}` : '没有建 worktree';
      const manual = allPushed.length
        ? `\n⚠️ 需要手动处理：已 push 远端分支（${allPushed.join('、')}）` +
          (allPrUrls.length ? `，已开的 PR：${allPrUrls.join(' ')}` : '') +
          '。处理完（合并或关掉 PR、删掉远端分支）才能重修'
        : '';
      await ui.say(`❌ ${key} 修复停在「${step}」：${reason}。已完成：${done.join('、') || '无'}。${where}${manual}`);
      return;
    }

    // 状态已是 pr_opened：之后的任何失败都只提醒，不能改成 failed
    if (opened) await finish(key, ui, opened);
  }

  /** 失败只记日志：PR 已开之后不能因为 Slack / 清理出错而中断 */
  const safe = async (key: string, what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      logger.warn({ err, issueKey: key }, `修复收尾出错：${what}`);
    }
  };

  /** PR 已开：发 Jira 评论、汇总、删 worktree。这里的失败只提醒，状态保持 pr_opened */
  async function finish(
    key: string,
    ui: FixUi,
    r: { prs: { repo: string; url: string }[]; checks: CheckRun; base: Record<string, string>; warnings: string[]; changed: string[]; repos: string[]; root: string; branch: string; prUrls: string[] },
  ): Promise<void> {
    await safe(key, 'Jira 评论', async () => {
      let msg: string;
      try {
        msg = await o.replyFlow.postFixComment(key, r.prUrls, o.replyUi(key));
      } catch (err) {
        msg = `⚠️ PR 已开，但 Jira 评论失败：${errMsg(err)}`;
      }
      await ui.say(msg);
    });

    await safe(key, '汇总消息', async () => {
      const stats: string[] = [];
      for (const repo of r.changed) {
        const stat = await diffStat(exec, join(r.root, repo), r.base[repo]!).catch(() => '');
        stats.push(`*${repo}*\n\`\`\`${stat.trim() || '（无）'}\`\`\``);
      }
      await ui.say(
        [
          `:sherlock-done: ✅ ${key} 已开 PR（分支 ${r.branch}）`,
          ...r.prs.map((p) => `• ${p.repo}：${p.url}`),
          '',
          '改动：',
          ...stats,
          `检查：\n${r.checks.summary}`,
          ...r.warnings,
        ].join('\n'),
      );
    });

    await safe(key, '删除 worktree', async () => {
      const cleanupErrors: string[] = [];
      for (const repo of r.repos) {
        const wt = join(r.root, repo);
        if (!existsSync(wt)) continue;
        await removeWorktree(exec, repoDir(repo), wt, r.branch).catch((err) => cleanupErrors.push(`${repo}：${errMsg(err)}`));
      }
      if (existsSync(r.root) && readdirSync(r.root).length === 0) rmdirSync(r.root);
      if (cleanupErrors.length) await ui.say(`⚠️ 删除 worktree 失败（远端分支不受影响）：${cleanupErrors.join('；')}`);
    });
  }

  return { fix };
}
