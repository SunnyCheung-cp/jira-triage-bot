import 'dotenv/config';
import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-', 'SLACK_BOT_TOKEN 应以 xoxb- 开头'),
  SLACK_APP_TOKEN: z.string().startsWith('xapp-', 'SLACK_APP_TOKEN 应以 xapp- 开头'),
  SLACK_OWNER_USER_ID: z.string().regex(/^[UW][A-Z0-9]+$/, 'SLACK_OWNER_USER_ID 应形如 U0123456789'),

  // M2+
  JIRA_BASE_URL: optional,
  JIRA_EMAIL: optional,
  JIRA_API_TOKEN: optional,
  JIRA_WEBHOOK_SECRET: optional,
  PORT: z.coerce.number().int().positive().default(3000),

  // M3+
  AWS_PROFILE: optional,
  AWS_REGION: optional,
  WORKSPACE_DIR: z.string().default('/Users/cpuser/Desktop/office/project/career'),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
  console.error(`配置错误，请检查 .env（参考 .env.example）：\n${lines.join('\n')}`);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;
