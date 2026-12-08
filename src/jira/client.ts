import type { JiraChangelogEntry, JiraIssue, JiraUser } from './types.js';

export interface JiraClientOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  /** 测试时注入 */
  fetchImpl?: typeof fetch;
}

export class JiraError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'JiraError';
  }
}

/** 搜索时只取判断"有没有变化"所需的字段，详情另外拉 */
const SEARCH_FIELDS = ['summary', 'updated', 'created', 'status', 'priority', 'issuetype', 'assignee'];
const DETAIL_FIELDS = [...SEARCH_FIELDS, 'reporter', 'creator', 'description', 'comment'];

export class JiraClient {
  private readonly baseUrl: string;
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JiraClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`${opts.email}:${opts.apiToken}`).toString('base64')}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  issueUrl(key: string): string {
    return `${this.baseUrl}/browse/${key}`;
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const res = await this.fetchImpl(url, {
      headers: { Authorization: this.auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const hint =
        res.status === 401
          ? '（JIRA_EMAIL / JIRA_API_TOKEN 不对或已过期）'
          : res.status === 429
            ? '（请求太频繁，被 Jira 限流）'
            : '';
      throw new JiraError(`Jira ${res.status} ${path}${hint} ${body.slice(0, 200)}`, res.status);
    }
    return (await res.json()) as T;
  }

  myself(): Promise<JiraUser> {
    return this.get<JiraUser>('/rest/api/3/myself');
  }

  /** 新版搜索接口（/search/jql，基于 nextPageToken 分页） */
  async search(jql: string, maxTotal = 500): Promise<JiraIssue[]> {
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    do {
      const page = await this.get<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(
        '/rest/api/3/search/jql',
        { jql, fields: SEARCH_FIELDS.join(','), maxResults: 100, nextPageToken },
      );
      issues.push(...page.issues);
      nextPageToken = page.isLast ? undefined : page.nextPageToken;
    } while (nextPageToken && issues.length < maxTotal);
    return issues;
  }

  getIssue(key: string): Promise<JiraIssue> {
    return this.get<JiraIssue>(`/rest/api/3/issue/${encodeURIComponent(key)}`, {
      fields: DETAIL_FIELDS.join(','),
    });
  }

  async getChangelog(key: string): Promise<JiraChangelogEntry[]> {
    const all: JiraChangelogEntry[] = [];
    let startAt = 0;
    for (;;) {
      const page = await this.get<{ values: JiraChangelogEntry[]; isLast?: boolean; total?: number }>(
        `/rest/api/3/issue/${encodeURIComponent(key)}/changelog`,
        { startAt, maxResults: 100 },
      );
      all.push(...page.values);
      startAt += page.values.length;
      const done = page.isLast ?? (page.total === undefined || startAt >= page.total);
      if (done || page.values.length === 0) break;
    }
    return all;
  }
}
