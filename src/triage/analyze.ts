import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { runAgent, type AgentLimits } from '../agent/loop.js';
import { readOnlyTools, Workspace } from '../agent/tools.js';
import { adfToText } from '../jira/adf.js';
import { summarizeTrigger } from '../jira/changes.js';
import type { IssueChangedEvent } from '../jira/watcher.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import { logger } from '../logger.js';
import type { TriageSummary } from '../types.js';

export interface AnalyzerOptions {
  llm: LlmClient;
  /** 传函数时每次分析取当前模型（卡片底部显示用） */
  model: string | (() => string);
  /** CareerTakes 工作区根目录（不是 git 仓库，里面是多个仓库） */
  workspaceDir: string;
  /** 报告保存目录 */
  reportsDir: string;
  /** 报告路径在卡片上显示为相对这个目录的路径 */
  displayBaseDir: string;
  limits: AgentLimits;
  now?: () => Date;
  /** 每次分析结束后报告 token 用量（失败也报告） */
  onUsage?: (usage: Usage) => void;
}

const submitSchema = z.object({
  symptom: z.string().min(1),
  root_cause: z.string().min(1),
  root_cause_confidence: z.enum(['高', '中', '低']),
  fix_plan: z.string().min(1),
  impact: z.string().min(1),
  affected_repos: z.array(z.string()).default([]),
  recommendation: z.enum(['fix', 'defer', 'close', 'need_info']),
  recommendation_reason: z.string().min(1),
  effort: z.enum(['S', 'M', 'L']),
  risk: z.enum(['低', '中', '高']),
  open_questions: z.array(z.string()).default([]),
  fix_options: z
    .array(z.object({ title: z.string().min(1), approach: z.string().min(1), files: z.array(z.string()).default([]), tradeoffs: z.string().default(''), recommended: z.boolean().default(false) }))
    .max(3)
    .default([]),
  sensitive: z.boolean().default(false),
  report_markdown: z.string().min(1),
}).refine((s) => s.recommendation !== 'fix' || s.affected_repos.length > 0, {
  // 修复流程按这个字段建 worktree；空了就没法修
  message: '建议修复时 affected_repos 必填：写要改代码的仓库目录名（例如 pathfinder-web）',
  path: ['affected_repos'],
});
export type TriageSubmission = z.infer<typeof submitSchema>;

export const SUBMIT_TOOL: ToolSpec = {
  name: 'submit_triage',
  description: '提交最终分诊结果。卡片字段要简短（每项 1-4 句，Slack 里阅读）；完整推理和证据放 report_markdown。',
  inputSchema: {
    type: 'object',
    properties: {
      symptom: { type: 'string', description: '问题现象：期望 vs 实际；需求类写要做什么' },
      root_cause: { type: 'string', description: '根本原因 + 关键证据（仓库/文件:行号）。只能推测时开头写"推测："' },
      root_cause_confidence: { type: 'string', enum: ['高', '中', '低'] },
      fix_plan: { type: 'string', description: '涉及仓库、文件、改法；有备选方案时一句话说明取舍' },
      impact: { type: 'string', description: '受影响页面/流程、回归风险、埋点事件影响、是否跨仓库' },
      affected_repos: {
        type: 'array',
        items: { type: 'string' },
        description: '要改代码的仓库目录名（根目录下的仓库名，如 pathfinder-web）。建议修复时必填',
      },
      recommendation: { type: 'string', enum: ['fix', 'defer', 'close', 'need_info'] },
      recommendation_reason: { type: 'string', description: '一句话理由' },
      effort: { type: 'string', enum: ['S', 'M', 'L'], description: 'S<半天，M 1-2 天，L 更多' },
      risk: { type: 'string', enum: ['低', '中', '高'] },
      open_questions: { type: 'array', items: { type: 'string' }, description: '需求不清或信息不足之处' },
      fix_options: {
        type: 'array',
        description: '修法，0-3 个（建议修复时至少 1 个）；只有一种明显修法就给 1 个。确实有不同取舍时才给多个，并标出推荐的那个',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '中文短标题，如「只改手机全屏页」' },
            approach: { type: 'string', description: '怎么改，一两句' },
            files: { type: 'array', items: { type: 'string' }, description: '要改的文件，写成 仓库/路径（可带 :行号）' },
            tradeoffs: { type: 'string', description: '利弊和影响范围，一句' },
            recommended: { type: 'boolean' },
          },
          required: ['title', 'approach', 'files', 'tradeoffs', 'recommended'],
        },
      },
      sensitive: { type: 'boolean', description: '改动是否碰到付费墙 / 登录态 / 埋点事件 / 多仓库共享的配置（如 campaigns.ts）' },
      report_markdown: {
        type: 'string',
        description: '完整报告（Markdown，中文）：现象、排查过程、证据代码片段、根因、方案（含备选）、影响、验收标准、待确认',
      },
    },
    required: [
      'symptom',
      'root_cause',
      'root_cause_confidence',
      'fix_plan',
      'impact',
      'recommendation',
      'recommendation_reason',
      'effort',
      'risk',
      'report_markdown',
    ],
  },
};

async function listRepos(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && existsSync(join(root, e.name, '.git'))).map((e) => e.name);
}

async function readIfExists(path: string, max = 12_000): Promise<string> {
  try {
    const text = await readFile(path, 'utf8');
    return text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
  } catch {
    return '';
  }
}

export async function buildSystemPrompt(workspaceDir: string): Promise<string> {
  const [repos, workspaceRules, releases] = await Promise.all([
    listRepos(workspaceDir),
    readIfExists(join(workspaceDir, 'CLAUDE.md')),
    readdir(join(workspaceDir, 'docs', 'releases')).catch(() => [] as string[]),
  ]);

  return `你是资深前端工程师兼 Jira 分诊助手。你的任务是：针对一个 Jira 任务，阅读真实代码，找出问题的根本原因，给出修复方案和影响范围，最后调用 submit_triage 提交结果，供工程师决定修复 / 暂缓 / 关闭。

## 硬性规则
- 你只有只读工具。不要尝试修改任何东西；这一步只做分析。
- 结论必须基于你实际读到的代码，并引用证据（仓库/文件:行号）。没找到证据就明确写"推测："并降低置信度，不要编造文件名或行号。
- 高效：先用 grep / find_files 定位，再用 read_file 读关键片段；不要逐个通读目录。整个分析控制在 15-25 次工具调用内。
- 需求不清、设计和数据冲突时，不要猜，写进 open_questions。
- 输出中文；代码、文件名、事件名保持原文。
- 评估影响时检查：跨仓库一致性（共享配置在多个仓库里各有一份）、埋点事件（src/trackEvents/）、付费墙/登录态等跨应用流程。

## 工作区
根目录下的仓库：${repos.join('、') || '（未发现）'}
${releases.length ? `docs/releases/ 下的需求文档：${releases.join('、')}（和任务相关时先读）` : ''}

## 工作区约定（CLAUDE.md，供你判断归属仓库和影响范围）
${workspaceRules || '（未找到 CLAUDE.md）'}
`;
}

export function buildUserPrompt(e: IssueChangedEvent): string {
  const f = e.issue.fields;
  const description = adfToText(f.description).slice(0, 8_000);
  const comments = (f.comment?.comments ?? []).slice(-10).map((c) => {
    const body = adfToText(c.body);
    return `- ${c.author?.displayName ?? '?'}（${c.created}）：${body.length > 1_500 ? `${body.slice(0, 1_500)}…` : body}`;
  });
  const changes = e.changes.map((c) => `- ${c.by ? `${c.by}：` : ''}${c.detail}`);

  return `请分析这个 Jira 任务。

## ${e.issue.key} ${f.summary}
- 链接：${e.url}
- 类型：${f.issuetype?.name ?? '?'} · 优先级：${f.priority?.name ?? '?'} · 状态：${f.status?.name ?? '?'}
- 报告人：${f.reporter?.displayName ?? '?'} · 创建：${f.created} · 更新：${f.updated}

### 本次触发
${changes.join('\n') || '- 手动触发'}

### 描述
${description || '（无描述）'}

### 最近评论
${comments.join('\n') || '（无评论）'}
`;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export function createAnalyzer(opts: AnalyzerOptions) {
  const now = opts.now ?? (() => new Date());
  const tools = readOnlyTools(new Workspace(opts.workspaceDir));

  return async function analyze(e: IssueChangedEvent): Promise<TriageSummary> {
    const started = Date.now();
    const system = await buildSystemPrompt(opts.workspaceDir);
    const model = typeof opts.model === 'function' ? opts.model() : opts.model;
    const result = await runAgent({
      llm: opts.llm,
      model,
      system,
      prompt: buildUserPrompt(e),
      tools,
      finish: { spec: SUBMIT_TOOL, parse: (input) => submitSchema.parse(input) },
      limits: opts.limits,
      onTurn: (turn, names) => logger.debug({ key: e.issue.key, turn, tools: names }, '分析中'),
      onUsage: opts.onUsage,
    });

    const s = result.output;
    const u = result.usage;
    const seconds = Math.round((Date.now() - started) / 1000);
    const meta = `${model.replace(/^.*anthropic\./, '')} · ${result.turns} 轮 / ${result.toolCalls} 次工具 · 输入 ${formatTokens(
      u.inputTokens + u.cacheReadInputTokens + u.cacheWriteInputTokens,
    )}（缓存 ${formatTokens(u.cacheReadInputTokens)}）/ 输出 ${formatTokens(u.outputTokens)} · ${seconds}s`;

    // 保存完整报告
    // 本地时间，如 20261208-1430
    const stamp = now()
      .toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false })
      .slice(0, 16)
      .replace(/-/g, '')
      .replace(' ', '-')
      .replace(':', '');
    const file = join(opts.reportsDir, `${stamp}-${e.issue.key}.md`);
    await mkdir(opts.reportsDir, { recursive: true });
    await writeFile(
      file,
      `# ${e.issue.key} ${e.issue.fields.summary}\n\n> ${e.url}\n> 触发：${summarizeTrigger(e.changes) || '手动'} · 建议：${s.recommendation} · 工作量 ${s.effort} · 风险 ${s.risk} · 根因置信度 ${s.root_cause_confidence}\n> ${meta}\n\n${s.report_markdown}\n`,
    );
    logger.info({ key: e.issue.key, file, turns: result.turns, usage: u }, '分析完成');

    return {
      issueKey: e.issue.key,
      title: e.issue.fields.summary,
      issueUrl: e.url,
      issueType: e.issue.fields.issuetype?.name ?? '?',
      priority: e.issue.fields.priority?.name ?? '?',
      status: e.issue.fields.status?.name ?? '?',
      trigger: summarizeTrigger(e.changes) || '手动分析',
      symptom: s.symptom,
      rootCause: `${s.root_cause}\n_置信度：${s.root_cause_confidence}_`,
      fixPlan: s.fix_plan,
      impact: s.affected_repos.length ? `${s.impact}\n_涉及仓库：${s.affected_repos.join('、')}_` : s.impact,
      recommendation: s.recommendation,
      recommendationReason: s.recommendation_reason,
      effort: s.effort,
      risk: s.risk,
      confidence: s.root_cause_confidence,
      affectedRepos: s.affected_repos,
      openQuestions: s.open_questions,
      ...(s.fix_options.length ? { fixOptions: s.fix_options } : {}),
      sensitive: s.sensitive,
      reportPath: relative(opts.displayBaseDir, file),
      meta,
    };
  };
}
