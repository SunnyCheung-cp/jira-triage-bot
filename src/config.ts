import 'dotenv/config';
import { z } from 'zod';
import { parseFixBases } from './fix/repos.js';

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-', 'SLACK_BOT_TOKEN 应以 xoxb- 开头'),
  SLACK_APP_TOKEN: z.string().startsWith('xapp-', 'SLACK_APP_TOKEN 应以 xapp- 开头'),
  SLACK_OWNER_USER_ID: z.string().regex(/^[UW][A-Z0-9]+$/, 'SLACK_OWNER_USER_ID 应形如 U0123456789'),

  // M2+ Jira：三项都填才启用监控
  JIRA_BASE_URL: optional,
  JIRA_EMAIL: optional,
  JIRA_API_TOKEN: optional,
  /** poll：定时轮询（默认，不需要公网地址）；webhook：Jira Automation 推送 + 低频轮询兜底 */
  TRIGGER_MODE: z.enum(['poll', 'webhook']).default('poll'),
  POLL_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(120).default(5),
  JIRA_SCOPE_JQL: z.string().default('assignee = currentUser() AND statusCategory != Done'),
  /** 是否忽略我自己的改动（自己加评论、改状态不提醒） */
  IGNORE_OWN_CHANGES: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  JIRA_WEBHOOK_SECRET: optional,
  PORT: z.coerce.number().int().positive().default(3000),
  DATA_DIR: z.string().default('./data'),

  // M3+ Bedrock：用 API Key（Bearer）鉴权
  AWS_BEARER_TOKEN_BEDROCK: optional,
  AWS_REGION: optional,
  ANALYSIS_MODEL: z.string().default('global.anthropic.claude-sonnet-5-5'),
  FIX_MODEL: z.string().default('global.anthropic.claude-opus-5-5'),
  /** 单次分析的上限：轮数、累计输入 token（每轮会重发整段对话，开了缓存后大部分按缓存价计费） */
  ANALYSIS_MAX_TURNS: z.coerce.number().int().min(3).max(100).default(30),
  ANALYSIS_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(2_000_000),
  WORKSPACE_DIR: z.string().default('/Users/cpuser/Desktop/office/project/career'),

  // M4 自动修复：AUTO_FIX=true 时，满足门槛的任务分析完直接修；否则只能手动点「修复」
  AUTO_FIX: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** 单次修复的上限：轮数、累计输入 token */
  FIX_MAX_TURNS: z.coerce.number().int().min(3).max(100).default(40),
  FIX_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(3_000_000),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

const parsed = schema
  .superRefine((c, ctx) => {
    if (c.TRIGGER_MODE === 'webhook' && (!c.JIRA_WEBHOOK_SECRET || c.JIRA_WEBHOOK_SECRET.length < 16)) {
      ctx.addIssue({ code: 'custom', path: ['JIRA_WEBHOOK_SECRET'], message: 'webhook 模式需要至少 16 位的密钥' });
    }
  })
  .safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
  console.error(`配置错误，请检查 .env（参考 .env.example）：\n${lines.join('\n')}`);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;

export const jiraEnabled = Boolean(config.JIRA_BASE_URL && config.JIRA_EMAIL && config.JIRA_API_TOKEN);
export const llmEnabled = Boolean(config.AWS_BEARER_TOKEN_BEDROCK && config.AWS_REGION);

/** 每个仓库的修复基础分支（FIX_BASE_<仓库名>），没配的仓库用 origin/HEAD */
export const fixBases = parseFixBases(process.env);
