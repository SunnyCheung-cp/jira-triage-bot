/**
 * M1 验收用：发一张假数据的分诊卡片到你的私信。
 * 先 `npm run dev` 启动机器人（负责接收按钮回调），再在另一个终端 `npm run demo`。
 */
import { sendTriage } from '../slack/app.js';
import type { TriageSummary } from '../types.js';

const demo: TriageSummary = {
  issueKey: 'DEMO-1',
  title: '【示例】新年促销倒计时在 iOS Safari 上显示 NaN',
  issueType: 'Bug',
  priority: 'High',
  status: 'To Do',
  trigger: '演示数据',
  symptom: '期望显示 `02:13:45`，实际在 iOS Safari 上显示 `NaN:NaN:NaN`。',
  rootCause: '（推测，置信度中）`new Date("2026-12-31 23:59:59")` 在 Safari 中无法解析带空格的日期字符串。',
  fixPlan: '改为 ISO 格式 `2026-12-31T23:59:59+08:00`；两个仓库的 `campaigns.ts` 都要改。',
  impact: 'pathfinder-web 付费墙、career-takes-web `/pricing`；不影响埋点事件。',
  recommendation: 'fix',
  recommendationReason: '影响促销转化，改动小（S），风险低。',
  effort: 'S',
  risk: '低',
  confidence: '中',
  affectedRepos: ['pathfinder-web', 'career-takes-web'],
  openQuestions: ['倒计时结束后是隐藏还是显示"已结束"？'],
};

const { ts } = await sendTriage(demo);
console.log(`已发送示例卡片（ts=${ts}），去 Slack 私信里点按钮试试。`);
process.exit(0);
