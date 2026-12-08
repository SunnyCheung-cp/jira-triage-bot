import pino from 'pino';

// 直接读环境变量，避免 logger 依赖 config（测试时不需要 Slack 配置）
export const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
