/** 内存里的假 Jira，按 JiraClient 用到的几个接口返回数据 */
import type { JiraChangelogEntry, JiraComment, JiraIssue, JiraUser } from '../src/jira/types.js';

export const ME: JiraUser = { accountId: 'me-1', displayName: 'Sunny' };
export const ALICE: JiraUser = { accountId: 'alice-1', displayName: 'Alice' };

/** 生成 Jira 风格时间：2026-12-08T10:00:00.000+0800 */
export function jt(date: Date): string {
  const local = new Date(date.getTime() + 8 * 3600_000);
  return local.toISOString().replace('Z', '+0800');
}

interface FakeIssue {
  issue: JiraIssue;
  changelog: JiraChangelogEntry[];
}

export class FakeJira {
  readonly issues = new Map<string, FakeIssue>();
  now = new Date('2026-12-08T02:00:00Z');
  /** 记录成 `METHOD /path` */
  requests: string[] = [];
  /** 所有任务共用的工作流转换 */
  transitions: { id: string; to: { name: string } }[] = [{ id: '21', to: { name: 'In Progress' } }];
  /** 设置后所有写请求都返回这个状态码 */
  failWrites?: number;
  /** 设置后读这个任务的详情返回 500 */
  failIssue?: string;
  /** 设置后搜索接口返回这个状态码 */
  failSearch?: number;
  /** 像 Jira Cloud 一样：JQL 里出现不存在的 key 时返回 400 */
  strictKeys = false;

  advance(minutes: number): void {
    this.now = new Date(this.now.getTime() + minutes * 60_000);
  }

  addIssue(key: string, opts: { summary?: string; assignee?: JiraUser; creator?: JiraUser; parent?: string } = {}): JiraIssue {
    const t = jt(this.now);
    const issue: JiraIssue = {
      id: String(this.issues.size + 1),
      key,
      fields: {
        summary: opts.summary ?? `${key} summary`,
        created: t,
        updated: t,
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        priority: { name: 'High' },
        issuetype: { name: 'Bug' },
        assignee: opts.assignee ?? ME,
        creator: opts.creator ?? ALICE,
        reporter: opts.creator ?? ALICE,
        description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'desc' }] }] },
        comment: { comments: [], total: 0 },
      },
    };
    if (opts.parent) issue.fields.parent = { key: opts.parent };
    this.issues.set(key, { issue, changelog: [] });
    return issue;
  }

  private touch(key: string): FakeIssue {
    const f = this.issues.get(key);
    if (!f) throw new Error(`no issue ${key}`);
    f.issue.fields.updated = jt(this.now);
    return f;
  }

  comment(key: string, author: JiraUser, text: string, mention?: JiraUser): void {
    const f = this.touch(key);
    const t = jt(this.now);
    const c: JiraComment = {
      id: String(Math.random()),
      author,
      created: t,
      updated: t,
      body: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              ...(mention ? [{ type: 'mention', attrs: { id: mention.accountId, text: `@${mention.displayName}` } }] : []),
              { type: 'text', text },
            ],
          },
        ],
      },
    };
    f.issue.fields.comment!.comments.push(c);
    f.issue.fields.comment!.total++;
  }

  change(key: string, author: JiraUser, field: string, from: string, to: string): void {
    const f = this.touch(key);
    f.changelog.push({ id: String(f.changelog.length + 1), author, created: jt(this.now), items: [{ field, fromString: from, toString: to }] });
    if (field === 'priority') f.issue.fields.priority = { name: to };
  }

  /** 模拟"别人把任务分给我"：任务早就存在，刚刚才改经办人 */
  assignToMe(key: string, by: JiraUser): void {
    const f = this.touch(key);
    f.issue.fields.assignee = ME;
    f.changelog.push({ id: String(f.changelog.length + 1), author: by, created: jt(this.now), items: [{ field: 'assignee', fromString: 'Bob', toString: ME.displayName }] });
  }

  /** 只模拟本项目用到的两种范围：分配给我，以及 `parent = KEY`（监控 release 时） */
  private inScope(i: JiraIssue, jql: string): boolean {
    const parent = /parent = "?([A-Z][A-Z0-9]+-\d+)"?/.exec(jql)?.[1];
    const mineClause = /assignee = currentUser\(\)/.test(jql);
    const mine = mineClause && i.fields.assignee?.accountId === ME.accountId;
    const child = parent !== undefined && i.fields.parent?.key === parent;
    // 扫 @ 我的时候用 `project = X`：整个项目都算
    if (/project = /.test(jql) && !mineClause && parent === undefined) return true;
    return (mine || child) && i.fields.status?.statusCategory?.key !== 'done';
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    this.requests.push(`${method} ${url.pathname}`);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (url.pathname === '/rest/api/3/myself') return json(ME);

    if (method !== 'GET' && this.failWrites) return json({ errorMessages: ['denied'] }, this.failWrites);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    const commentMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(url.pathname);
    if (commentMatch && method === 'POST') {
      const f = this.issues.get(decodeURIComponent(commentMatch[1]!));
      if (!f) return json({ errorMessages: ['not found'] }, 404);
      const t = jt(this.now);
      const c: JiraComment = { id: String(f.issue.fields.comment!.total + 100), author: ME, created: t, updated: t, body: body.body as JiraComment['body'] };
      f.issue.fields.comment!.comments.push(c);
      f.issue.fields.comment!.total++;
      return json(c, 201);
    }

    const transitionsMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(url.pathname);
    if (transitionsMatch) {
      const f = this.issues.get(decodeURIComponent(transitionsMatch[1]!));
      if (!f) return json({ errorMessages: ['not found'] }, 404);
      if (method === 'GET') return json({ transitions: structuredClone(this.transitions) });
      const id = (body.transition as { id?: string } | undefined)?.id;
      const t = this.transitions.find((x) => x.id === id);
      if (!t) return json({ errorMessages: ['bad transition'] }, 400);
      f.issue.fields.status = { name: t.to.name, statusCategory: { key: 'indeterminate' } };
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/rest/api/3/search/jql') {
      if (this.failSearch) return json({ errorMessages: ['search failed'] }, this.failSearch);
      const jql = url.searchParams.get('jql') ?? '';
      let list = [...this.issues.values()].map((f) => f.issue).filter((i) => this.inScope(i, jql));
      const keyMatch = /key = "([^"]+)"/.exec(jql);
      if (keyMatch && this.strictKeys && !this.issues.has(keyMatch[1]!)) {
        return json({ errorMessages: [`An issue with key '${keyMatch[1]}' does not exist for field 'key'.`] }, 400);
      }
      if (keyMatch) list = list.filter((i) => i.key === keyMatch[1]);
      const keyIn = /key in \(([^)]*)\)/.exec(jql);
      if (keyIn) {
        const keys = new Set(keyIn[1]!.split(',').map((k) => k.trim().replace(/"/g, '')));
        const missing = [...keys].find((k) => !this.issues.has(k));
        if (this.strictKeys && missing) {
          return json({ errorMessages: [`An issue with key '${missing}' does not exist for field 'key'.`] }, 400);
        }
        list = list.filter((i) => keys.has(i.key));
      }
      const upd = /updated >= -(\d+)m/.exec(jql);
      if (upd) {
        const since = this.now.getTime() - Number(upd[1]) * 60_000;
        list = list.filter((i) => Date.parse(i.fields.updated.replace('+0800', '+08:00')) >= since);
      }
      return json({ issues: structuredClone(list), isLast: true });
    }

    const changelogMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/changelog$/.exec(url.pathname);
    if (changelogMatch) {
      const f = this.issues.get(decodeURIComponent(changelogMatch[1]!));
      if (!f) return json({ errorMessages: ['not found'] }, 404);
      return json({ values: structuredClone(f.changelog), isLast: true, total: f.changelog.length });
    }

    const issueMatch = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname);
    if (issueMatch && this.failIssue === decodeURIComponent(issueMatch[1]!)) return json({ errorMessages: ['boom'] }, 500);
    if (issueMatch) {
      const f = this.issues.get(decodeURIComponent(issueMatch[1]!));
      if (!f) return json({ errorMessages: ['not found'] }, 404);
      return json(structuredClone(f.issue));
    }

    return json({ errorMessages: [`unexpected ${url.pathname}`] }, 500);
  };
}
