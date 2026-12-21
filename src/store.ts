import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Usage } from './llm/types.js';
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
  /** 修复 Agent 给的 QA 验证要点（上 STG 时发给 QA） */
  qaNotes?: string[];
  /** 你自己开的 PR（交接简报之后接回来的）：只跟进合并 / 上 STG，机器人不往你的分支推代码 */
  adopted?: boolean;
  /** PR 开了以后的跟进（src/followup） */
  followup?: FixFollowup;
}

export interface FixFollowup {
  /** 已经处理过的 PR 意见 id（review:… / comment:… / inline:…） */
  seen: string[];
  /** 已经通知过的失败检查名 */
  checks: string[];
  /** 已合并的 PR → 合并提交 */
  merged: Record<string, string>;
  /** 没合并就被关掉的 PR */
  closed: string[];
  /** 每个 PR 自动处理过几轮意见；到上限后只通知你（capNotified） */
  rounds?: Record<string, number>;
  capNotified?: string[];
  /** STG 评论已经发了（改状态失败重试时不重复发） */
  stgCommentUrl?: string;
  /** 已经通知过部署失败的 staging tag */
  stgFailedTag?: string;
  /** STG 动作做完（之后不再跟进） */
  stgDoneAt?: string;
}

export interface IssueRecord {
  /** 最近一次处理过的 Jira updated 时间 */
  updated: string;
  summary: string;
  lastNotifiedAt?: string;
  /** 上次记录时的状态类别（new / indeterminate / done）；done 之后的下一次提醒重新开根消息 */
  statusCategory?: string;
  /** 这个任务的第一条提醒；后续提醒回复在它的线程里，并把根消息换成最新一条 */
  notice?: { channel: string; ts: string; count: number; lines?: string[] };
  /** 有新动静、你还没处理（看板上的 🔔） */
  unread?: boolean;
  /** 「扫一遍」处理过时这个任务的 updated；之后没变化就不再扫 */
  sweptUpdated?: string;
  /** 自动驾驶问你的那张决策卡；doneAt 有值表示已经选过了 */
  pendingDecision?: import('./autopilot/policy.js').PendingDecision;
  /** 最近一次变化，看板上的"最新动态" */
  lastActivity?: { by: string; action: string; at: string };
  /** 经办人（汇总里标出别人的任务；自动修复只修自己的） */
  assigneeId?: string;
  assigneeName?: string;
  /** 'close' 是去掉「关闭」按钮之前的旧记录 */
  decision?: Decision | 'close' | 'pending';
  /** 对应 Slack 卡片位置，M3/M4 用来在线程里更新 */
  slack?: { channel: string; ts: string };
  /** 最近一次分析结果；reportFile 是完整报告的绝对路径 */
  triage?: TriageSummary & { reportFile?: string };
  replyDraft?: ReplyDraftRecord;
  fix?: FixRecord;
  /** 以前的修复（QA 打回后归档），重修时分支名据此加后缀 */
  fixHistory?: FixRecord[];
  /** 修之前发给你的方案卡；doneAt 有值表示已经选过 */
  plan?: { options: import('./types.js').FixOption[]; channel: string; ts: string; doneAt?: string; chosen?: number };
  /** 你自己修时发过的交接简报（跟进时据此找你开的 PR） */
  brief?: { at: string; path: string };
}

export interface SlackDraft {
  id: string;
  channel: string;
  channelName: string;
  /** 回复发在这个线程里（原消息就是根时等于原消息 ts） */
  threadTs: string;
  from: string;
  original: string;
  /** 机器人对原消息的理解（中文） */
  understanding: string;
  /** 草稿（和原消息同语言） */
  text: string;
  /** AI 生成的原文（你编辑前） */
  aiText?: string;
  permalink?: string;
  /** 私信里那张卡片 */
  card?: { channel: string; ts: string };
  sentAt?: string;
  ignoredAt?: string;
}

/** 一次草稿发送：AI 原文和你最终发的版本（学回复规范用） */
export interface EditLogEntry {
  at: string;
  /** devlog：日报的修改（不拿去学 Jira 回复规范） */
  kind: 'jira' | 'slack' | 'devlog';
  ai: string;
  final: string;
  edited: boolean;
}

/** Bot 最近发送的消息（用于撤回） */
export interface RecentMessage {
  channel: string;
  ts: string;
  sentAt: string;
  /** 消息内容的前 100 字（用于确认） */
  preview: string;
}

export interface TicketDraft {
  issueType: string;
  summary: string;
  description: string;
  parent?: string;
  /** 从频道线程起草的：建好后把链接发回这里 */
  channelThread?: { channel: string; ts: string };
  createdKey?: string;
  at: string;
}

export interface AutopilotLogEntry {
  at: string;
  key: string;
  title: string;
  /** reply 已回复 / fix 已开 PR / ask 等你决定 / fyi 知会 / failed 没做成 */
  kind: 'reply' | 'fix' | 'ask' | 'fyi' | 'failed';
  /** 一句中文说明 */
  text: string;
  /** 评论或 PR 链接 */
  url?: string;
  /** 频道草稿的 id（`频道:消息ts`），总结里判断是否还在等你 */
  ref?: string;
}

export interface ReplyDraftRecord {
  kind: ReplyKind;
  /** 轻量 Markdown，发 Jira 时用 textToAdf 转换 */
  text: string;
  /** AI 生成的原文（你编辑前）；发送时和 text 对比，学你的改法 */
  aiText?: string;
  /** 草稿消息在 Slack 的位置 */
  channel: string;
  ts: string;
  sentAt?: string;
  commentUrl?: string;
}

/** 每日汇总的状态，和自上次汇总以来的用量 */
export interface DigestState {
  lastSentDate?: string;
  since?: string;
  analyses: number;
  fixes: number;
  drafts: number;
  inputTokens: number;
  outputTokens: number;
}

/** 当天（上海时区）的 AI 花费，跨天由 budget 模块清零 */
export interface BudgetState {
  date: string;
  usd: number;
  byKind: ByKind;
  warned80?: boolean;
  warned100?: boolean;
}

export interface State {
  myAccountId?: string;
  digest?: DigestState;
  budget?: BudgetState;
  /** 每天的 AI 用量（最近 90 天，不随预算清零） */
  usageDaily?: Record<string, import('./budget/usage.js').UsageDay>;
  /** 频道里有人 @ 你时起草的回复，键是 `频道:消息ts` */
  slackDrafts?: Record<string, SlackDraft>;
  /** Bot 最近发送的消息（最多保留 20 条，用于撤回） */
  recentMessages?: RecentMessage[];
  /** 部署：主动问过的分支头、上次部署时的 typecheck 错误数、每次部署的进度 */
  deploy?: { askedHeads?: string; errors?: Record<string, number>; runs?: Record<string, import('./deploy/flow.js').DeployRun> };
  /** 日报：按日期（上海）记草稿和发送状态，最多留 30 天 */
  devlogs?: Record<
    string,
    { ai: string; text: string; card: { channel: string; ts: string }; status: import('./slack/blocks.js').DevlogStatus; channel?: string; scheduledId?: string; postAt?: number; url?: string }
  >;
  /** 每次草稿发送的 AI 原文 / 最终版本，最多 200 条 */
  editLog?: EditLogEntry[];
  /** 学回复规范：上次提建议的时间，和等你确认的建议 */
  learn?: { lastProposalAt?: string; proposals?: Record<string, { rules: string[]; at: string; doneAt?: string }> };
  /** 助手起草、等你点「🎫 建单」的 Jira 单 */
  ticketDrafts?: Record<string, TicketDraft>;
  /** 同事 @ 机器人：今天回答了几次 */
  colleagueDaily?: { date: string; count: number };
  /** 机器人在每个频道线程里主动回答的次数（防刷屏），键是 `频道:线程ts` */
  botAnswers?: Record<string, number>;
  /** 私信「模型」切换的模型（优先于 .env 的 ANALYSIS_MODEL / FIX_MODEL） */
  models?: Partial<Record<import('./llm/models.js').ModelRole, string>>;
  /** 自动驾驶的设置 */
  autopilot?: {
    paused?: boolean;
    realtime?: boolean;
    lastSummaryDate?: Partial<Record<'noon' | 'evening', string>>;
    lastSummaryAt?: string;
    /** 上次自动「扫一遍」的日期（工作日 9:30 一次） */
    lastSweepDate?: string;
    /** 上次发周复盘的时间（每周五 18:00 一次） */
    lastWeeklyAt?: string;
    /** 上次起草日报的日期（工作日 18:00 一次） */
    lastDevlogDate?: string;
  };
  /** 自动驾驶做过的每件事（总结用），最多 500 条 */
  autopilotLog?: AutopilotLogEntry[];
  /** 范围外被 @ 时已经提醒过的评论 id（去重，最多 500 个） */
  mentionsSeen?: string[];
  /** 当前监控的 release 主任务：它下面的子任务不管分配给谁都会被监控 */
  release?: {
    key: string;
    setAt: string;
    board?: { channel: string; ts: string };
    /** 上线日期（上海，YYYY-MM-DD）：上线前 7 / 3 / 1 天发上线检查 */
    launchDate?: string;
    /** 已经发过的上线检查提醒（'7' / '3' / '1' / 'qa'） */
    checklistSent?: string[];
  };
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

export type UsageKind = 'analysis' | 'fix' | 'draft' | 'light';
/** 按用途的花费；light 是后加的，之前存下的记录没有 */
export type ByKind = Record<Exclude<UsageKind, 'light'>, number> & { light?: number };

/** 汇总里只数分析 / 修复 / 草稿的次数；轻量调用只计 token */
const COUNTER: Partial<Record<UsageKind, 'analyses' | 'fixes' | 'drafts'>> = { analysis: 'analyses', fix: 'fixes', draft: 'drafts' };

const emptyDigest = (): DigestState => ({ analyses: 0, fixes: 0, drafts: 0, inputTokens: 0, outputTokens: 0 });

/** 一次 Agent 运行结束后累加用量（输入含缓存读写） */
export function recordUsage(store: Store, kind: UsageKind, usage: Usage, now = new Date()): void {
  store.update((s) => {
    const d = (s.digest ??= emptyDigest());
    d.since ??= now.toISOString();
    const counter = COUNTER[kind];
    if (counter) d[counter]++;
    d.inputTokens += usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens;
    d.outputTokens += usage.outputTokens;
  });
}

/** 汇总发出后清零，从 now 开始重新计 */
export function resetUsage(store: Store, now: Date): void {
  store.update((s) => {
    s.digest = { ...emptyDigest(), lastSentDate: s.digest?.lastSentDate, since: now.toISOString() };
  });
}
