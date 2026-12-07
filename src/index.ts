import { logger } from './logger.js';
import { sendText, slackApp } from './slack/app.js';

async function main(): Promise<void> {
  await slackApp.start();
  logger.info('Slack Socket Mode 已连接');
  await sendText('🟢 Jira 分诊助手已上线');
}

const shutdown = async (signal: string) => {
  logger.info({ signal }, '正在关闭');
  await slackApp.stop().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  logger.fatal({ err }, '启动失败');
  process.exit(1);
});
