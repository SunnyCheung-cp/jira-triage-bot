import { z } from 'zod';
import { runAgent, type AgentLimits } from '../agent/loop.js';
import { readOnlyTools, Workspace } from '../agent/tools.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { FixOption, TriageSummary } from '../types.js';

/** 开 PR 前的 AI 审查：另一个模型、只读工具、按团队的 /review 清单 */

export interface ReviewFinding {
  severity: 'Critical' | 'Important' | 'Minor';
  /** 仓库/路径:行 */
  file?: string;
  issue: string;
  fix?: string;
}

export const SUBMIT_REVIEW_TOOL: ToolSpec = {
  name: 'submit_review',
  description: 'Finish the review. Report only real problems you verified in the code; an empty findings list is fine.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'English, 1-2 sentences' },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: {
              type: 'string',
              enum: ['Critical', 'Important', 'Minor'],
              description: 'Critical: breaks something or does not fix the root cause. Important: real bug, missed edge case, scope creep, rule violation. Minor: style / naming / nice-to-have',
            },
            file: { type: 'string', description: 'repo/path:line' },
            issue: { type: 'string', description: 'English: what is wrong and the concrete failure scenario' },
            fix: { type: 'string', description: 'English: what to change' },
          },
          required: ['severity', 'issue'],
        },
      },
    },
    required: ['summary', 'findings'],
  },
};

const reviewSchema = z.object({
  summary: z.string().min(1),
  findings: z
    .array(z.object({ severity: z.enum(['Critical', 'Important', 'Minor']), file: z.string().optional(), issue: z.string().min(1), fix: z.string().optional() }))
    .max(20),
});

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…(truncated)` : s);

export interface ReviewInput {
  llm: LlmClient;
  model: string;
  /** worktree 根目录（下面是各仓库） */
  root: string;
  diff: string;
  triage: Pick<TriageSummary, 'issueKey' | 'title' | 'symptom' | 'rootCause' | 'fixPlan'>;
  plan?: FixOption;
  /** 团队的 /review 清单（.claude/commands/review.md） */
  checklist: string;
  limits?: AgentLimits;
  onUsage?: (u: Usage) => void;
}

export async function reviewChanges(o: ReviewInput): Promise<{ summary: string; findings: ReviewFinding[] }> {
  const t = o.triage;
  const result = await runAgent({
    llm: o.llm,
    model: o.model,
    system: [
      'You review an uncommitted bug fix in a git worktree before it becomes a pull request. The worktree root contains one directory per repository.',
      'Read the changed files around the diff yourself. Check that the change fixes the stated root cause, stays in scope, handles edge cases, and follows the team checklist and the repo CLAUDE.md.',
      'Only report problems you verified; do not report things the checklist marks N/A. You cannot edit anything.',
    ].join('\n'),
    prompt: [
      `Jira: ${t.issueKey} — ${t.title}`,
      `Symptom: ${t.symptom}`,
      `Root cause (from the analysis): ${t.rootCause}`,
      `Planned fix: ${o.plan ? `${o.plan.title} — ${o.plan.approach}` : t.fixPlan}`,
      '',
      '## Team review checklist',
      clip(o.checklist || '(none)', 10_000),
      '',
      '## Diff',
      '```diff',
      clip(o.diff, 60_000),
      '```',
      '',
      'Call submit_review when done.',
    ].join('\n'),
    tools: readOnlyTools(new Workspace(o.root)),
    finish: { spec: SUBMIT_REVIEW_TOOL, parse: (x) => reviewSchema.parse(x) },
    limits: o.limits ?? { maxTurns: 15, maxInputTokens: 600_000, maxTokensPerTurn: 4_000 },
    onUsage: o.onUsage,
  });
  return result.output;
}

/** 只有 Critical / Important 交回修复 Agent 改 */
export const blockingFindings = (f: ReviewFinding[]) => f.filter((x) => x.severity !== 'Minor');

export const formatFindings = (f: ReviewFinding[]) =>
  f.map((x) => `- [${x.severity}] ${x.file ? `${x.file} ` : ''}${x.issue}${x.fix ? ` → ${x.fix}` : ''}`).join('\n');

/** PR 描述里的「AI review」一节 */
export function reviewSection(r: { rounds: number; fixed: number; minor: string[] }): string {
  const lines = ['## AI review', r.fixed ? `- ${r.rounds} rounds; ${r.fixed} findings fixed before this PR` : '- Passed on the first round'];
  if (r.minor.length) lines.push(`- Minor, not changed: ${r.minor.join('; ')}`);
  return lines.join('\n');
}
