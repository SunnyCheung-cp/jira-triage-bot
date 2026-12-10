import type { JiraIssue } from '../jira/types.js';
import { isFixedStage } from '../release/board.js';
import type { State } from '../store.js';

/**
 * 扫一遍 release：挑出该主动处理的子任务——分配给我、没关闭、还没扫过（或扫过之后又变了），
 * 而且不是已经在等我决定 / 修复中 / 已开 PR / 我选了暂缓的。
 */
export function sweepCandidates(state: Pick<State, 'issues' | 'myAccountId'>, children: JiraIssue[]): JiraIssue[] {
  return children.filter((i) => {
    if (i.fields.assignee?.accountId !== state.myAccountId) return false;
    if (i.fields.status?.statusCategory?.key === 'done') return false;
    // 已经到 STG（或之后）说明修好了，不用再处理
    if (isFixedStage(i.fields.status?.name ?? '')) return false;
    const rec = state.issues[i.key];
    if (!rec) return true;
    if (rec.sweptUpdated === i.fields.updated) return false;
    if (rec.pendingDecision && !rec.pendingDecision.doneAt) return false;
    if (rec.plan && !rec.plan.doneAt) return false;
    if (rec.fix?.status === 'running' || rec.fix?.status === 'pr_opened') return false;
    if (rec.decision === 'defer') return false;
    return true;
  });
}
