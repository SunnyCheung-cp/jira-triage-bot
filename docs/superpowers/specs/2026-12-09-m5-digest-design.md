# M5 每日汇总 + launchd 常驻 设计

> 日期：2026-12-09 · 状态：已确认
> 范围：工作日 10:00 私信汇总；`汇总` 指令；token 用量记录；launchd 开机自启 / 崩溃重启的 plist 和启动脚本；停用旧定时任务的说明。
> 不在范围：M6 加固（预算上限、失败告警）。

## 为什么

不用打开 Jira 也能每天知道哪些任务在等自己：要决定的、要合并的 PR、修复失败的、暂缓的。机器人要常驻才能做到，所以一起做开机自启。

## 决定

- 时间：周一到周五 10:00（Asia/Shanghai）。机器人每分钟检查一次"今天是工作日、已过 10:00、今天还没发"，满足就发——Mac 睡眠错过后醒来自动补发，一天只发一次。`state.json` 记 `digest.lastSentDate`。
- 内容：先用 JQL `key in (...)` 查 Jira，去掉已关闭 / 不再分配给你的任务。四组，每条：Jira 链接 + 标题 + 一句话（AI 建议 / PR 链接 / 失败原因）：
  - 🔔 等你决定：有分析结果、`decision` 是 pending、没有修复记录
  - 🛠 PR 等你合并：`fix.status = pr_opened`
  - ❌ 修复失败：`fix.status = failed`
  - ⏸ 暂缓中：`decision = defer`
- 末尾一行：自上次汇总以来 分析 N 次 · 修复 N 次 · 输入 / 输出 token。用量在分析、修复、回复草稿每次跑完后累加到 `state.json` 的 `digest` 计数，发完汇总清零。
- 都为空：只发"今天没有待处理的任务 ✅"（用量行照发）。
- 私信 `汇总`：立即发一次，不影响当天的自动汇总是否已发。
- Jira 查询分批（每批 100 个 key）；某批因为已删除 / 看不到的 key 返回 400 时，这一批逐个查，仍 400 的当作已不存在。
- Jira 查询失败：照样发，标注"Jira 查询失败，下面可能包含已关闭的任务"。
- 常驻：`scripts/com.sunny.jira-triage-bot.plist`（`RunAtLoad`、`KeepAlive`）+ `scripts/start.sh`（设 PATH、建 `data/logs/`、`exec npx tsx src/index.ts`，输出追加到 `data/logs/bot.log`）。只提供文件和 README 命令，不替你安装。
- 旧的 `jira-triage-daily`：在桌面应用里手动停用，README 写步骤。

## 没选的做法

- `node-cron`：多一个依赖，Mac 睡眠时一样错过。
- launchd 定时单独跑汇总脚本：多一个进程、多一次 Slack 连接。

## 测试

- 时间判断：工作日 / 周末、10:00 前后、当天已发、跨时区（UTC 时间换算到上海）。
- 汇总内容：四组分类、Jira 已关闭的被去掉、Jira 查询失败时的标注、全空时的文案、用量行和发送后清零。
- 用量记录：分析 / 修复 / 草稿各自累加。
