export interface CrashDeps {
  /** 私信通知（可能很慢或失败） */
  notify: (text: string) => Promise<void>;
  exit: (code: number) => void;
  /** 最多等通知多久 */
  timeoutMs?: number;
  log: (err: unknown) => void;
}

/** 崩溃处理：记日志 → 尽力私信（有超时）→ 退出码 1，交给 launchd 重启。只处理第一次 */
export function createCrashHandler(d: CrashDeps): (err: unknown) => Promise<void> {
  let handling: Promise<void> | undefined;
  return (err) =>
    (handling ??= (async () => {
      // 装了 uncaughtException 监听后 Node 不会自己退出，所以无论如何都要走到 exit
      try {
        d.log(err);
        const reason = (err instanceof Error ? err.stack ?? err.message : String(err)).slice(0, 500);
        await Promise.race([
          d.notify(`💥 机器人崩溃：${reason}\n（launchd 会在 30 秒内重启；没装 launchd 的话需要手动重启）`).catch(() => undefined),
          // 不要 unref：事件循环空了 Node 会以退出码 0 退出，launchd 就不会重启
          new Promise((r) => setTimeout(r, d.timeoutMs ?? 5_000)),
        ]);
      } finally {
        d.exit(1);
      }
    })());
}

export function installCrashHandlers(d: CrashDeps): void {
  const handle = createCrashHandler(d);
  process.on('uncaughtException', (err) => void handle(err));
  process.on('unhandledRejection', (reason) => void handle(reason));
}
