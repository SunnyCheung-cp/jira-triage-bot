import { JiraError, type JiraClient } from '../jira/client.js';
import { logger } from '../logger.js';
import { resetUsage, type DigestState, type State, type Store } from '../store.js';
import type { Recommendation } from '../types.js';
import { isDigestDue, shanghaiDate } from './schedule.js';

export interface DigestItem {
  key: string;
  title: string;
  url?: string;
  note: string;
}

export interface DigestGroups {
  decide: DigestItem[];
  prs: DigestItem[];
  failed: DigestItem[];
  deferred: DigestItem[];
}

const ADVICE: Record<Recommendation, string> = {
  fix: '建议修复',
  defer: '建议暂缓',
  close: '建议不修',
  need_info: '需要更多信息',
};

const MAX_PER_GROUP = 15;

/** Slack mrkdwn 里 & < > 必须转义，否则标题里的尖括号会被当成链接语法 */
const escapeMrkdwn = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 按状态把任务分成四组；openKeys 为 undefined（Jira 查询失败）时不过滤 */
export function collectDigest(state: State, openKeys: Set<string> | undefined, issueUrl: (key: string) => string): DigestGroups {
  const g: DigestGroups = { decide: [], prs: [], failed: [], deferred: [] };
  for (const key of Object.keys(state.issues).sort()) {
    if (openKeys && !openKeys.has(key)) continue;
    const rec = state.issues[key]!;
    const others = rec.assigneeId && state.myAccountId && rec.assigneeId !== state.myAccountId;
    const title = `${rec.triage?.title ?? rec.summary}${others ? `（${rec.assigneeName ?? '别人'}）` : ''}`;
    const item = (note: string): DigestItem => ({ key, title, url: issueUrl(key), note });
    if (rec.fix?.status === 'running') continue;
    if (rec.fix?.status === 'pr_opened') {
      g.prs.push(item((rec.fix.prUrls ?? []).join(', ') || '（没有记录 PR 链接）'));
    } else if (rec.fix?.status === 'failed') {
      g.failed.push(item((rec.fix.error ?? '未知原因').slice(0, 120)));
    } else if (rec.decision === 'defer') {
      g.deferred.push(item(rec.triage?.recommendationReason ?? ''));
    } else if (rec.triage && (rec.decision === undefined || rec.decision === 'pending')) {
      g.decide.push(item(`${ADVICE[rec.triage.recommendation]}：${rec.triage.recommendationReason}`));
    }
  }
  return g;
}

/** 有可能出现在汇总里的任务（用来查 Jira 是否还开着） */
function candidateKeys(state: State): string[] {
  const empty = collectDigest(state, undefined, () => '');
  return [...empty.decide, ...empty.prs, ...empty.failed, ...empty.deferred].map((i) => i.key);
}

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

const shanghaiTime = (iso: string) =>
  new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function renderDigest(g: DigestGroups, usage: DigestState | undefined, opts: { jiraFailed: boolean; date: string }): string {
  const lines = [`:sherlock-hello: 📋 *${opts.date} 待处理汇总*`];
  if (opts.jiraFailed) lines.push('⚠️ Jira 查询失败，下面可能包含已关闭的任务');

  const sections: [string, DigestItem[]][] = [
    ['🔔 等你决定', g.decide],
    ['🛠 PR 等你合并', g.prs],
    ['❌ 修复失败', g.failed],
    ['⏸ 暂缓中', g.deferred],
  ];
  const nonEmpty = sections.filter(([, items]) => items.length > 0);
  if (nonEmpty.length === 0) lines.push('今天没有待处理的任务 ✅');
  for (const [title, items] of nonEmpty) {
    lines.push('', `*${title}（${items.length}）*`);
    for (const i of items.slice(0, MAX_PER_GROUP)) {
      const link = i.url ? `<${i.url}|${i.key}>` : i.key;
      lines.push(`• ${link} ${escapeMrkdwn(i.title)}${i.note ? ` — ${escapeMrkdwn(i.note)}` : ''}`);
    }
    if (items.length > MAX_PER_GROUP) lines.push(`…还有 ${items.length - MAX_PER_GROUP} 条`);
  }

  if (usage?.since) {
    lines.push(
      '',
      `_自 ${shanghaiTime(usage.since)} 以来：分析 ${usage.analyses} 次 · 修复 ${usage.fixes} 次 · 草稿 ${usage.drafts} 次 · 输入 ${kTokens(usage.inputTokens)} / 输出 ${kTokens(usage.outputTokens)} token_`,
    );
  }
  return lines.join('\n');
}

const KEY_BATCH = 100;

/**
 * 查出哪些任务还在范围内（没关闭、还分配给你）。分批查；Jira Cloud 遇到已删除 / 看不到的 key 会让整条
 * JQL 返回 400，这时这一批改成逐个查，逐个查仍 400 的当作已不存在。其他错误向上抛。
 */
async function openKeysOf(jira: JiraClient, scopeJql: string, keys: string[]): Promise<Set<string>> {
  const open = new Set<string>();
  const query = async (clause: string) => (await jira.search(`(${scopeJql}) AND ${clause}`)).forEach((i) => open.add(i.key));
  for (let i = 0; i < keys.length; i += KEY_BATCH) {
    const batch = keys.slice(i, i + KEY_BATCH);
    try {
      await query(`key in (${batch.join(', ')})`);
    } catch (err) {
      if (!(err instanceof JiraError && err.status === 400)) throw err;
      for (const key of batch) {
        try {
          await query(`key = "${key}"`);
        } catch (e) {
          if (!(e instanceof JiraError && e.status === 400)) throw e;
        }
      }
    }
  }
  return open;
}

export interface DigestOptions {
  store: Store;
  jira?: JiraClient;
  /** 传函数时每次发汇总重新取（监控的 release 会变） */
  scopeJql: string | (() => string);
  send: (text: string) => Promise<void>;
  now?: () => Date;
}

export interface SendOptions {
  /** 记为今天已发并清零用量；手动 `汇总` 传 false，不影响当天的自动汇总 */
  markSent?: boolean;
}

export function createDigest(o: DigestOptions): { maybeSend(): Promise<boolean>; sendNow(opts?: SendOptions): Promise<void> } {
  const now = o.now ?? (() => new Date());
  let inFlight = false;

  async function sendNow({ markSent = true }: SendOptions = {}): Promise<void> {
    const state = o.store.get();
    const keys = candidateKeys(state);
    let openKeys: Set<string> | undefined;
    let jiraFailed = false;
    if (o.jira && keys.length > 0) {
      try {
        openKeys = await openKeysOf(o.jira, typeof o.scopeJql === 'function' ? o.scopeJql() : o.scopeJql, keys);
      } catch (err) {
        logger.warn({ err }, '汇总：Jira 查询失败，照常发送');
        jiraFailed = true;
      }
    }
    const at = now();
    const issueUrl = (key: string) => o.jira?.issueUrl(key) ?? '';
    const text = renderDigest(collectDigest(state, openKeys, issueUrl), state.digest, { jiraFailed, date: shanghaiDate(at) });
    await o.send(text);
    if (!markSent) return;
    resetUsage(o.store, at);
    o.store.update((s) => {
      s.digest!.lastSentDate = shanghaiDate(at);
    });
  }

  return {
    sendNow,
    async maybeSend() {
      if (inFlight || !isDigestDue(now(), o.store.get().digest?.lastSentDate)) return false;
      inFlight = true;
      try {
        await sendNow();
        return true;
      } finally {
        inFlight = false;
      }
    },
  };
}
