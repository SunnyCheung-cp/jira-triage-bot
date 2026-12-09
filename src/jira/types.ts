/** Jira Cloud REST v3 中我们用到的那部分字段 */

export interface JiraUser {
  accountId: string;
  displayName: string;
}

/** Atlassian Document Format 节点（描述、评论正文） */
export interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
  /** 只有 doc 根节点有：ADF 版本，固定 1 */
  version?: number;
  /** 文本标记：strong / code 等 */
  marks?: { type: string }[];
}

export interface JiraComment {
  id: string;
  author?: JiraUser;
  body?: AdfNode | string;
  created: string;
  updated: string;
}

export interface JiraIssueFields {
  summary: string;
  updated: string;
  created: string;
  status?: { name: string; statusCategory?: { key: string } };
  priority?: { name: string };
  issuetype?: { name: string };
  assignee?: JiraUser | null;
  parent?: { key: string };
  reporter?: JiraUser | null;
  creator?: JiraUser | null;
  description?: AdfNode | string | null;
  comment?: { comments: JiraComment[]; total: number };
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: JiraIssueFields;
}

export interface JiraChangelogItem {
  field: string;
  fieldId?: string;
  fromString?: string | null;
  toString?: string | null;
  /** 经办人等用户字段：目标账号 id */
  to?: string | null;
}

export interface JiraChangelogEntry {
  id: string;
  author?: JiraUser;
  created: string;
  items: JiraChangelogItem[];
}
