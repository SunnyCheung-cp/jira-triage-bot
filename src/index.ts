import { join } from 'node:path';
import type { Server } from 'node:http';
import { config, jiraEnabled } from './config.js';
import { JiraClient } from './jira/client.js';
import { JiraWatcher } from './jira/watcher.js';
import { ISSUE_KEY_RE, startWebhookServer } from './jira/webhook.js';
import { logger } from './logger.js';
import { onCommand, sendChangeNotice, sendText, slackApp } from './slack/app.js';
import { Store } from './store.js';

let watcher: JiraWatcher | undefined;
let webhookServer: Server | undefined;

function setupJira(): string {
  if (!jiraEnabled) {
    logger.warn('JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN 未填全，Jira 监控未启用');
    return '（Jira 监控未启用：.env 里的 Jira 配置还没填全）';
  }

  const store = new Store(join(config.DATA_DIR, 'state.json'));
  const jira = new JiraClient({
    baseUrl: config.JIRA_BASE_URL!,
    email: config.JIRA_EMAIL!,
    apiToken: config.JIRA_API_TOKEN!,
  });

  watcher = new JiraWatcher({
    jira,
    store,
    scopeJql: config.JIRA_SCOPE_JQL,
    ignoreOwn: config.IGNORE_OWN_CHANGES,
    notify: sendText,
    // M2：先发"有更新"提醒；M3 在这里换成"跑分析 → 发分诊卡片"
    onChange: async ({ issue, url, changes }) => {
      const msg = await sendChangeNotice({
        issueKey: issue.key,
        title: issue.fields.summary,
        url,
        issueType: issue.fields.issuetype?.name,
        priority: issue.fields.priority?.name,
        status: issue.fields.status?.name,
        changes,
      });
      store.update((s) => {
        const rec = s.issues[issue.key];
        if (rec) rec.slack = msg;
      });
    },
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

  onCommand(/^(?:check|检查)$/i, '`检查` 立即检查一次 Jira 更新', async () =>
    watcher?.triggerPoll('manual') ? '🔍 已开始检查，有更新会单独发给你' : '⏳ 已经在检查中了',
  );
  onCommand(/^(?:check|检查)\s+([A-Za-z][A-Za-z0-9_]*-\d+)$/i, '`检查 B2C-123` 检查指定任务', async (key) => {
    const k = key.toUpperCase();
    if (!ISSUE_KEY_RE.test(k)) return `任务号格式不对：${key}`;
    return watcher?.triggerIssue(k, 'manual') ? `🔍 正在检查 ${k}` : `⏳ ${k} 已在队列中`;
  });

  return config.TRIGGER_MODE === 'webhook'
    ? `（Jira：webhook 实时推送 + 每 30 分钟兜底轮询）`
    : `（Jira：每 ${interval} 分钟轮询一次）`;
}

async function main(): Promise<void> {
  await slackApp.start();
  logger.info('Slack Socket Mode 已连接');
  const jiraStatus = setupJira();
  await sendText(`🟢 Sunny-Sherlock 已上线，开始查案 🔍 ${jiraStatus}`);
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
