import { isDueAt, shanghaiDate } from '../digest/schedule.js';
import type { AutopilotLogEntry, Store } from '../store.js';

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MAX_PER_GROUP = 15;

const GROUPS: { kind: AutopilotLogEntry['kind']; title: string; link: string }[] = [
  { kind: 'reply', title: '✅ 我回复了', link: '评论' },
  { kind: 'fix', title: '🛠 我修了', link: 'PR' },
  { kind: 'ask', title: '❓ 等你决定', link: '' },
  { kind: 'failed', title: '⚠️ 没做成', link: '' },
  { kind: 'fyi', title: '👀 知会', link: '' },
];

export interface SummaryOptions {
  /** 只总结这个时间之后的记录（ISO） */
  since: string;
  /** 标题里的时间，如 12:00 */
  label: string;
  issueUrl: (key: string) => string;
  /** 「等你决定」里这条还没处理时返回 true（选过的不再列） */
  isOpen?: (e: AutopilotLogEntry) => boolean;
}

export function renderSummary(log: AutopilotLogEntry[], o: SummaryOptions): string {
  const since = Date.parse(o.since);
  const recent = log.filter((e) => Date.parse(e.at) >= since);
  const lines = [`🤖 *${o.label} 总结*`];
  for (const g of GROUPS) {
    const items = recent.filter((e) => e.kind === g.kind && (g.kind !== 'ask' || (o.isOpen?.(e) ?? true)));
    if (!items.length) continue;
    lines.push('', `*${g.title}（${items.length}）*`);
    for (const e of items.slice(0, MAX_PER_GROUP)) {
      const link = e.url && g.link ? ` · <${e.url}|${g.link}>` : '';
      // 频道消息的记录（key 以 # 开头）没有 Jira 链接
      const head = e.key.startsWith('#') ? escapeText(e.key) : `<${o.issueUrl(e.key)}|${e.key}>`;
      lines.push(`• ${head} ${escapeText(e.title)} — ${escapeText(e.text)}${link}`);
    }
    if (items.length > MAX_PER_GROUP) lines.push(`…还有 ${items.length - MAX_PER_GROUP} 条`);
  }
  if (lines.length === 1) lines.push('这段时间没有新动静。');
  return lines.join('\n');
}

const SLOTS = [
  { slot: 'noon' as const, hour: 12, label: '12:00' },
  { slot: 'evening' as const, hour: 18, label: '18:00' },
];

export interface SummaryJobOptions {
  store: Store;
  send: (text: string) => Promise<void>;
  issueUrl: (key: string) => string;
  isOpen?: (e: AutopilotLogEntry) => boolean;
  now?: () => Date;
}

/** 工作日 12:00 / 18:00 各一次（睡眠错过就醒来补发一份）；手动发不影响定时 */
export function createSummaryJob(o: SummaryJobOptions): { maybeSend(): Promise<boolean>; sendNow(): Promise<void> } {
  const now = o.now ?? (() => new Date());
  let inFlight = false;
  const since = () => o.store.get().autopilot?.lastSummaryAt ?? new Date(now().getTime() - 24 * 3600_000).toISOString();
  const render = (label: string) =>
    renderSummary(o.store.get().autopilotLog ?? [], { since: since(), label, issueUrl: o.issueUrl, ...(o.isOpen ? { isOpen: o.isOpen } : {}) });

  return {
    async sendNow() {
      await o.send(render('现在'));
    },
    async maybeSend() {
      if (inFlight) return false;
      const at = now();
      const last = o.store.get().autopilot?.lastSummaryDate ?? {};
      const due = SLOTS.filter((s) => isDueAt(at, s.hour, last[s.slot]));
      if (!due.length) return false;
      inFlight = true;
      try {
        await o.send(render(due.at(-1)!.label));
        const today = shanghaiDate(at);
        o.store.update((s) => {
          const ap = (s.autopilot ??= {});
          ap.lastSummaryDate = { ...ap.lastSummaryDate, ...Object.fromEntries(due.map((d) => [d.slot, today])) };
          ap.lastSummaryAt = at.toISOString();
        });
        return true;
      } finally {
        inFlight = false;
      }
    },
  };
}
