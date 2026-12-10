import type { ToolSpec } from '../llm/types.js';
import type { FixOption, TriageSummary } from '../types.js';

/** 修复 Agent 的结束工具 */
export const SUBMIT_FIX_TOOL: ToolSpec = {
  name: 'submit_fix',
  description: 'Finish the fix. Call run_checks first; call this once the checks pass.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'English, 1-5 sentences for the PR description: what was wrong and what changed' },
      commit_subject: {
        type: 'string',
        description: 'English, imperative, lowercase first letter, no "fix:" prefix and no Jira key, e.g. "parse sale end date as iso"',
      },
      slug: { type: 'string', description: 'short kebab-case summary (informational only)' },
      qa_notes: { type: 'array', items: { type: 'string' }, description: 'English bullet points: how QA can verify the fix' },
    },
    required: ['summary', 'commit_subject', 'slug', 'qa_notes'],
  },
};

export interface SubmitFix {
  summary: string;
  commitSubject: string;
  qaNotes: string[];
}

/** 去掉 attribution 行（Co-Authored-By / Generated with），commit 和 PR 里都不能有 */
export function stripAttribution(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/co-authored-by|generated with/i.test(l))
    .join('\n')
    .trim();
}

/** commit 主题：单行、去掉 Conventional 前缀和 Jira 号、首字母小写 */
export function cleanSubject(raw: string): string {
  let s = stripAttribution(raw).split('\n')[0] ?? '';
  s = s
    .replace(/^\s*[a-z]+(\([^)]*\))?!?:\s*/i, '')
    // 只去掉 [KEY] 或结尾的 KEY，正文里的 UTF-8 之类保留
    .replace(/\[[A-Z][A-Z0-9]+-\d+\]/g, '')
    .replace(/\s+[A-Z][A-Z0-9]+-\d+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.。]+$/, '');
  if (s.length > 72) s = s.slice(0, 72).trim();
  // 首字母小写，但不动缩写（ESLint、iOS 之类）
  return /^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s;
}

export function parseSubmitFix(input: unknown): SubmitFix {
  const o = (input ?? {}) as Record<string, unknown>;
  if (typeof o.summary !== 'string' || !stripAttribution(o.summary)) throw new Error('summary 必须是非空字符串');
  if (typeof o.commit_subject !== 'string') throw new Error('commit_subject 必须是字符串');
  const commitSubject = cleanSubject(o.commit_subject);
  if (!commitSubject) throw new Error('commit_subject 清理后为空');
  if (!Array.isArray(o.qa_notes) || o.qa_notes.some((x) => typeof x !== 'string')) throw new Error('qa_notes 必须是字符串数组');
  const qaNotes = (o.qa_notes as string[]).map((x) => stripAttribution(x)).filter(Boolean);
  return { summary: stripAttribution(o.summary), commitSubject, qaNotes };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…(truncated)` : s);

export interface FixRules {
  repo: string;
  repoRules: string;
  workspaceRules: string;
}

export function fixSystemPrompt(rules: FixRules[]): string {
  const sections = rules.flatMap((r) => [
    r.workspaceRules && `### Workspace CLAUDE.md\n${clip(r.workspaceRules, 12_000)}`,
    r.repoRules && `### ${r.repo}/CLAUDE.md\n${clip(r.repoRules, 12_000)}`,
  ]);
  const unique = [...new Set(sections.filter(Boolean))];
  return [
    'You are fixing a Jira bug in a git worktree. The workspace root contains one directory per repository.',
    'Rules:',
    '- Make the minimal correct change that fixes the root cause. Only touch files that are relevant to the bug.',
    '- Do not refactor unrelated code, add dependencies, or change business behaviour beyond the fix.',
    '- Re-read the code in the worktree yourself; line numbers from the analysis may be outdated.',
    '- Follow the target repository CLAUDE.md and the workspace CLAUDE.md below.',
    '- You cannot run git write commands, push, or touch Jira; the bot commits and opens the PR for you.',
    '- When you are done editing, call run_checks. If it fails, fix the problems and run it again.',
    '- Then call submit_fix with an English summary, commit_subject and qa_notes.',
    '',
    '## Project rules',
    unique.join('\n\n') || '(none)',
  ].join('\n');
}

export function fixPrompt(t: TriageSummary, report: string, repos: string[], retry?: string, plan?: FixOption, review?: string): string {
  const lines = [
    `Jira issue: ${t.issueKey} — ${t.title}`,
    `Repositories (directories in the workspace root): ${repos.join(', ')}`,
    `Symptom: ${t.symptom}`,
    `Root cause: ${t.rootCause}`,
    `Fix plan: ${t.fixPlan}`,
    ...(plan ? [`Chosen approach: ${plan.title} — ${plan.approach}${plan.files.length ? ` (files: ${plan.files.join(', ')})` : ''}. Implement this approach, not another one.`] : []),
    `Impact: ${t.impact}`,
    ...(t.openQuestions.length ? [`Open questions: ${t.openQuestions.join('; ')}`] : []),
    '',
    '## Analysis report',
    report ? clip(report, 20_000) : '(no report)',
  ];
  if (retry) {
    lines.push(
      '',
      '## Previous attempt',
      `The previous changes did not pass the checks:\n${clip(retry, 4_000)}`,
      'The worktree still contains the previous changes. Fix the problems, run run_checks, then submit_fix.',
    );
  }
  if (review) {
    lines.push(
      '',
      '## Code review',
      `A reviewer found these problems in your current changes:\n${clip(review, 6_000)}`,
      'The worktree still contains your changes. Address each point (or keep the code if a point is wrong, and say why in summary), run run_checks, then submit_fix.',
    );
  }
  return lines.join('\n');
}

export interface PrBodyInput {
  summary: string;
  issueUrl: string;
  qaNotes: string[];
  baselineErrors: number;
  afterErrors: number;
  /** 「## AI review」一节（开了 AI 审查时） */
  review?: string;
}

export function prBody(b: PrBodyInput, related: string[] = []): string {
  const parts = [
    `## Summary\n${b.summary}`,
    `## Jira\n${b.issueUrl}`,
    `## QA notes\n${b.qaNotes.length ? b.qaNotes.map((n) => `- ${n}`).join('\n') : '- None'}`,
    `## Checks\n- Typecheck errors: baseline ${b.baselineErrors} → now ${b.afterErrors}\n- ESLint: no errors in changed files`,
    ...(b.review ? [b.review] : []),
  ];
  if (related.length) parts.push(`## Related PRs\n${related.map((u) => `- ${u}`).join('\n')}`);
  return stripAttribution(parts.join('\n\n'));
}
