import { jiraTime } from '../jira/changes.js';
import type { JiraIssue } from '../jira/types.js';
import type { State } from '../store.js';

/** B2C 的工作流顺序；最后两个算"已完成"，看板上只显示数量 */
export const STATUS_ORDER = ['Backlog', 'Selected for Development', 'In Progress', 'IN DESIGN', 'IN DEV', 'In STG', 'QA PASSED', 'IN PROD', 'Closed'];
const STG_INDEX = STATUS_ORDER.indexOf('In STG');
const IN_PROGRESS_INDEX = STATUS_ORDER.indexOf('In Progress');
const MAX_ROWS = 20;
const MAX_LENGTH = 3800;

const escapeMrkdwn = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 状态在工作流里的位置；不认识的状态排在 In Progress 后面 */
function rank(status: string): number {
  const i = STATUS_ORDER.findIndex((s) => s.toLowerCase() === status.toLowerCase());
  return i >= 0 ? i : IN_PROGRESS_INDEX + 0.5;
}

const isDone = (i: JiraIssue) => i.fields.status?.statusCategory?.key === 'done';

/** 工作流里 In STG 之前的已知状态（打回只认退到这些状态；Done / Won't Do 这类不在流程里的不算） */
export function isBeforeStage(status: string): boolean {
  const i = STATUS_ORDER.findIndex((s) => s.toLowerCase() === status.toLowerCase());
  return i >= 0 && i < STG_INDEX;
}

/** 到了 In STG（或之后：QA PASSED / IN PROD / Closed）就说明已经修好上了测试环境 */
export function isFixedStage(status: string): boolean {
  const i = STATUS_ORDER.findIndex((s) => s.toLowerCase() === status.toLowerCase());
  return i >= STG_INDEX;
}

export function relativeTime(at: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - jiraTime(at)) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / (24 * 60))} 天前`;
}

const shanghaiClock = (d: Date) =>
  d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' });

export interface BoardInput {
  release: { key: string; title: string; url: string };
  /** release 下所有子任务（含已完成） */
  children: JiraIssue[];
  state: State;
  now: Date;
  issueUrl: (key: string) => string;
}

/** release 看板：进度条 + 按工作流分组；你的任务在前，🔔 是有新动静还没处理的 */
export function buildBoard(b: BoardInput): string {
  const { state, now } = b;
  const head = `📋 *<${b.release.url}|${b.release.key}> ${escapeMrkdwn(b.release.title)}* · 更新于 ${shanghaiClock(now)}`;
  if (b.children.length === 0) return `${head}\n这个 release 下还没有子任务。`;

  const reached = b.children.filter((i) => isDone(i) || rank(i.fields.status?.name ?? '') >= STG_INDEX).length;
  const filled = Math.round((reached / b.children.length) * 10);
  const progress = `${'▓'.repeat(filled)}${'░'.repeat(10 - filled)} ${reached} / ${b.children.length} 已到 STG 或之后`;

  const mine = (i: JiraIssue) => i.fields.assignee?.accountId === state.myAccountId;
  const row = (i: JiraIssue) => {
    const rec = state.issues[i.key];
    const who = mine(i) ? '你' : (i.fields.assignee?.displayName ?? '未分配');
    const parts = [who];
    if (rec?.lastActivity) parts.push(`${rec.lastActivity.by} ${relativeTime(rec.lastActivity.at, now)}${escapeMrkdwn(rec.lastActivity.action)}`);
    for (const url of rec?.fix?.status === 'pr_opened' ? (rec.fix.prUrls ?? []) : []) parts.push(`<${url}|PR>`);
    return `• <${b.issueUrl(i.key)}|${i.key}> ${escapeMrkdwn(i.fields.summary)}${rec?.unread ? ' 🔔' : ''} — ${parts.join(' · ')}`;
  };

  const groups = new Map<string, JiraIssue[]>();
  const done = new Map<string, number>();
  for (const i of b.children) {
    const status = i.fields.status?.name ?? '未知';
    if (isDone(i)) done.set(status, (done.get(status) ?? 0) + 1);
    else groups.set(status, [...(groups.get(status) ?? []), i]);
  }
  const ordered = [...groups.entries()].sort(([a], [z]) => rank(a) - rank(z));
  const byMineThenKey = (a: JiraIssue, z: JiraIssue) =>
    Number(mine(z)) - Number(mine(a)) || a.key.localeCompare(z.key, 'en', { numeric: true });

  const render = (maxRows: number) => {
    const lines = [head, progress];
    for (const [status, items] of ordered) {
      const sorted = [...items].sort(byMineThenKey);
      lines.push('', `*${escapeMrkdwn(status)}（${items.length}）*`, ...sorted.slice(0, maxRows).map(row));
      if (items.length > maxRows) lines.push(`…还有 ${items.length - maxRows} 个`);
    }
    if (done.size) lines.push('', `✅ 已完成 — ${[...done.entries()].map(([s, n]) => `${escapeMrkdwn(s)}：${n}`).join(' · ')}`);
    return lines.join('\n');
  };

  // 超长时每组少显示几行，保证一条消息放得下
  for (let rows = MAX_ROWS; rows > 0; rows -= 5) {
    const text = render(rows);
    if (text.length <= MAX_LENGTH) return text;
  }
  return render(1).slice(0, MAX_LENGTH);
}
