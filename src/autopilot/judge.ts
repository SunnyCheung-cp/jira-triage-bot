import { z } from 'zod';
import { isBounce } from '../notify/notice.js';
import { runAgent } from '../agent/loop.js';
import { readOnlyTools, Workspace } from '../agent/tools.js';
import { assistantTools } from '../assistant/tools.js';
import type { JiraClient } from '../jira/client.js';
import type { IssueChangedEvent } from '../jira/watcher.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { Store } from '../store.js';
import type { JudgePlan } from './policy.js';

const optionSchema = z.object({
  label: z.string().min(1),
  action: z.enum(['reply', 'fix', 'defer', 'none']),
  reply: z.string().optional(),
});
const planSchema = z
  .object({
    kind: z.enum(['reply', 'fix', 'ask', 'fyi']),
    confidence: z.enum(['高', '中', '低']),
    commitment: z.boolean(),
    summary: z.string().min(1),
    reply: z.string().optional(),
    question: z.string().optional(),
    options: z.array(optionSchema).max(4).optional(),
  })
  .refine((p) => p.kind !== 'ask' || (p.question?.trim() && (p.options?.length ?? 0) > 0), {
    message: 'kind=ask 时必须给 question 和至少一个 option',
  })
  .refine((p) => p.kind !== 'reply' || p.reply?.trim(), { message: 'kind=reply 时必须给 reply' });

export const SUBMIT_PLAN_TOOL: ToolSpec = {
  name: 'submit_plan',
  description: '提交对这次变化的处理方案。你只是建议，是否真的自动执行由机器人的规则决定。',
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['reply', 'fix', 'ask', 'fyi'] },
      confidence: { type: 'string', enum: ['高', '中', '低'] },
      commitment: { type: 'boolean', description: '回复是否涉及表态：承诺时间 / 排期、答应改需求或扩大范围、关闭或标成不修、把工作推给别人' },
      summary: { type: 'string', description: '一句中文：发生了什么，打算怎么处理' },
      reply: { type: 'string', description: 'kind=reply（或 ask 时的建议回复）：要发到 Jira 的英文回复全文' },
      question: { type: 'string', description: 'kind=ask：要问 Sunny 的问题（中文，一两句）' },
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: '按钮文字（中文，短）' },
            action: { type: 'string', enum: ['reply', 'fix', 'defer', 'none'] },
            reply: { type: 'string', description: 'action=reply：选了就发这段英文回复' },
          },
          required: ['label', 'action'],
        },
      },
    },
    required: ['kind', 'confidence', 'commitment', 'summary'],
  },
};

const SYSTEM = `你是 Sunny（前端工程师）的 Jira 自动驾驶助手。Sunny 不想自己看 Jira：你读懂每个变化，能处理的直接处理，需要他表态的才问他。

每次收到一个任务的新变化（评论、状态、分配等），或者是「扫一遍」主动检查一个还没处理的任务（变化里写着"扫一遍"：没有新动静，你要判断这个任务现在该做什么——能修就 fix，需要 Sunny 拿主意就 ask，没事就 fyi），先用工具把事实查清（任务描述、最近评论、本地记录，必要时读代码），再调用 submit_plan：
- reply：有人问了问题且答案明确，或确认是设计如此 / 已有信息足够回答。给出英文回复全文，按下面的回复规范写，开头 @ 你在回复的人。
- fix：是 bug，原因和改法都清楚，适合直接修。
- ask：需要 Sunny 决定——需求不清、多个方案取舍、要改别的仓库、风险高，或任何表态（承诺时间、改需求、关闭 / 不修、把工作推给别人）。给出问题和 2-3 个选项；适合回复的选项附上回复全文。
- fyi：不需要做任何事（FYI、和 Sunny 无关、只是状态流转）。
- confidence：只有事实都查实、你很确定时才写"高"。commitment 如实填写。
- 任务已经在 In STG / QA PASSED / IN PROD：说明已经修好上了测试环境。除非评论里有人明确说还有问题，否则选 fyi，不要 ask。
- 变化里有「🔁 QA 打回」（状态从 In STG 或之后退回）：上次的修复没过 QA，优先处理。读 QA 的评论找出还差什么；能修就选 fix，看不出问题在哪就 ask 并在问题里写明 QA 说了什么。
- 不要编造；查不到就选 ask 或 fyi。`;

const skillBody = (raw: string) => raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();

export interface JudgeOptions {
  llm: LlmClient;
  model: string;
  jira?: JiraClient;
  store: Store;
  workspaceDir: string;
  boardText: () => Promise<string>;
  replySkill?: () => Promise<string | undefined>;
  onUsage?: (usage: Usage) => void;
}

export function createJudge(o: JudgeOptions): (e: IssueChangedEvent) => Promise<JudgePlan> {
  const tools = [...assistantTools({ jira: o.jira, store: o.store, boardText: o.boardText }), ...readOnlyTools(new Workspace(o.workspaceDir))];
  return async (e) => {
    const skill = await o.replySkill?.().catch(() => undefined);
    const system = skill ? `${SYSTEM}\n\n## 回复规范（jira-reply）\n${skillBody(skill)}` : SYSTEM;
    const f = e.issue.fields;
    const changes = e.changes
      .map((c) => `- ${isBounce([c]) ? '🔁 QA 打回 · ' : ''}${c.by ?? '有人'}：${c.kind === 'comment' ? `评论「${(c.text ?? c.detail).slice(0, 2000)}」${c.mentionsMe ? '（@ 了 Sunny）' : ''}` : c.detail}`)
      .join('\n');
    const prompt = `## ${e.issue.key} ${f.summary}
- 链接：${e.url}
- 类型 ${f.issuetype?.name ?? '?'} · 优先级 ${f.priority?.name ?? '?'} · 状态 ${f.status?.name ?? '?'} · 经办人 ${f.assignee?.displayName ?? '未分配'}

## 这次的变化
${changes || '（无）'}

先查清楚再给方案。`;
    const result = await runAgent({
      llm: o.llm,
      model: o.model,
      system,
      prompt,
      tools,
      finish: { spec: SUBMIT_PLAN_TOOL, parse: (input) => planSchema.parse(input) as JudgePlan },
      limits: { maxTurns: 15, maxInputTokens: 600_000, maxTokensPerTurn: 4_000 },
      onUsage: o.onUsage,
    });
    return result.output;
  };
}
