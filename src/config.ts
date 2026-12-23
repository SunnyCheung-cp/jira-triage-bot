import 'dotenv/config';
import { z } from 'zod';
import { parseModelPrices } from './budget/pricing.js';
import { blankToUndefined, boolEnv } from './envBool.js';
import { parseFixBases } from './fix/repos.js';

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

/** true / false；没设或空值用默认值 */
const boolean = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      try {
        return boolEnv(v, fallback);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: (err as Error).message });
        return z.NEVER;
      }
    });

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
  /** 扫"在范围外的任务里 @ 了我"的范围；设成空字符串就不扫 */
  JIRA_MENTION_JQL: z.string().default('project = B2C'),
  /** 是否忽略我自己的改动（自己加评论、改状态不提醒） */
  IGNORE_OWN_CHANGES: boolean(true),
  JIRA_WEBHOOK_SECRET: optional,
  PORT: z.coerce.number().int().positive().default(3000),
  DATA_DIR: z.string().default('./data'),

  // M3+ Bedrock：用 API Key（Bearer）鉴权
  AWS_BEARER_TOKEN_BEDROCK: optional,
  AWS_REGION: optional,
  /** DeepSeek 开放平台（OpenAI 兼容）；填了就能选 deepseek-chat */
  DEEPSEEK_API_KEY: optional,
  DEEPSEEK_BASE_URL: z.string().default('https://api.deepseek.com'),
  /** 可选的值见 docs/models.md；运行中可用私信「模型」切换（存 state.json，优先于这里） */
  ANALYSIS_MODEL: z.string().default('global.anthropic.claude-sonnet-5-5'),
  FIX_MODEL: z.string().default('global.anthropic.claude-opus-5-5'),
  /** 摘要 / 归纳类的轻活（devlog 草稿、部署失败解释、规则提炼） */
  LIGHT_MODEL: z.string().default('global.anthropic.claude-haiku-4-5-20251001-v1:0'),
  /** 单次分析的上限：轮数、累计输入 token（每轮会重发整段对话，开了缓存后大部分按缓存价计费） */
  ANALYSIS_MAX_TURNS: z.coerce.number().int().min(3).max(100).default(30),
  ANALYSIS_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(2_000_000),
  WORKSPACE_DIR: z.string().default('/Users/cpuser/Desktop/office/project/career'),

  // M4 自动修复：AUTO_FIX=true 时，满足门槛的任务分析完直接修；否则只能手动点「修复」
  AUTO_FIX: boolean(false),
  /** 自动驾驶：每个变化先由 AI 判断，能回复 / 修复的直接做，要表态的问你（私信「暂停自动」可临时关） */
  AUTOPILOT: boolean(true),
  /** 跟进机器人开的 PR：按 review 意见改代码 / 回复，合并后等 STG 部署成功再通知 QA */
  PR_FOLLOWUP: boolean(true),
  /** 开 PR 前让分析模型按团队 /review 清单审查修复 */
  FIX_REVIEW: boolean(true),
  /** 日报发到的频道（机器人要在里面）；空 = 不起草日报 */
  DEVLOG_CHANNEL: z.string().default('dev-log-sunny'),
  /** CircleCI 个人 token（只读）：部署失败时读失败步骤的日志让 AI 解释；不填就只给 job 链接 */
  CIRCLECI_TOKEN: z.string().optional(),
  /** staging 部署成功后跑 career-e2e-testing（onboarding 埋点检查，只访问 STG） */
  E2E_AFTER_STAGING: boolean(true),
  /** 本机 dashboard（只监听 127.0.0.1，D1 只读），默认关；需要 Node 24（node:sqlite + FTS5） */
  DASHBOARD: boolean(false),
  DASHBOARD_PORT: z.coerce.number().int().min(1).max(65535).default(4317),
  /** 单次修复的上限：轮数、累计输入 token */
  FIX_MAX_TURNS: z.coerce.number().int().min(3).max(100).default(40),
  FIX_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(3_000_000),
  /** M6 每日 AI 花费上限（美元，上海时区自然日），0 = 不限 */
  DAILY_BUDGET_USD: z.preprocess(blankToUndefined, z.coerce.number().min(0).default(100)),
  /** 覆盖内置单价（$/百万 token），例如填 Bedrock 的实际价格；JSON，键是 sonnet / opus / haiku / fable */
  MODEL_PRICES: optional,

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

const parsed = schema
  .superRefine((c, ctx) => {
    try {
      parseModelPrices(c.MODEL_PRICES);
    } catch (err) {
      ctx.addIssue({ code: 'custom', path: ['MODEL_PRICES'], message: (err as Error).message });
    }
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
export const modelPrices = parseModelPrices(config.MODEL_PRICES);
export type Config = typeof config;

export const jiraEnabled = Boolean(config.JIRA_BASE_URL && config.JIRA_EMAIL && config.JIRA_API_TOKEN);
export const bedrockEnabled = Boolean(config.AWS_BEARER_TOKEN_BEDROCK && config.AWS_REGION);
export const deepseekEnabled = Boolean(config.DEEPSEEK_API_KEY);
export const llmEnabled = bedrockEnabled || deepseekEnabled;

/** 每个仓库的修复基础分支（FIX_BASE_<仓库名>），没配的仓库用 origin/HEAD */
export const fixBases = parseFixBases(process.env);
