import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { runAgent, type AgentLimits } from '../agent/loop.js';
import { isProtectedPath, Workspace } from '../agent/tools.js';
import { fixTools } from '../agent/writeTools.js';
import { compareChecks, runLint, runTypecheck } from '../fix/checks.js';
import type { Exec } from '../fix/exec.js';
import { addWorktree, changedFiles, commitAll, fetchOrigin, pushBranch, removeWorktree } from '../fix/git.js';
import { cleanSubject, fixSystemPrompt, stripAttribution } from '../fix/prompts.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { TriageSummary } from '../types.js';
import type { Feedback } from './gh.js';

export const SUBMIT_FOLLOWUP_TOOL: ToolSpec = {
  name: 'submit_followup',
  description: 'Finish handling the PR feedback. If you changed code, call run_checks first and only submit once they pass.',
  inputSchema: {
    type: 'object',
    properties: {
      changed: { type: 'boolean', description: 'true if you edited code for this feedback; false if you only answer' },
      reply: {
        type: 'string',
        description: 'English PR comment to the reviewers: what you changed for each point, or the answer to their question. Short, first person, no headings.',
      },
      commit_subject: { type: 'string', description: 'when changed: English, imperative, lowercase, no "fix:" prefix and no Jira key' },
    },
    required: ['changed', 'reply'],
  },
};

const submitSchema = z
  .object({ changed: z.boolean(), reply: z.string().min(1), commit_subject: z.string().optional() })
  .refine((s) => !s.changed || !!s.commit_subject?.trim(), { message: 'changed=true 时 commit_subject 必填', path: ['commit_subject'] });

export interface FollowupFixerOptions {
  llm: LlmClient;
  model: string;
  workspaceDir: string;
  worktreesDir: string;
  limits: AgentLimits;
  exec: Exec;
  gh: Exec;
  onUsage?: (u: Usage) => void;
}

export interface FollowupJob {
  key: string;
  pr: { url: string; repo: string; branch: string };
  items: Feedback[];
  triage?: TriageSummary;
}

export type FollowupResult = { changed: boolean; reply: string; sha?: string } | { error: string };

const GH_TIMEOUT_MS = 120_000;
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function followupPrompt(j: FollowupJob): string {
  const items = j.items.map((i) => `- ${i.by}${i.where ? ` (${i.where})` : ''}: ${i.body.slice(0, 2000)}`).join('\n');
  return `You opened ${j.pr.url} (branch ${j.pr.branch}) to fix ${j.key}${j.triage ? `: ${j.triage.title}` : ''}.
Reviewers left this feedback:
${items}

The worktree in ${j.pr.repo}/ is checked out on the PR branch. Read the relevant code, then:
- If the feedback asks for a code change you agree with, make it (smallest change), run run_checks, and submit with changed=true.
- If it is a question or you disagree, do not change code; answer in reply with changed=false.
- Never promise dates or scope changes in reply; if a point needs Sunny's decision, say "I'll check with Sunny" instead of deciding.`;
}

/**
 * 按 PR 意见在 PR 分支上改代码（同修复的工具和安全规则）：检查通过才提交，push 到同一个 fix 分支（不 force），
 * 再在 PR 上回一条说明。只回答不改时只发评论。
 */
export function createFollowupFixer(o: FollowupFixerOptions): { respond(j: FollowupJob): Promise<FollowupResult> } {
  const readRules = (f: string) => readFile(f, 'utf8').catch(() => '');
  return {
    async respond(j) {
      if (!j.pr.branch.startsWith(`fix/${j.key}-`)) return { error: `不是机器人的修复分支：${j.pr.branch}` };
      const repoDir = join(o.workspaceDir, j.pr.repo);
      const root = join(o.worktreesDir, `${j.key}-followup`);
      const wt = join(root, j.pr.repo);
      let step = '准备';
      try {
        await fetchOrigin(o.exec, repoDir);
        // 上次跟进留下的 worktree / 本地分支先清掉（本地分支只是 origin 的副本）
        if (existsSync(wt)) await removeWorktree(o.exec, repoDir, wt, j.pr.branch);
        else {
          const probe = await o.exec('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${j.pr.branch}`], { cwd: repoDir, timeoutMs: 60_000 });
          if (probe.code === 0) await o.exec('git', ['-C', repoDir, 'branch', '-D', j.pr.branch], { cwd: repoDir, timeoutMs: 60_000 });
        }
        mkdirSync(root, { recursive: true });
        step = '建 worktree';
        await addWorktree(o.exec, repoDir, wt, j.pr.branch, j.pr.branch);

        step = '基线检查';
        const baseline = await runTypecheck(o.exec, j.pr.repo, wt);
        if (!baseline.ok) throw new Error(`基线 typecheck 跑不起来：${baseline.error ?? '未知错误'}`);
        const check = async () => {
          const changed = await changedFiles(o.exec, wt);
          if (!changed.length) return { ok: false, any: false, summary: '还没有任何改动' };
          const tc = await runTypecheck(o.exec, j.pr.repo, wt);
          const lint = await runLint(o.exec, wt, changed.filter((f) => existsSync(join(wt, f))));
          const r = compareChecks(baseline, tc, changed, lint);
          return { ok: r.ok, any: true, summary: r.summary };
        };

        step = '跟进 Agent';
        const rules = [{ repo: j.pr.repo, repoRules: await readRules(join(repoDir, 'CLAUDE.md')), workspaceRules: await readRules(join(o.workspaceDir, 'CLAUDE.md')) }];
        const run = async (retry?: string) =>
          (
            await runAgent({
              llm: o.llm,
              model: o.model,
              system: fixSystemPrompt(rules),
              prompt: followupPrompt(j) + (retry ? `\n\nThe checks failed after your change, fix them:\n${retry}` : ''),
              tools: fixTools(new Workspace(root), { runChecks: async () => { const r = await check(); return `${r.ok ? '通过' : '未通过'}\n${r.summary}`; } }),
              finish: { spec: SUBMIT_FOLLOWUP_TOOL, parse: (x) => submitSchema.parse(x) },
              limits: o.limits,
              onUsage: o.onUsage,
            })
          ).output;
        let out = await run();
        let sha: string | undefined;
        if (out.changed) {
          step = '检查';
          let r = await check();
          if (!r.any) throw new Error('说改了代码，但没有改动');
          if (!r.ok) {
            out = await run(r.summary);
            r = await check();
            if (!r.ok) throw new Error(`重试一次后仍未通过检查：\n${r.summary}`);
          }
          step = '提交';
          const bad = (await changedFiles(o.exec, wt)).filter((f) => isProtectedPath(f));
          if (bad.length) throw new Error(`改动里有受保护的路径（${bad.slice(0, 5).join(', ')}），拒绝提交`);
          sha = await commitAll(o.exec, wt, stripAttribution(`fix: ${cleanSubject(out.commit_subject ?? 'address review feedback')} [${j.key}]`));
          step = 'push';
          await pushBranch(o.exec, wt, j.pr.branch);
        } else if ((await changedFiles(o.exec, wt)).length) {
          throw new Error('说没改代码，但 worktree 里有改动');
        }

        step = 'PR 评论';
        const body = stripAttribution(sha ? `${out.reply}\n\nUpdated in ${sha}.` : out.reply);
        const c = await o.gh('gh', ['pr', 'comment', j.pr.url, '--body', body], { cwd: wt, timeoutMs: GH_TIMEOUT_MS });
        if (c.code !== 0) throw new Error(`gh pr comment 失败：${(c.stderr || c.stdout).trim().slice(0, 300)}`);
        await removeWorktree(o.exec, repoDir, wt, j.pr.branch).catch(() => undefined);
        return { changed: !!sha, reply: out.reply, ...(sha ? { sha } : {}) };
      } catch (err) {
        return { error: `${step}：${errMsg(err)}（worktree ${existsSync(wt) ? `保留在 ${wt}` : '未建'}）` };
      }
    },
  };
}
