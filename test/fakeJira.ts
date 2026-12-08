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
  requests: string[] = [];

  advance(minutes: number): void {
    this.now = new Date(this.now.getTime() + minutes * 60_000);
  }

  addIssue(key: string, opts: { summary?: string; assignee?: JiraUser; creator?: JiraUser } = {}): JiraIssue {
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
    this.issues.set(key, { issue, changelog: [] });
    return issue;
  }

  private touch(key: string): FakeIssue {
    const f = this.issues.get(key);
    if (!f) throw new Error(`no issue ${key}`);
    f.issue.fields.updated = jt(this.now);
    return f;
  }

  comment(key: string, author: JiraUser, text: string): void {
    const f = this.touch(key);
    const t = jt(this.now);
    const c: JiraComment = {
      id: String(Math.random()),
      author,
      created: t,
      updated: t,
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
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

  private inScope(i: JiraIssue): boolean {
    return i.fields.assignee?.accountId === ME.accountId && i.fields.status?.statusCategory?.key !== 'done';
  }

  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    this.requests.push(url.pathname);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (url.pathname === '/rest/api/3/myself') return json(ME);

    if (url.pathname === '/rest/api/3/search/jql') {
      const jql = url.searchParams.get('jql') ?? '';
      let list = [...this.issues.values()].map((f) => f.issue).filter((i) => this.inScope(i));
      const keyMatch = /key = "([^"]+)"/.exec(jql);
      if (keyMatch) list = list.filter((i) => i.key === keyMatch[1]);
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
    if (issueMatch) {
      const f = this.issues.get(decodeURIComponent(issueMatch[1]!));
      if (!f) return json({ errorMessages: ['not found'] }, 404);
      return json(structuredClone(f.issue));
    }

    return json({ errorMessages: [`unexpected ${url.pathname}`] }, 500);
  };
}
