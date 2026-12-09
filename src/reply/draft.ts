import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { Recommendation, TriageSummary } from '../types.js';

export type ReplyKind = 'fix' | 'no_fix';

export const REPLY_KIND_LABEL: Record<ReplyKind, string> = {
  fix: '需要修复',
  no_fix: '不需要修复',
};

/** AI 建议 → 默认模版；need_info 由你来选 */
export function defaultReplyKind(r: Recommendation): ReplyKind | undefined {
  if (r === 'fix') return 'fix';
  if (r === 'close' || r === 'defer') return 'no_fix';
  return undefined;
}

export interface DraftInput {
  summary: TriageSummary;
  report: string;
  kind: ReplyKind;
}

/** 返回轻量 Markdown（`## 标题` + 段落 + `- ` 列表），textToAdf 能直接转换 */
export type ReplyDrafter = (input: DraftInput) => Promise<string>;

const fieldsSchema = z.object({
  root_cause: z.string().optional(),
  after_fix: z.string().optional(),
  qa_suggestions: z.array(z.string()).optional(),
  reason: z.string().optional(),
});
type ReplyFields = z.infer<typeof fieldsSchema>;

const nonEmpty = z.string().trim().min(1);
const fixSchema = fieldsSchema.extend({ root_cause: nonEmpty, after_fix: nonEmpty, qa_suggestions: z.array(nonEmpty).min(1) });
const noFixSchema = fieldsSchema.extend({ reason: nonEmpty });

export const SUBMIT_REPLY_TOOL: ToolSpec = {
  name: 'submit_reply',
  description:
    'Submit the Jira reply. kind=fix: fill root_cause, after_fix, qa_suggestions. kind=no_fix: fill reason only.',
  inputSchema: {
    type: 'object',
    properties: {
      root_cause: { type: 'string', description: 'Why the problem happens, in plain words (1-3 sentences)' },
      after_fix: { type: 'string', description: 'How it will behave once fixed (1-3 sentences, future tense)' },
      qa_suggestions: { type: 'array', items: { type: 'string' }, description: '2-5 short test points for QA' },
      reason: { type: 'string', description: "Why this doesn't need a fix (1-4 sentences)" },
    },
  },
};

export function formatReply(kind: ReplyKind, f: ReplyFields): string {
  if (kind === 'no_fix') return `## Why this doesn't need a fix\n${f.reason ?? ''}`;
  const qa = (f.qa_suggestions ?? []).map((q) => `- ${q}`).join('\n');
  return `## Root cause\n${f.root_cause ?? ''}\n\n## After the fix\n${f.after_fix ?? ''}\n\n## QA suggestions\n${qa}`;
}

const SYSTEM = `You write Jira replies for a front-end engineer. The readers are PMs and QA, not engineers.

Rules:
- Write in English, plain and friendly. Each section 1-3 sentences; QA suggestions are 2-5 short bullet points.
- No file paths, code, function names or line numbers. Describe behaviour, not implementation.
- Never claim the issue is already fixed or deployed. "After the fix" describes how it will behave once fixed.
- kind=no_fix: explain why it doesn't need a fix. If the triage recommended deferring, explain why it's not being fixed now and when it would be revisited.
- Base everything on the triage summary and report below; don't invent facts. Then call submit_reply.`;

export function createReplyDrafter(opts: { llm: LlmClient; model: string; onUsage?: (usage: Usage) => void }): ReplyDrafter {
  return async ({ summary: s, report, kind }) => {
    const prompt = `kind: ${kind}

## ${s.issueKey} ${s.title}
- Symptom: ${s.symptom}
- Root cause: ${s.rootCause}
- Fix plan: ${s.fixPlan}
- Impact: ${s.impact}
- Recommendation: ${s.recommendation} — ${s.recommendationReason}

## Full triage report (Chinese)
${report.slice(0, 20_000) || '(not available)'}
`;
    const schema = kind === 'fix' ? fixSchema : noFixSchema;
    const result = await runAgent({
      llm: opts.llm,
      model: opts.model,
      system: SYSTEM,
      prompt,
      tools: [],
      finish: { spec: SUBMIT_REPLY_TOOL, parse: (input) => schema.parse(input) },
      limits: { maxTurns: 3, maxInputTokens: 200_000, maxTokensPerTurn: 2_000 },
      onUsage: opts.onUsage,
    });
    return formatReply(kind, result.output);
  };
}
