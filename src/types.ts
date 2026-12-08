export type Decision = 'fix' | 'defer' | 'close';

export const DECISION_LABEL: Record<Decision, string> = {
  fix: '修复',
  defer: '暂缓',
  close: '关闭',
};

export type Recommendation = Decision | 'need_info';

/** 分析结果在 Slack 卡片上展示的摘要（完整报告另存 Markdown） */
export interface TriageSummary {
  issueKey: string;
  title: string;
  issueUrl?: string;
  issueType: string;
  priority: string;
  status: string;
  /** 本次触发原因，例如"新评论"、"每日汇总" */
  trigger: string;
  symptom: string;
  rootCause: string;
  fixPlan: string;
  impact: string;
  recommendation: Recommendation;
  recommendationReason: string;
  effort: 'S' | 'M' | 'L';
  risk: '低' | '中' | '高';
  openQuestions: string[];
  reportPath?: string;
  /** 卡片底部的小字：模型、轮数、token 用量 */
  meta?: string;
}
