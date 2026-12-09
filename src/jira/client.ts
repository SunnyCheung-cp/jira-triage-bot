import type { AdfNode, JiraChangelogEntry, JiraIssue, JiraUser } from './types.js';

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

export type TransitionResult = 'moved' | 'already' | 'unavailable' | 'skipped';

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

  commentUrl(key: string, commentId: string): string {
    return `${this.issueUrl(key)}?focusedCommentId=${commentId}`;
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return this.request<T>('GET', url, path);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', new URL(`${this.baseUrl}${path}`), path, body);
  }

  private async request<T>(method: 'GET' | 'POST', url: URL, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: this.auth,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const hint =
        res.status === 401
          ? '（JIRA_EMAIL / JIRA_API_TOKEN 不对或已过期）'
          : res.status === 403 && method !== 'GET'
            ? '（Token 没有写权限）'
            : res.status === 429
              ? '（请求太频繁，被 Jira 限流）'
              : '';
      throw new JiraError(`Jira ${res.status} ${method} ${path}${hint} ${text.slice(0, 200)}`, res.status);
    }
    // 转换接口成功时返回 204 无内容
    if (res.status === 204) return undefined as T;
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

  async addComment(key: string, body: AdfNode): Promise<{ id: string }> {
    const res = await this.post<{ id: string }>(`/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body });
    return { id: res.id };
  }

  /** 建一个任务；description 是 ADF（用 textToAdf 转），返回新任务号 */
  async createIssue(i: { project: string; issueType: string; summary: string; description: AdfNode; parent?: string }): Promise<string> {
    const fields = {
      project: { key: i.project },
      issuetype: { name: i.issueType },
      summary: i.summary,
      description: i.description,
      ...(i.parent ? { parent: { key: i.parent } } : {}),
    };
    const res = await this.post<{ key: string }>('/rest/api/3/issue', { fields });
    return res.key;
  }

  /** 按目标状态名（不区分大小写）找工作流转换并执行；已经在该状态或没有这条转换时不报错 */
  async transitionTo(
    key: string,
    statusName: string,
    opts?: { onlyFromCategory?: string },
  ): Promise<TransitionResult> {
    const target = statusName.toLowerCase();
    const issue = await this.get<JiraIssue>(`/rest/api/3/issue/${encodeURIComponent(key)}`, { fields: 'status' });
    if (issue.fields.status?.name.toLowerCase() === target) return 'already';

    // 如果指定了 onlyFromCategory，检查当前状态的 category
    if (opts?.onlyFromCategory) {
      const currentCategory = issue.fields.status?.statusCategory?.key;
      if (currentCategory !== opts.onlyFromCategory) return 'skipped';
    }

    const path = `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`;
    const { transitions } = await this.get<{ transitions: { id: string; to?: { name: string } }[] }>(path);
    const t = transitions.find((x) => x.to?.name.toLowerCase() === target);
    if (!t) return 'unavailable';
    await this.post(path, { transition: { id: t.id } });
    return 'moved';
  }
}
