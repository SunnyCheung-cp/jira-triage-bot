import type { TriageSummary } from '../types.js';

/**
 * 修之前要不要先给你看方案：有多种修法、工作量 ≥ M、风险 ≥ 中、跨仓库、碰敏感区，任一条成立。
 * 返回原因（空 = 可以直接修）。
 */
export function planReasons(t: Pick<TriageSummary, 'fixOptions' | 'effort' | 'risk' | 'affectedRepos' | 'sensitive'>): string[] {
  const reasons: string[] = [];
  if ((t.fixOptions?.length ?? 0) >= 2) reasons.push(`有 ${t.fixOptions!.length} 种修法`);
  if (t.effort !== 'S') reasons.push(`工作量 ${t.effort}`);
  if (t.risk !== '低') reasons.push(`风险${t.risk}`);
  if (t.affectedRepos.length > 1) reasons.push('跨仓库');
  if (t.sensitive) reasons.push('碰到付费墙 / 登录 / 埋点 / 共享配置');
  return reasons;
}
