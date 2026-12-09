import type { IssueChange } from '../jira/changes.js';
import type { IssueChangedEvent } from '../jira/watcher.js';
import { isBeforeStage, isFixedStage } from '../release/board.js';
import type { IssueRecord } from '../store.js';

const COMMENT_MAX = 300;

/** QA 打回：状态从 In STG（或之后）退回到流程里更早的状态 */
export function isBounce(changes: IssueChange[]): boolean {
  return changes.some((c) => c.kind === 'field' && c.field === 'status' && !!c.from && !!c.to && isFixedStage(c.from) && isBeforeStage(c.to));
}

/** 手动要求、新分配给我的、或者我的任务被 QA 打回才自动跑分析；其余变化只发轻提醒（按钮里可以再点分析） */
export function routeChange(e: IssueChangedEvent, myAccountId: string): 'analyze' | 'notice' {
  if (e.source === 'manual' || e.changes.some((c) => c.kind === 'manual')) return 'analyze';
  const mine = e.issue.fields.assignee?.accountId === myAccountId;
  return mine && (e.changes.some((c) => c.kind === 'new_to_me') || isBounce(e.changes)) ? 'analyze' : 'notice';
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** 一次变化里的每一项写成一行：谁、做了什么 / 说了什么 */
export function noticeLines(
  changes: IssueChange[],
  o: { issueUrl: string; assigneeName?: string; mine: boolean },
): string[] {
  return changes.map((c) => {
    const by = c.by ?? '有人';
    if (c.kind === 'comment') {
      const link = c.commentId ? ` <${o.issueUrl}?focusedCommentId=${c.commentId}|查看评论>` : '';
      const said = clip(oneLine(c.text ?? c.detail), COMMENT_MAX);
      return `${c.mentionsMe ? '📣 @你 ' : ''}💬 ${by}：${said}${link}`;
    }
    if (c.kind === 'new_to_me') return o.mine ? `🆕 ${by}：${c.detail}` : `🆕 新子任务（${o.assigneeName ?? '未分配'}）`;
    if (c.kind === 'manual') return `🧠 ${c.detail}`;
    if (isBounce([c])) return `🔁 QA 打回 · ${by}：${c.detail}`;
    return `🔄 ${by}：${c.detail}`;
  });
}

/** 这次提醒发成新的根消息，还是续在这个任务之前的提醒线程里（上次已完成的任务重新开一条） */
export function planNotice(
  rec: IssueRecord | undefined,
): { mode: 'root'; count: 1 } | { mode: 'thread'; count: number; root: { channel: string; ts: string } } {
  if (!rec?.notice || rec.statusCategory === 'done') return { mode: 'root', count: 1 };
  return { mode: 'thread', count: rec.notice.count + 1, root: { channel: rec.notice.channel, ts: rec.notice.ts } };
}

/** 看板上的"最新动态"：最后一项变化，评论只取前 40 字 */
export function latestActivity(changes: IssueChange[]): NonNullable<IssueRecord['lastActivity']> | undefined {
  const last = changes.at(-1);
  if (!last) return undefined;
  const action =
    last.kind === 'comment'
      ? `评论：${clip(oneLine(last.text ?? last.detail), 40)}`
      : last.kind === 'new_to_me'
        ? '新任务'
        : last.detail;
  return { by: last.by ?? '有人', action, at: last.at };
}

/** 第二条提醒发到线程之前，先把第一条（只在根消息里）补进线程，免得根消息被换掉后看不到它 */
export function threadBackfill(rec: IssueRecord | undefined): string[] | undefined {
  const n = rec?.notice;
  if (!n || n.count !== 1 || rec?.statusCategory === 'done' || !n.lines?.length) return undefined;
  return n.lines;
}
