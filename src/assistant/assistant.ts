import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import { readOnlyTools, Workspace } from '../agent/tools.js';
import type { JiraClient } from '../jira/client.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { Store } from '../store.js';
import { assistantTools } from './tools.js';

const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('comment'), issueKey: z.string().min(1), text: z.string().min(1) }),
  z.object({ type: z.literal('transition'), issueKey: z.string().min(1), status: z.string().min(1) }),
  z.object({ type: z.literal('fix'), issueKey: z.string().min(1), reason: z.string().optional() }),
]);
export type AssistantAction = z.infer<typeof actionSchema>;

const answerSchema = z.object({
  answer: z.string().min(1),
  actions: z.array(actionSchema).default([]),
  slack_reply: z.string().optional(),
});

export const SUBMIT_ANSWER_TOOL: ToolSpec = {
  name: 'submit_answer',
  description:
    '给出最终回答。answer 用中文、Slack mrkdwn。想发 Jira 评论、改状态或修复代码时放进 actions，机器人会给确认按钮，点了才执行；不要在 answer 里说"已经发了 / 已经改了"。',
  inputSchema: {
    type: 'object',
    properties: {
      answer: { type: 'string' },
      slack_reply: { type: 'string', description: '起草模式：替 Sunny 发到频道线程的回复（和原消息同一种语言，口吻是 Sunny 本人）' },
      actions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['comment', 'transition', 'fix'] },
            issueKey: { type: 'string' },
            text: { type: 'string', description: 'type=comment：要发的英文评论全文' },
            status: { type: 'string', description: 'type=transition：目标状态名，如 In Progress' },
            reason: { type: 'string', description: 'type=fix：一句中文说明要怎么修' },
          },
          required: ['type', 'issueKey'],
        },
      },
    },
    required: ['answer'],
  },
};

export interface AssistantOptions {
  llm: LlmClient;
  model: string;
  jira?: JiraClient;
  store: Store;
  workspaceDir: string;
  boardText: () => Promise<string>;
  /** jira-reply skill：助手起草评论时也按它写 */
  replySkill?: () => Promise<string | undefined>;
  onUsage?: (usage: Usage) => void;
}

/** chat：Sunny 私信问你；draft：频道里有人 @ Sunny，帮他理解并起草回复；colleague：同事 @ 机器人提问 */
export type AskMode = 'chat' | 'draft' | 'colleague';

const MODE_PROMPT: Record<AskMode, string> = {
  chat: '',
  draft: `## 这次的任务：起草
频道里有同事 @ 了 Sunny（消息在下面）。先查清背景（相关 Jira、代码、release 看板），然后：
- answer：用中文一两句说清对方要什么、你的判断。
- slack_reply：替 Sunny 起草一条回复，用和原消息相同的语言，口吻是 Sunny 本人，简短、直接；涉及承诺时间或答应改需求时写得保守，留给 Sunny 改。
- 如果需要动手（修某个任务、发 Jira 评论、改状态），照常放进 actions。`,
  colleague: `## 这次的任务：回答同事
这是频道里的同事 @ 了机器人，不是 Sunny 本人。
- 只回答事实：任务状态、谁在做、有没有 PR、release 进度。用和对方相同的语言。
- 不替 Sunny 表态：不承诺时间、不答应改需求、不说要关闭或不修；遇到这类问题，说明当前事实并请对方直接问 Sunny。
- 你不能做任何写操作，actions 留空。`,
};

export interface AskInput {
  question: string;
  /** 这个线程里之前的消息（纯文本） */
  history: { role: 'user' | 'assistant'; text: string }[];
  /** 线程里提到的任务号 */
  issueKeys: string[];
  mode?: AskMode;
}

const SYSTEM = `你是 Sunny（前端工程师）在 Slack 私信里的 Jira 助手。Sunny 不想自己去翻 Jira，你替他查、整理、分析。

- 用中文回答，简洁，先给结论；提到任务写任务号。Slack mrkdwn，不要用 Markdown 标题。
- 需要事实时先用工具查（jira_issue / jira_search / release_board / local_records），不要凭记忆编。查不到就直说。
- 涉及代码原因时可以用读代码的工具，引用 仓库/文件:行号。
- 你没有任何写权限。要发 Jira 评论、改状态或修复代码，放进 submit_answer 的 actions，Sunny 点确认后机器人才会执行；回答里不要声称已经做了。
- 找到了明确的修复方案时，在 actions 里加 { type: 'fix', issueKey, reason }：Sunny 点「修复」后，机器人会在独立的 worktree 里改代码、跑检查、开 PR 并回复 Jira。不要只告诉他"你自己改"。
- 评论用英文，按下面的回复规范写（以 Sunny 本人的名义发出）。
- 最后一定调用 submit_answer。`;

const skillBody = (raw: string) => raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();

export interface AskResult {
  answer: string;
  actions: AssistantAction[];
  /** 起草模式的回复草稿 */
  slackReply?: string;
}

export function createAssistant(o: AssistantOptions): { ask(input: AskInput): Promise<AskResult> } {
  const tools = [...assistantTools({ jira: o.jira, store: o.store, boardText: o.boardText }), ...readOnlyTools(new Workspace(o.workspaceDir))];
  return {
    async ask({ question, history, issueKeys, mode = 'chat' }) {
      const skill = await o.replySkill?.().catch(() => undefined);
      const base = skill ? `${SYSTEM}\n\n## 回复规范（jira-reply）\n${skillBody(skill)}` : SYSTEM;
      const system = MODE_PROMPT[mode] ? `${base}\n\n${MODE_PROMPT[mode]}` : base;
      const context = history.length
        ? `## 这个对话之前的消息\n${history.map((h) => `${h.role === 'user' ? 'Sunny' : '助手'}：${h.text.slice(0, 2000)}`).join('\n')}\n\n`
        : '';
      const keys = issueKeys.length ? `## 这个对话相关的任务\n${issueKeys.join('、')}\n\n` : '';
      const result = await runAgent({
        llm: o.llm,
        model: o.model,
        system,
        prompt: `${context}${keys}## Sunny 现在问\n${question}`,
        tools,
        finish: { spec: SUBMIT_ANSWER_TOOL, parse: (input) => answerSchema.parse(input) },
        limits: { maxTurns: 15, maxInputTokens: 500_000, maxTokensPerTurn: 4_000 },
        onUsage: o.onUsage,
      });
      return {
        answer: result.output.answer,
        // 同事问的问题：不管模型给了什么，都不执行写操作
        actions: mode === 'colleague' ? [] : result.output.actions,
        ...(result.output.slack_reply ? { slackReply: result.output.slack_reply } : {}),
      };
    },
  };
}
