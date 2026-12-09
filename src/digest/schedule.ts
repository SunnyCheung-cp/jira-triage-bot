const TZ = 'Asia/Shanghai';
const DIGEST_HOUR = 10;

/** 上海时区的各个时间部件 */
function shanghaiParts(now: Date): { date: string; weekday: number; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday ?? '');
  return { date: `${parts.year}-${parts.month}-${parts.day}`, weekday, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** 上海时区的日期，如 2026-12-09 */
export function shanghaiDate(now: Date): string {
  return shanghaiParts(now).date;
}

/** 工作日、已过 atHour:atMinute、今天还没做过 → 该做了（Mac 睡眠错过的，醒来后会补上） */
export function isDueAt(now: Date, atHour: number, lastSentDate: string | undefined, atMinute = 0): boolean {
  const { date, weekday, hour, minute } = shanghaiParts(now);
  const reached = hour > atHour || (hour === atHour && minute >= atMinute);
  return weekday >= 1 && weekday <= 5 && reached && lastSentDate !== date;
}

/** 每日汇总：工作日 10:00 */
export function isDigestDue(now: Date, lastSentDate: string | undefined): boolean {
  return isDueAt(now, DIGEST_HOUR, lastSentDate);
}
