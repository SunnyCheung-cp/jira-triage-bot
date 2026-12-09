import { adfMentions, adfToText, preview } from './adf.js';
import type { JiraChangelogEntry, JiraComment, JiraIssue } from './types.js';

/** Jira 时间形如 2026-12-08T10:15:30.123+0800，补上冒号再解析更稳 */
export function jiraTime(s: string): number {
  return Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
}

/**
 * 值得重新分析的字段（changelog 里的 field 名，小写比较）。
 * 其它字段（Sprint、Rank、labels、工时、Story Points…）只更新记录，不提醒。
 */
export const MEANINGFUL_FIELDS = new Set([
  'summary',
  'description',
  'priority',
  'status',
  'assignee',
  'attachment',
  'issuetype',
  'resolution',
  'environment',
  'fix version',
  'link',
]);

/** sweep：「扫一遍」主动处理，没有新变化 */
export type ChangeKind = 'new_to_me' | 'comment' | 'field' | 'manual' | 'sweep';

export interface IssueChange {
  kind: ChangeKind;
  /** kind=field 时的字段名（小写）和原值 / 新值 */
  field?: string;
  from?: string;
  to?: string;
  by?: string;
  at: string;
  /** 给人看的中文描述 */
  detail: string;
  /** kind=comment：评论 id（拼评论链接）、纯文本全文、是否 @ 了我 */
  commentId?: string;
  text?: string;
  mentionsMe?: boolean;
}

export interface DetectInput {
  issue: JiraIssue;
  changelog: JiraChangelogEntry[];
  /** 上次记录的 updated；undefined 表示这个任务第一次出现在我的列表里 */
  lastSeenUpdated?: string;
  /** 第一次出现时，用上次轮询时间作为比较起点 */
  fallbackSince: string;
  myAccountId: string;
  /** 是否忽略我自己做的改动（默认 true） */
  ignoreOwn?: boolean;
}

export interface DetectResult {
  meaningful: IssueChange[];
  /** 被忽略的改动数量（自己的 / 小字段），用于日志 */
  ignoredOwn: number;
  ignoredMinor: number;
}

const FIELD_LABEL: Record<string, string> = {
  summary: '标题',
  description: '描述',
  priority: '优先级',
  status: '状态',
  assignee: '经办人',
  attachment: '附件',
  issuetype: '类型',
  resolution: '解决结果',
  environment: '环境',
  'fix version': '修复版本',
  link: '关联任务',
};

function describeItem(field: string, from?: string | null, to?: string | null): string {
  const label = FIELD_LABEL[field] ?? field;
  if (field === 'description') return '修改了描述';
  if (field === 'attachment') return to ? `新增附件 ${to}` : `删除附件 ${from ?? ''}`.trim();
  if (field === 'link') return to ? `新增关联：${to}` : `移除关联：${from ?? ''}`;
  return `${label}：${from || '空'} → ${to || '空'}`;
}

export function detectChanges(input: DetectInput): DetectResult {
  const { issue, changelog, myAccountId } = input;
  const ignoreOwn = input.ignoreOwn ?? true;
  const since = jiraTime(input.lastSeenUpdated ?? input.fallbackSince);
  const isMine = (accountId?: string) => ignoreOwn && accountId === myAccountId;

  const result: DetectResult = { meaningful: [], ignoredOwn: 0, ignoredMinor: 0 };

  // 1. 新出现在我的列表里（新建并分给我 / 别人刚分给我 / 机器人首次见到）
  if (input.lastSeenUpdated === undefined) {
    const creator = issue.fields.creator?.accountId ?? issue.fields.reporter?.accountId;
    const createdRecently = jiraTime(issue.fields.created) > since;
    const assignedEntry = [...changelog]
      .reverse()
      .find((e) => jiraTime(e.created) > since && e.items.some((i) => i.field.toLowerCase() === 'assignee'));

    if (createdRecently && isMine(creator)) {
      result.ignoredOwn++;
    } else if (assignedEntry && isMine(assignedEntry.author?.accountId)) {
      result.ignoredOwn++;
    } else {
      result.meaningful.push({
        kind: 'new_to_me',
        by: createdRecently ? issue.fields.creator?.displayName : assignedEntry?.author?.displayName,
        at: createdRecently ? issue.fields.created : (assignedEntry?.created ?? issue.fields.updated),
        detail: createdRecently ? '新建任务并分配给你' : '任务分配给了你',
      });
    }
    // 新任务本身就要完整分析，不用再列字段变化
    return result;
  }

  // 2. 字段变化
  for (const entry of changelog) {
    if (jiraTime(entry.created) <= since) continue;
    for (const item of entry.items) {
      const field = item.field.toLowerCase();
      if (!MEANINGFUL_FIELDS.has(field)) {
        result.ignoredMinor++;
        continue;
      }
      if (isMine(entry.author?.accountId)) {
        result.ignoredOwn++;
        continue;
      }
      // 已经跟踪的任务被别人改派给我（例如监控的 release 子任务）：和新分配给我一样对待
      if (field === 'assignee' && item.to === myAccountId) {
        result.meaningful.push({ kind: 'new_to_me', by: entry.author?.displayName, at: entry.created, detail: '任务分配给了你' });
        continue;
      }
      result.meaningful.push({
        kind: 'field',
        field,
        by: entry.author?.displayName,
        at: entry.created,
        detail: describeItem(field, item.fromString, item.toString),
        ...(item.fromString ? { from: item.fromString } : {}),
        ...(item.toString ? { to: item.toString } : {}),
      });
    }
  }

  // 3. 新评论（编辑过的旧评论也算：updated > since）
  const comments: JiraComment[] = issue.fields.comment?.comments ?? [];
  for (const c of comments) {
    if (jiraTime(c.updated) <= since) continue;
    if (isMine(c.author?.accountId)) {
      result.ignoredOwn++;
      continue;
    }
    const edited = jiraTime(c.created) <= since;
    const text = adfToText(c.body);
    result.meaningful.push({
      kind: 'comment',
      by: c.author?.displayName,
      at: c.updated,
      detail: `${edited ? '编辑了评论' : '新评论'}：${preview(text)}`,
      commentId: c.id,
      text,
      mentionsMe: adfMentions(c.body).includes(myAccountId),
    });
  }

  result.meaningful.sort((a, b) => jiraTime(a.at) - jiraTime(b.at));
  return result;
}

/** 一句话概括，用在 Slack 卡片的"触发"字段 */
export function summarizeTrigger(changes: IssueChange[]): string {
  if (changes.some((c) => c.kind === 'manual')) return '手动分析';
  if (changes.some((c) => c.kind === 'new_to_me')) return changes[0]!.detail;
  const kinds = new Set<string>();
  for (const c of changes) {
    if (c.kind === 'comment') kinds.add('新评论');
    else if (c.field) kinds.add(FIELD_LABEL[c.field] ?? c.field);
  }
  return [...kinds].join('、');
}
