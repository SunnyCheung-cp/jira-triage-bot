import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { config, jiraEnabled, llmEnabled } from './config.js';
import { JiraClient } from './jira/client.js';
import type { IssueChangedEvent } from './jira/watcher.js';
import { JiraWatcher } from './jira/watcher.js';
import { ISSUE_KEY_RE, startWebhookServer } from './jira/webhook.js';
import { BedrockClient } from './llm/bedrock.js';
import { logger } from './logger.js';
import { createReplyDrafter } from './reply/draft.js';
import { createReplyFlow } from './reply/flow.js';
import {
  onCommand,
  onDecision,
  onReply,
  replyInThread,
  sendChangeNotice,
  sendText,
  sendTriage,
  slackApp,
  type MessageRef,
} from './slack/app.js';
import { Store } from './store.js';
import { createAnalyzer } from './triage/analyze.js';

const dataDir = resolve(config.DATA_DIR);
const store = new Store(join(dataDir, 'state.json'));

// Node 全局 fetch 不读代理环境变量；Bedrock 请求按 https_proxy / http_proxy / no_proxy 走代理，没设时直连
const proxyAgent = new EnvHttpProxyAgent();
const proxiedFetch = ((input: string | URL, init?: RequestInit) =>
  undiciFetch(input, { ...(init as UndiciRequestInit), dispatcher: proxyAgent })) as unknown as typeof fetch;

let watcher: JiraWatcher | undefined;
let webhookServer: Server | undefined;

const llm = llmEnabled
  ? new BedrockClient({
      region: config.AWS_REGION!,
      apiKey: config.AWS_BEARER_TOKEN_BEDROCK!,
      fetchImpl: proxiedFetch,
    })
  : undefined;

const jira = jiraEnabled
  ? new JiraClient({ baseUrl: config.JIRA_BASE_URL!, email: config.JIRA_EMAIL!, apiToken: config.JIRA_API_TOKEN! })
  : undefined;

const analyze = llm
  ? createAnalyzer({
      llm,
      model: config.ANALYSIS_MODEL,
      workspaceDir: config.WORKSPACE_DIR,
      reportsDir: join(dataDir, 'reports'),
      displayBaseDir: process.cwd(),
      limits: {
        maxTurns: config.ANALYSIS_MAX_TURNS,
        maxInputTokens: config.ANALYSIS_MAX_INPUT_TOKENS,
        maxTokensPerTurn: 8_000,
      },
    })
  : undefined;

/** 有效变化 → （有 Bedrock 时）AI 分析 → 分诊卡片；分析失败时退回普通提醒 */
async function handleChange(e: IssueChangedEvent): Promise<void> {
  const notice = {
    issueKey: e.issue.key,
    title: e.issue.fields.summary,
    url: e.url,
    issueType: e.issue.fields.issuetype?.name,
    priority: e.issue.fields.priority?.name,
    status: e.issue.fields.status?.name,
    changes: e.changes,
  };

  let ref: MessageRef;
  if (!analyze) {
    ref = await sendChangeNotice(notice);
  } else {
    ref = await sendText(`🔍 正在分析 <${e.url}|${e.issue.key}> ${e.issue.fields.summary}…`);
    try {
      const summary = await analyze(e);
      await sendTriage(summary, ref);
      // 点「回复」时要用分析结果生成草稿
      store.update((s) => {
        const rec = s.issues[e.issue.key];
        if (rec) rec.triage = { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) };
      });
    } catch (err) {
      logger.error({ err, key: e.issue.key }, 'AI 分析失败');
      await sendChangeNotice(notice, ref);
      await replyInThread(ref, `❌ AI 分析失败：${String(err).slice(0, 500)}\n可以私信发 \`分析 ${e.issue.key}\` 重试。`);
    }
  }

  store.update((s) => {
    const rec = s.issues[e.issue.key];
    if (rec) rec.slack = ref;
  });
}

function recordDecision(key: string, decision: 'defer'): void {
  store.update((s) => {
    const rec = s.issues[key];
    if (rec) rec.decision = decision;
  });
}

onDecision('defer', async ({ issueKey, reply }) => {
  recordDecision(issueKey, 'defer');
  await reply(`⏸ 已暂缓 *${issueKey}*。之后有新的有效更新会重新分析并提醒你。`);
});
onReply(
  createReplyFlow({
    store,
    jira,
    drafter: llm ? createReplyDrafter({ llm, model: config.ANALYSIS_MODEL }) : undefined,
  }),
);
// 修复流程在 M4 实现，暂时沿用 slack/app.ts 里的默认回执

function setupJira(): string {
  if (!jira) {
    logger.warn('JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN 未填全，Jira 监控未启用');
    return 'Jira 监控未启用（.env 里的 Jira 配置还没填全）';
  }

  watcher = new JiraWatcher({
    jira,
    store,
    scopeJql: config.JIRA_SCOPE_JQL,
    ignoreOwn: config.IGNORE_OWN_CHANGES,
    notify: async (t) => {
      await sendText(t);
    },
    onChange: handleChange,
  });

  // webhook 模式下轮询改为每 30 分钟兜底一次（Mac 睡眠期间漏掉的推送靠它补）
  const interval = config.TRIGGER_MODE === 'webhook' ? 30 : config.POLL_INTERVAL_MINUTES;
  watcher.start(interval);

  if (config.TRIGGER_MODE === 'webhook') {
    webhookServer = startWebhookServer({
      port: config.PORT,
      secret: config.JIRA_WEBHOOK_SECRET!,
      onIssue: (key) => watcher?.triggerIssue(key, 'webhook'),
    });
  }

  const parseKey = (raw: string) => {
    const k = raw.toUpperCase();
    if (!ISSUE_KEY_RE.test(k)) throw new Error(`任务号格式不对：${raw}`);
    return k;
  };

  onCommand(/^(?:check|检查)$/i, '`检查` 立即检查一次 Jira 更新', async () =>
    watcher?.triggerPoll('manual') ? '🔍 已开始检查，有更新会单独发给你' : '⏳ 已经在检查中了',
  );
  onCommand(/^(?:check|检查)\s+(\S+)$/i, '`检查 B2C-123` 检查指定任务有没有新变化', async (raw) => {
    const k = parseKey(raw);
    return watcher?.triggerIssue(k, 'manual') ? `🔍 正在检查 ${k}` : `⏳ ${k} 已在队列中`;
  });
  onCommand(/^(?:analy[sz]e|分析)\s+(\S+)$/i, '`分析 B2C-123` 不管有没有变化，强制分析一次', async (raw) => {
    const k = parseKey(raw);
    if (!analyze) return 'AI 分析未启用（.env 里没有 Bedrock 配置）';
    return watcher?.forceIssue(k) ? `🧠 已排队分析 ${k}，完成后发卡片给你` : `⏳ ${k} 已在队列中`;
  });

  return config.TRIGGER_MODE === 'webhook' ? 'Jira：webhook 推送 + 每 30 分钟兜底轮询' : `Jira：每 ${interval} 分钟轮询`;
}

async function main(): Promise<void> {
  await slackApp.start();
  logger.info('Slack Socket Mode 已连接');
  const jiraStatus = setupJira();
  const llmStatus = analyze ? `AI 分析：${config.ANALYSIS_MODEL.replace(/^.*anthropic\./, '')}` : 'AI 分析未启用';
  await sendText(`🟢 Sunny-Sherlock 已上线，开始查案 🔍\n${jiraStatus} · ${llmStatus}`);
}

const shutdown = async (signal: string) => {
  logger.info({ signal }, '正在关闭');
  watcher?.stop();
  webhookServer?.close();
  await slackApp.stop().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  logger.fatal({ err }, '启动失败');
  process.exit(1);
});
