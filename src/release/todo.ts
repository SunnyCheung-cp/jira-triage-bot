import { jiraTime } from '../jira/changes.js';
import type { AdfNode, JiraIssue } from '../jira/types.js';
import type { State } from '../store.js';
import { isFixedStage, relativeTime } from './board.js';

/** 等别人回复超过这么多天：总结里提醒，并给「📤 追问」按钮 */
export const STALE_DAYS = 2;
const MAX_ROWS = 15;
const DAY_MS = 86_400_000;

export interface StaleItem {
  key: string;
  title: string;
  url: string;
  /** 你最后一条评论里 @ 的人（就是在等谁） */
  waitingOn: string[];
  days: number;
}

export interface TodoInput {
  release: { key: string };
  /** release 的子任务，要带评论（getIssue 的详情） */
  issues: JiraIssue[];
  state: Pick<State, 'issues'>;
  myAccountId: string;
  now: Date;
  issueUrl: (key: string) => string;
}

const GROUPS = [
  { id: 'decide', title: '🙋 等你决定' },
  { id: 'waiting', title: '💬 等别人回复' },
  { id: 'fixing', title: '🛠 修复中 / PR' },
  { id: 'deferred', title: '⏸ 暂缓' },
  { id: 'yours', title: '📭 等你处理' },
] as const;
type GroupId = (typeof GROUPS)[number]['id'];

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** ADF 里 mention 的名字（去掉开头的 @） */
function mentionNames(node: AdfNode | string | null | undefined): string[] {
  if (!node || typeof node === 'string') return [];
  const names: string[] = [];
  const walk = (n: AdfNode) => {
    if (n.type === 'mention' && typeof n.attrs?.text === 'string') names.push(n.attrs.text.replace(/^@/, ''));
    n.content?.forEach(walk);
  };
  walk(node);
  return [...new Set(names)];
}

/** 最后一条评论是我发的：返回我在里面 @ 的人（在等谁）；不是在等别人时返回 undefined */
export function waitingOn(issue: JiraIssue, myAccountId: string): string[] | undefined {
  const last = (issue.fields.comment?.comments ?? []).at(-1);
  return last && last.author?.accountId === myAccountId ? mentionNames(last.body) : undefined;
}

/**
 * 我的待跟进：当前 release 下分给我、没关闭、还没到 STG 的子任务，按「现在球在谁那」分组。
 * 等别人回复 = 最后一条评论是我发的（包括机器人以我的名义发的）。
 */
export function buildTodo(o: TodoInput): { text: string; stale: StaleItem[] } {
  const groups: Record<GroupId, string[]> = { decide: [], waiting: [], fixing: [], deferred: [], yours: [] };
  const stale: StaleItem[] = [];
  const mine = o.issues.filter(
    (i) => i.fields.assignee?.accountId === o.myAccountId && i.fields.status?.statusCategory?.key !== 'done' && !isFixedStage(i.fields.status?.name ?? ''),
  );
  for (const i of [...mine].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))) {
    const rec = o.state.issues[i.key];
    const head = `• <${o.issueUrl(i.key)}|${i.key}> ${escapeText(i.fields.summary)}`;
    const last = (i.fields.comment?.comments ?? []).at(-1);
    if (rec?.pendingDecision && !rec.pendingDecision.doneAt) {
      groups.decide.push(head);
    } else if (rec?.plan && !rec.plan.doneAt) {
      groups.decide.push(`${head} — 选方案`);
    } else if (rec?.fix?.status === 'running' || rec?.fix?.status === 'pr_opened') {
      const f = rec.fix;
      const urls = f.prUrls ?? [];
      const state =
        f.status === 'running' ? '修复中' : urls.length && urls.every((u) => f.followup?.merged[u]) ? '已合并，等上 STG' : `PR 待合并 ${urls.map((u) => `<${u}|#${u.split('/').at(-1)}>`).join(' ')}`;
      groups.fixing.push(`${head} — ${state}`);
    } else if (rec?.decision === 'defer') {
      groups.deferred.push(head);
    } else if (last && waitingOn(i, o.myAccountId)) {
      const names = waitingOn(i, o.myAccountId)!;
      const days = Math.floor((o.now.getTime() - jiraTime(last.created)) / DAY_MS);
      groups.waiting.push(`${head} — ${names.length ? `问了 ${escapeText(names.join('、'))}` : '你最后回复'} · 已等 ${days} 天`);
      if (days >= STALE_DAYS) stale.push({ key: i.key, title: i.fields.summary, url: o.issueUrl(i.key), waitingOn: names, days });
    } else {
      groups.yours.push(`${head} — ${last ? `${escapeText(last.author?.displayName ?? '有人')} ${relativeTime(last.created, o.now)}说话` : '还没有评论'}`);
    }
  }
  stale.sort((a, b) => b.days - a.days);
  if (!mine.length) return { text: `📌 *${o.release.key} 我的待跟进*\n没有待跟进的（你的子任务都关了或已到 STG）。`, stale };
  const lines = [`📌 *${o.release.key} 我的待跟进（${mine.length}）*`];
  for (const g of GROUPS) {
    const rows = groups[g.id];
    if (!rows.length) continue;
    lines.push(`*${g.title}（${rows.length}）*`, ...rows.slice(0, MAX_ROWS));
    if (rows.length > MAX_ROWS) lines.push(`…还有 ${rows.length - MAX_ROWS} 个`);
  }
  return { text: lines.join('\n'), stale };
}

/** 追问的英文草稿（@ 等的人；你可以改了再发） */
export function nudgeText(waitingOn: string[]): string {
  return waitingOn.length
    ? `${waitingOn.map((n) => `@${n}`).join(' ')} following up on my last comment — could you take a look when you get a chance?`
    : 'Following up on my last comment — could anyone take a look when you get a chance?';
}
