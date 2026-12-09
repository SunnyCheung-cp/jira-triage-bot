import { ToolError, type Tool } from '../agent/tools.js';
import { adfToText } from '../jira/adf.js';
import type { JiraClient } from '../jira/client.js';
import type { JiraIssue } from '../jira/types.js';
import type { Store } from '../store.js';

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`参数 ${name} 必须是非空字符串`);
  return v.trim();
};
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

const issueLine = (i: JiraIssue) =>
  `${i.key} | ${i.fields.summary} | ${i.fields.status?.name ?? '?'} | ${i.fields.assignee?.displayName ?? '未分配'} | 更新 ${i.fields.updated}`;

export interface AssistantToolDeps {
  jira?: JiraClient;
  store: Store;
  /** 当前 release 看板的文字（没有监控 release 时返回说明） */
  boardText: () => Promise<string>;
}

/** 助手的工具：全部只读。写 Jira 只能通过 submit_answer 的 actions 提议，由你点确认 */
export function assistantTools(d: AssistantToolDeps): Tool[] {
  const needJira = () => {
    if (!d.jira) throw new ToolError('Jira 未启用');
    return d.jira;
  };
  return [
    {
      spec: {
        name: 'jira_search',
        description: '用 JQL 搜 Jira，返回 任务号 | 标题 | 状态 | 经办人 | 更新时间。例如 {"jql":"parent = B2C-4971 AND assignee = currentUser() AND statusCategory != Done"}',
        inputSchema: {
          type: 'object',
          properties: { jql: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30 } },
          required: ['jql'],
        },
      },
      async run(input) {
        const limit = Math.min(30, Math.max(1, typeof input.limit === 'number' ? Math.floor(input.limit) : 20));
        const issues = await needJira().search(str(input.jql, 'jql'), limit);
        return issues.length ? issues.slice(0, limit).map(issueLine).join('\n') : '（没有结果）';
      },
    },
    {
      spec: {
        name: 'jira_issue',
        description: '读一个 Jira 任务：基本信息、描述（前 4000 字）和最近 10 条评论（作者 + 内容）。',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      },
      async run(input) {
        const jira = needJira();
        const i = await jira.getIssue(str(input.key, 'key').toUpperCase());
        const f = i.fields;
        const comments = (f.comment?.comments ?? []).slice(-10).map((c) => `- ${c.author?.displayName ?? '?'}（${c.created}）：${clip(adfToText(c.body), 800)}`);
        return [
          `${i.key} ${f.summary}`,
          `链接：${jira.issueUrl(i.key)}`,
          `类型 ${f.issuetype?.name ?? '?'} · 优先级 ${f.priority?.name ?? '?'} · 状态 ${f.status?.name ?? '?'} · 经办人 ${f.assignee?.displayName ?? '未分配'} · 报告人 ${f.reporter?.displayName ?? '?'}`,
          f.parent ? `父任务：${f.parent.key}` : '',
          '',
          '## 描述',
          clip(adfToText(f.description), 4000) || '（无）',
          '',
          '## 最近评论',
          comments.join('\n') || '（无）',
        ]
          .filter((l) => l !== '')
          .join('\n');
      },
    },
    {
      spec: { name: 'release_board', description: '当前监控的 release 看板：按状态分组的子任务、经办人、最新动态。', inputSchema: { type: 'object', properties: {} } },
      run: () => d.boardText(),
    },
    {
      spec: {
        name: 'local_records',
        description: '机器人本地对这个任务的记录：AI 分析结论、你的决定、修复 / PR、已发的回复、最新动态。',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      },
      async run(input) {
        const key = str(input.key, 'key').toUpperCase();
        const r = d.store.get().issues[key];
        if (!r) return `本地没有 ${key} 的记录（机器人没跟踪过它）`;
        return JSON.stringify(
          {
            summary: r.summary,
            decision: r.decision,
            triage: r.triage && {
              recommendation: r.triage.recommendation,
              reason: r.triage.recommendationReason,
              rootCause: r.triage.rootCause,
              fixPlan: r.triage.fixPlan,
            },
            fix: r.fix && { status: r.fix.status, prUrls: r.fix.prUrls, error: r.fix.error },
            reply: r.replyDraft && { kind: r.replyDraft.kind, sentAt: r.replyDraft.sentAt, commentUrl: r.replyDraft.commentUrl },
            lastActivity: r.lastActivity,
            unread: r.unread,
          },
          null,
          2,
        );
      },
    },
  ];
}

/**
 * 回答同事用的工具：只能查固定项目的 Jira 和 release 看板。
 * 没有本地记录、没有读文件 / 代码——频道里任何人都能 @ 机器人，不能借它看到你的私有数据。
 */
export function colleagueTools(d: AssistantToolDeps & { project: string }): Tool[] {
  const all = assistantTools(d);
  const only = (name: string) => all.find((t) => t.spec.name === name)!;
  const sameProject = (key: string) => key.toUpperCase().startsWith(`${d.project}-`);
  const search = only('jira_search');
  const issue = only('jira_issue');
  return [
    {
      spec: { ...search.spec, description: `用 JQL 搜 ${d.project} 项目的 Jira（会自动限定在 ${d.project}）` },
      async run(input) {
        const jql = str(input.jql, 'jql');
        const projects = [...jql.matchAll(/\bproject\s*(?:=|in)\s*\(?\s*"?([A-Z][A-Z0-9_]*)/gi)].map((m) => m[1]!.toUpperCase());
        if (projects.some((p) => p !== d.project) || /\bkey\s*(=|in)/i.test(jql) && !new RegExp(`${d.project}-\\d+`).test(jql)) {
          throw new ToolError(`只能查 ${d.project} 项目`);
        }
        // 括号不配对就能跳出下面的 AND (...)，例如 `x) OR (issuekey = OPS-1`
        if (!parensBalanced(jql)) throw new ToolError('JQL 的括号不配对');
        const body = jql.replace(/\border\s+by\b[\s\S]*$/i, '').trim();
        if (!d.jira) throw new ToolError('Jira 未启用');
        const limit = Math.min(30, Math.max(1, typeof input.limit === 'number' ? Math.floor(input.limit) : 20));
        const issues = await d.jira.search(`project = ${d.project}${body ? ` AND (${body})` : ''} ORDER BY updated DESC`, limit);
        // 再按任务号兜底：查询怎么写都只返回本项目的任务
        const mine = issues.filter((i) => sameProject(i.key)).slice(0, limit);
        return mine.length ? mine.map(issueLine).join('\n') : '（没有结果）';
      },
    },
    {
      spec: issue.spec,
      async run(input) {
        const key = str(input.key, 'key');
        if (!sameProject(key)) throw new ToolError(`只能查 ${d.project} 的任务`);
        const text = await issue.run(input);
        // 移出本项目的任务，旧任务号会被 Jira 跳转到新项目
        if (!sameProject(text.split(' ', 1)[0]!)) throw new ToolError(`只能查 ${d.project} 的任务`);
        return text;
      },
    },
    only('release_board'),
  ];
}

/** 引号外的括号是否配对，且从不提前闭合 */
export function parensBalanced(jql: string): boolean {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < jql.length; i++) {
    const c = jql[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) return false;
  }
  return depth === 0 && !quote;
}
