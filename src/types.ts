export type Decision = 'fix' | 'defer' | 'reply';

export const DECISION_LABEL: Record<Decision, string> = {
  fix: '修复',
  defer: '暂缓',
  reply: '回复',
};

/** AI 的建议仍然可以是 close（不修），只是卡片上不再有「关闭」按钮 */
export type Recommendation = 'fix' | 'defer' | 'close' | 'need_info';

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
  confidence: '高' | '中' | '低';
  affectedRepos: string[];
  openQuestions: string[];
  /** 修法（0-3 个）；有 2 个以上时先发方案卡让你选 */
  fixOptions?: FixOption[];
  /** 碰到付费墙 / 登录 / 埋点 / 共享配置 */
  sensitive?: boolean;
  reportPath?: string;
  /** 卡片底部的小字：模型、轮数、token 用量 */
  meta?: string;
}

export interface FixOption {
  title: string;
  /** 怎么改（英文或中文，一两句） */
  approach: string;
  /** 要改的文件：仓库/路径 */
  files: string[];
  /** 利弊 / 影响范围 */
  tradeoffs: string;
  recommended: boolean;
}
