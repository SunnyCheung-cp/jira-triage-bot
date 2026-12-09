import { logger } from '../logger.js';
import { SerialQueue } from '../queue.js';
import type { IssueRecord, Store } from '../store.js';
import { detectChanges, type IssueChange } from './changes.js';
import type { JiraClient } from './client.js';
import type { JiraIssue } from './types.js';

export interface IssueChangedEvent {
  issue: JiraIssue;
  url: string;
  changes: IssueChange[];
  source: 'poll' | 'webhook' | 'manual';
  /** 点提醒上的「🧠 分析」时：分析结果发在这个线程里 */
  thread?: { channel: string; ts: string };
}

export interface WatcherOptions {
  jira: JiraClient;
  store: Store;
  /** 监控范围，默认：分配给我、未完成；传函数时每次轮询重新取（监控的 release 会变） */
  scopeJql: string | (() => string);
  ignoreOwn: boolean;
  /** 有有效变化时调用（M2：发提醒；M3 起：跑分析） */
  onChange: (e: IssueChangedEvent) => Promise<void>;
  /** 扫"有人 @ 我"的范围（例如 `project = B2C`）；不设就不扫。只扫监控范围以外的任务 */
  mentionJql?: string;
  /** 范围外的任务里有新评论 @ 了我（每条评论只调用一次，任务不加入监控） */
  onMention?: (e: IssueChangedEvent) => Promise<void>;
  /** 每次增量轮询结束调用一次，参数是这次扫到的任务（包括你自己改的）；看板据此刷新 */
  onPolled?: (keys: string[]) => Promise<void>;
  /** 给 owner 发一条普通消息（基线完成、连续失败等） */
  notify: (text: string) => Promise<void>;
  now?: () => Date;
}

export interface PollSummary {
  mode: 'baseline' | 'incremental';
  scanned: number;
  changed: number;
  skipped: number;
}

/** 补抓窗口上限：Mac 关机太久也最多回看 7 天 */
const MAX_LOOKBACK_MIN = 7 * 24 * 60;
/** 连续失败多少次才私信提醒，避免网络抖动刷屏 */
const FAILURE_ALERT_THRESHOLD = 3;

export class JiraWatcher {
  private readonly queue = new SerialQueue();
  private timer?: NodeJS.Timeout;
  private consecutiveFailures = 0;
  private readonly now: () => Date;

  constructor(private readonly opts: WatcherOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  private scope(): string {
    const s = this.opts.scopeJql;
    return typeof s === 'function' ? s() : s;
  }

  /** 范围外被 @：只看新评论里 mention 了我的；评论 id 记下来去重（最多 500 个） */
  private async scanMentions(minutes: number, since: string, handled: Set<string>): Promise<void> {
    const { mentionJql, onMention, jira, store } = this.opts;
    if (!mentionJql || !onMention) return;
    const myAccountId = store.get().myAccountId;
    if (!myAccountId) return;
    const candidates = await jira.search(`(${mentionJql}) AND updated >= -${minutes}m ORDER BY updated ASC`, 200);
    for (const c of candidates) {
      if (handled.has(c.key)) continue;
      // 某个任务取不到详情只跳过它，不能让整次轮询失败（游标停住会一直重试）
      const issue = await jira.getIssue(c.key).catch((err: unknown) => {
        logger.warn({ err, key: c.key }, '扫 @ 时取任务详情失败，跳过');
        return undefined;
      });
      if (!issue) continue;
      const seen = new Set(store.get().mentionsSeen ?? []);
      const fresh = detectChanges({
        issue,
        changelog: [],
        lastSeenUpdated: since,
        fallbackSince: since,
        myAccountId,
        ignoreOwn: true,
      }).meaningful.filter((ch) => ch.kind === 'comment' && ch.mentionsMe && ch.commentId && !seen.has(ch.commentId));
      if (!fresh.length) continue;
      await onMention({ issue, url: jira.issueUrl(issue.key), changes: fresh, source: 'poll' });
      store.update((s) => {
        s.mentionsSeen = [...(s.mentionsSeen ?? []), ...fresh.map((ch) => ch.commentId!)].slice(-500);
      });
    }
  }

  /**
   * 开始监控一个 release：把它下面现有的、还没记录的子任务记成基线（不提醒），返回新记下的数量。
   * 放进同一个串行队列，不和轮询同时写记录。
   */
  baselineRelease(releaseKey: string): Promise<number> {
    return new Promise((resolvePromise, reject) => {
      const queued = this.queue.enqueue(`release:${releaseKey}`, async () => {
        try {
          const children = await this.opts.jira.search(`parent = ${releaseKey} AND statusCategory != Done`, 2000);
          let added = 0;
          this.opts.store.update((s) => {
            for (const i of children) {
              if (s.issues[i.key]) continue;
              s.issues[i.key] = { ...recordFields(i), decision: 'pending' };
              added++;
            }
          });
          resolvePromise(added);
        } catch (err) {
          reject(err);
        }
      });
      if (!queued) reject(new Error(`${releaseKey} 已在处理中`));
    });
  }

  /** 启动：先立即跑一次（同时完成启动补抓），之后按间隔轮询 */
  start(intervalMinutes: number): void {
    this.triggerPoll('startup');
    this.timer = setInterval(() => this.triggerPoll('interval'), intervalMinutes * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** 排队执行一次轮询；已在排队则忽略 */
  triggerPoll(reason: string): boolean {
    return this.queue.enqueue('poll', async () => {
      try {
        const summary = await this.pollOnce();
        logger.info({ reason, ...summary }, '轮询完成');
        this.consecutiveFailures = 0;
      } catch (err) {
        this.consecutiveFailures++;
        logger.error({ err, reason, failures: this.consecutiveFailures }, '轮询失败');
        if (this.consecutiveFailures === FAILURE_ALERT_THRESHOLD) {
          await this.opts.notify(`⚠️ 连续 ${FAILURE_ALERT_THRESHOLD} 次轮询 Jira 失败：${String(err)}`).catch(() => {});
        }
      }
    });
  }

  /** webhook / 手动指定某个任务时用 */
  triggerIssue(key: string, source: IssueChangedEvent['source']): boolean {
    return this.queue.enqueue(`issue:${key}`, async () => {
      const inScope = await this.opts.jira.search(`(${this.scope()}) AND key = "${key}"`, 1);
      const issue = inScope[0];
      if (!issue) {
        logger.info({ key }, '任务不在监控范围内（不是我的或已完成），跳过');
        return;
      }
      const fallback = this.opts.store.get().lastPollAt ?? issue.fields.updated;
      await this.processIssue(issue, fallback, source);
    });
  }

  /** 不管有没有变化，强制分析一次（私信「分析 KEY」） */
  forceIssue(key: string, thread?: IssueChangedEvent['thread']): boolean {
    return this.queue.enqueue(`force:${key}`, async () => {
      const { jira, store } = this.opts;
      const issue = await jira.getIssue(key);
      await this.opts.onChange({
        issue,
        url: jira.issueUrl(key),
        changes: [{ kind: 'manual', at: this.now().toISOString(), detail: '手动要求分析' }],
        source: 'manual',
        ...(thread ? { thread } : {}),
      });
      store.update((s) => {
        s.issues[key] = {
          ...s.issues[key],
          ...recordFields(issue),
          lastNotifiedAt: this.now().toISOString(),
          decision: 'pending',
        };
      });
    });
  }

  /** 其它任务（例如修复）放进同一个串行队列，避免和分析同时改仓库；同 key 已在排队时返回 false */
  enqueueJob(key: string, job: () => Promise<void>): boolean {
    return this.queue.enqueue(`fix:${key}`, job);
  }

  idle(): Promise<void> {
    return this.queue.idle();
  }

  async pollOnce(): Promise<PollSummary> {
    const { jira, store } = this.opts;
    const scopeJql = this.scope();
    const startedAt = this.now();

    let myAccountId = store.get().myAccountId;
    if (!myAccountId) {
      const me = await jira.myself();
      myAccountId = me.accountId;
      store.update((s) => {
        s.myAccountId = me.accountId;
      });
      logger.info({ accountId: me.accountId, name: me.displayName }, '已识别 Jira 账号');
    }

    const lastPollAt = store.get().lastPollAt;

    // 首次运行：只记录基线，不逐个提醒，避免一次性刷屏
    if (!lastPollAt) {
      const issues = await jira.search(`(${scopeJql}) ORDER BY updated DESC`, 2000);
      store.update((s) => {
        for (const i of issues) {
          s.issues[i.key] = { ...recordFields(i), decision: 'pending' };
        }
        s.lastPollAt = startedAt.toISOString();
      });
      await this.opts.notify(
        `📋 首次运行：已记录 ${issues.length} 个进行中的任务作为基线，之后只提醒它们的新变化和新分配给你的任务。`,
      );
      return { mode: 'baseline', scanned: issues.length, changed: 0, skipped: issues.length };
    }

    const minutes = Math.min(
      MAX_LOOKBACK_MIN,
      Math.ceil((startedAt.getTime() - Date.parse(lastPollAt)) / 60_000) + 2, // 多回看 2 分钟防边界遗漏
    );
    const issues = await jira.search(`(${scopeJql}) AND updated >= -${minutes}m ORDER BY updated ASC`);

    let changed = 0;
    let skipped = 0;
    for (const issue of issues) {
      const notified = await this.processIssue(issue, lastPollAt, 'poll');
      if (notified) changed++;
      else skipped++;
    }

    await this.scanMentions(minutes, lastPollAt, new Set(issues.map((i) => i.key)));

    // 用"开始时间"推进游标，轮询期间发生的更新下次还会被扫到
    store.update((s) => {
      s.lastPollAt = startedAt.toISOString();
    });
    await this.opts.onPolled?.(issues.map((i) => i.key)).catch((err: unknown) => logger.warn({ err }, '轮询后的刷新失败'));
    return { mode: 'incremental', scanned: issues.length, changed, skipped };
  }

  /** @returns 是否触发了 onChange */
  private async processIssue(
    basic: JiraIssue,
    fallbackSince: string,
    source: IssueChangedEvent['source'],
  ): Promise<boolean> {
    const { jira, store } = this.opts;
    const record = store.get().issues[basic.key];
    if (record?.updated === basic.fields.updated) return false;

    const [issue, changelog] = await Promise.all([jira.getIssue(basic.key), jira.getChangelog(basic.key)]);
    const result = detectChanges({
      issue,
      changelog,
      // 只有草稿、没被轮询过的记录 updated 为空：当作第一次见到
      lastSeenUpdated: record?.updated || undefined,
      fallbackSince,
      myAccountId: store.get().myAccountId ?? '',
      ignoreOwn: this.opts.ignoreOwn,
    });

    const notify = result.meaningful.length > 0;
    logger.info(
      {
        key: issue.key,
        meaningful: result.meaningful.length,
        ignoredOwn: result.ignoredOwn,
        ignoredMinor: result.ignoredMinor,
      },
      notify ? '检测到有效变化' : '只有自己的改动或小字段变化，跳过',
    );

    if (notify) {
      await this.opts.onChange({ issue, url: jira.issueUrl(issue.key), changes: result.meaningful, source });
    }

    // onChange 成功后才记录，失败的话下次轮询会重试
    store.update((s) => {
      const prev = s.issues[issue.key];
      s.issues[issue.key] = {
        ...prev,
        ...recordFields(issue),
        ...(notify ? { lastNotifiedAt: this.now().toISOString(), decision: 'pending' as const } : {}),
      };
    });
    return notify;
  }
}

/** 每次处理任务时写进记录的基本字段（经办人用于汇总里标出别人的任务） */
function recordFields(i: JiraIssue): Pick<IssueRecord, 'updated' | 'summary' | 'assigneeId' | 'assigneeName' | 'statusCategory'> {
  return {
    statusCategory: i.fields.status?.statusCategory?.key,
    updated: i.fields.updated,
    summary: i.fields.summary,
    assigneeId: i.fields.assignee?.accountId,
    assigneeName: i.fields.assignee?.displayName,
  };
}
