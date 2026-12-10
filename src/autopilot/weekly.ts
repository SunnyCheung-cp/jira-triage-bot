import type { AutopilotLogEntry, State } from '../store.js';

/** 周复盘：每周五 18:00（上海），和晚间总结一起 */
const WEEK_MS = 7 * 86_400_000;
/** 上海 = UTC+8，没有夏令时：周五 18:00 上海 = 周五 10:00 UTC */
const SLOT_UTC_HOUR = 10;
const FRIDAY = 5;

/** 最近一个已经到了的「周五 18:00 上海」 */
export function weeklySlot(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SLOT_UTC_HOUR));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - FRIDAY + 7) % 7));
  if (d > now) d.setUTCDate(d.getUTCDate() - 7);
  return d;
}

/** 这周的时间点过了、而且这周还没发过（周五晚上 Mac 睡着的话，周末醒来补发） */
export function isWeeklyDue(now: Date, lastSentAt: string | undefined): boolean {
  return !lastSentAt || Date.parse(lastSentAt) < weeklySlot(now).getTime();
}

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

/** 一周的统计和放权建议；建议按规则算，不调模型 */
export function renderWeekly(state: State, now: Date, o: { issueUrl: (key: string) => string }): string {
  const since = new Date(now.getTime() - WEEK_MS).toISOString();
  const log = (state.autopilotLog ?? []).filter((e) => e.at > since);
  // 只算回复草稿（Jira / 频道），日报另算
  const sends = (state.editLog ?? []).filter((e) => e.at > since && e.kind !== 'devlog');
  const is = (kind: AutopilotLogEntry['kind']) => log.filter((e) => e.kind === kind);
  const chose = (prefix: string) => log.filter((e) => e.text.startsWith(prefix)).length;

  const autoReplies = is('reply').filter((e) => !e.text.startsWith('按你的选择')).length;
  const prs = is('fix').length;
  const asks = is('ask').length;
  const followed = chose('按你的选择');
  const deferred = chose('你选择暂缓');
  const self = chose('你选择自己处理');
  const failed = is('failed');
  const bounced = [...new Set(log.filter((e) => e.text.startsWith('🔁 QA 打回')).map((e) => e.key))];
  const edited = sends.filter((e) => e.edited).length;

  if (!log.length && !sends.length) return '📊 *周复盘*\n这周没有自动处理任何事。';

  const link = (k: string) => `<${o.issueUrl(k)}|${k}>`;
  const lines = [
    '📊 *周复盘（最近 7 天）*',
    `• 自动回复 ${autoReplies} 次 · 修复开 PR ${prs} 个 · 没做成 ${failed.length} 次`,
    `• 问你 ${asks} 次：按建议做 ${followed} · 暂缓 ${deferred} · 自己处理 ${self}`,
    `• 草稿发了 ${sends.length} 条，你改过 ${edited} 条（${pct(edited, sends.length)}%）`,
  ];
  if (bounced.length) lines.push(`• 🔁 QA 打回 ${bounced.length} 个：${bounced.map(link).join('、')}`);
  if (failed.length) lines.push(...failed.slice(-5).map((e) => `  ↳ ❌ ${e.key.startsWith('#') ? e.key : link(e.key)} ${e.text.slice(0, 100)}`));

  const tips: string[] = [];
  if (asks >= 3 && pct(followed, asks) >= 80 && self === 0) {
    tips.push(`问你的 ${asks} 件事你都按建议做了：这类可以考虑放手，私信告诉我哪类以后直接做。`);
  }
  if (asks >= 3 && pct(self + deferred, asks) >= 50) {
    tips.push(`问你的事一半以上你选了暂缓或自己处理：问得太多了，这类以后可以只记一笔（知会）不问你。`);
  }
  if (sends.length >= 4 && pct(edited, sends.length) >= 50) tips.push('草稿一半以上你都改过：发 `学习` 让我总结你的改法，写进回复规范。');
  if (bounced.length) tips.push(`有 ${bounced.length} 个修复被 QA 打回：看看这些单是不是修得太急、QA 要点写得不够。`);
  if (failed.length >= 3) tips.push(`没做成 ${failed.length} 次，看看上面的原因（常见：基础分支不对、检查没过、预算用完）。`);
  if (tips.length) lines.push('', '*建议*', ...tips.map((t) => `• ${t}`));
  return lines.join('\n');
}
