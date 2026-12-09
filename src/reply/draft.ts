import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { Recommendation, TriageSummary } from '../types.js';

/** custom：助手按你的话起草的评论，发送时不改状态，也没有"换模版" */
export type ReplyKind = 'fix' | 'no_fix' | 'custom';

export const REPLY_KIND_LABEL: Record<ReplyKind, string> = {
  fix: '需要修复',
  no_fix: '不需要修复',
  custom: '助手起草',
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
  /** 任务最近的评论（作者 + 原文），让草稿能按名字提到人 */
  comments?: { author: string; text: string }[];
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
      root_cause: { type: 'string', description: 'Root Cause section: what was broken, from the user / data point of view (1-2 sentences)' },
      after_fix: { type: 'string', description: 'Fix section: what changes in behaviour after the fix (1-2 sentences)' },
      qa_suggestions: { type: 'array', items: { type: 'string' }, description: 'QA Notes: 2-4 short, concrete checks' },
      reason: { type: 'string', description: 'The whole no-fix reply as you would post it (2-4 sentences, optional short how-to-check line)' },
    },
  },
};

export function formatReply(kind: ReplyKind, f: ReplyFields): string {
  if (kind === 'no_fix') return (f.reason ?? '').trim();
  const qa = (f.qa_suggestions ?? []).map((q) => `- ${q}`).join('\n');
  return `## Root Cause\n${f.root_cause ?? ''}\n\n## Fix\n${f.after_fix ?? ''}\n\n## QA Notes\n${qa}`;
}

/** 没有 skill 文件时的内置规则（和 career/.claude/skills/jira-reply/SKILL.md 保持一致） */
const FALLBACK_RULES = `- First person ("I", "I think"), as a teammate replying. Never "we recommend" or report-style language.
- Refer to people by the name they use in Jira ("As Dora mentioned"), never by role ("the PM", "QA team").
- Start with "@<full Jira display name>" of the person you're answering (e.g. "@Dora Lo"); at most two @, never Sunny.
- State the conclusion plainly. No hypothetical follow-ups unless someone on the ticket asked.
- Short plain sentences. No file paths, code, function names or line numbers.
- no_fix: 2-4 sentences, plus one short how-to-check line only when it helps QA.
- fix: each section 1-2 sentences; QA Notes are 2-4 short concrete checks. Never claim it is already fixed or deployed.`;

const BASE = `You draft the English Jira reply that Sunny (a front-end engineer) will post under their own account.
Follow the reply guide below exactly. Base everything on the triage summary, report and comments in the prompt;
don't invent facts. When the triage recommended deferring, say plainly why it isn't being fixed now.
Call submit_reply with the text only, no greeting or sign-off.`;

/** 去掉 SKILL.md 的 frontmatter，只留正文 */
const skillBody = (raw: string) => raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();

export interface DrafterOptions {
  llm: LlmClient;
  model: string;
  onUsage?: (usage: Usage) => void;
  /** 读 jira-reply skill（每次生成都重新读，改了文件立即生效）；没有时用内置规则 */
  skill?: () => Promise<string | undefined>;
}

export function createReplyDrafter(opts: DrafterOptions): ReplyDrafter {
  return async ({ summary: s, report, kind, comments = [] }) => {
    const skill = await opts.skill?.().catch(() => undefined);
    const system = `${BASE}\n\n## Reply guide\n${skill ? skillBody(skill) : FALLBACK_RULES}`;
    const recent = comments
      .slice(-10)
      .map((c) => `- ${c.author}: ${c.text.replace(/\s+/g, ' ').slice(0, 800)}`)
      .join('\n');
    const prompt = `kind: ${kind}

## ${s.issueKey} ${s.title}
- Symptom: ${s.symptom}
- Root cause: ${s.rootCause}
- Fix plan: ${s.fixPlan}
- Impact: ${s.impact}
- Recommendation: ${s.recommendation} — ${s.recommendationReason}

## Recent comments on the ticket (oldest first)
${recent || '(none)'}

## Full triage report (Chinese)
${report.slice(0, 20_000) || '(not available)'}
`;
    const schema = kind === 'fix' ? fixSchema : noFixSchema;
    const result = await runAgent({
      llm: opts.llm,
      model: opts.model,
      system,
      prompt,
      tools: [],
      finish: { spec: SUBMIT_REPLY_TOOL, parse: (input) => schema.parse(input) },
      limits: { maxTurns: 3, maxInputTokens: 200_000, maxTokensPerTurn: 2_000 },
      onUsage: opts.onUsage,
    });
    return formatReply(kind, result.output);
  };
}
