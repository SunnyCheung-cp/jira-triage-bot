import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ReplyKind } from './reply/draft.js';
import type { Decision, TriageSummary } from './types.js';

export interface FixRecord {
  status: 'running' | 'failed' | 'pr_opened';
  repos: string[];
  branch?: string;
  base?: Record<string, string>;
  worktree?: string;
  /** 机器人自己建过 worktree + 本地分支的仓库；失败后重修只清理这些 */
  createdRepos?: string[];
  /** 已 push 过分支的仓库（失败时需要手动处理） */
  pushedRepos?: string[];
  prUrls?: string[];
  error?: string;
  at: string;
}

export interface IssueRecord {
  /** 最近一次处理过的 Jira updated 时间 */
  updated: string;
  summary: string;
  lastNotifiedAt?: string;
  /** 'close' 是去掉「关闭」按钮之前的旧记录 */
  decision?: Decision | 'close' | 'pending';
  /** 对应 Slack 卡片位置，M3/M4 用来在线程里更新 */
  slack?: { channel: string; ts: string };
  /** 最近一次分析结果；reportFile 是完整报告的绝对路径 */
  triage?: TriageSummary & { reportFile?: string };
  replyDraft?: ReplyDraftRecord;
  fix?: FixRecord;
}

export interface ReplyDraftRecord {
  kind: ReplyKind;
  /** 轻量 Markdown，发 Jira 时用 textToAdf 转换 */
  text: string;
  /** 草稿消息在 Slack 的位置 */
  channel: string;
  ts: string;
  sentAt?: string;
  commentUrl?: string;
}

export interface State {
  myAccountId?: string;
  /** 上次成功轮询的开始时间（ISO） */
  lastPollAt?: string;
  issues: Record<string, IssueRecord>;
}

/**
 * 单用户、数据量很小，用 JSON 文件就够了（零依赖）。
 * 写入用"临时文件 + rename"，进程中途被杀也不会写坏文件。
 */
export class Store {
  private state: State;

  constructor(private readonly file: string) {
    this.state = this.read();
  }

  private read(): State {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<State>;
      return { issues: {}, ...parsed };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { issues: {} };
      throw new Error(`状态文件 ${this.file} 损坏，请检查或删除后重启：${String(err)}`);
    }
  }

  get(): Readonly<State> {
    return this.state;
  }

  update(mutate: (s: State) => void): void {
    mutate(this.state);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
  }
}

/**
 * 给任务记录打补丁；记录还不存在时先建一个。
 * watcher 在 onChange 之后才写记录，新任务在 onChange 里写的字段要靠这里保留下来。
 */
export function patchIssue(
  store: Store,
  issue: { key: string; fields: { summary: string; updated: string } },
  patch: Partial<IssueRecord>,
): void {
  store.update((s) => {
    const prev = s.issues[issue.key] ?? { updated: issue.fields.updated, summary: issue.fields.summary };
    s.issues[issue.key] = { ...prev, ...patch };
  });
}
