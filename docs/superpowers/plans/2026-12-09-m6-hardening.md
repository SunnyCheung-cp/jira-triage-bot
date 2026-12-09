# M6 加固 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 每日美元预算（80% / 100% 提醒、超额暂停分析和修复）、崩溃提醒、日志轮转、四处加固。
**Spec:** `docs/superpowers/specs/2026-12-09-m6-hardening-design.md`

## Global Constraints
- 不加依赖；只有 index/config/slack 能 import config；上海时区；Slack 文字中文；提交前 typecheck + test 通过；Conventional Commits 一行、无 Co-Authored-By。
- 不改 `src/index.ts` 里 owner 的代理代码。

## Review Focus
1. 预算在一次很贵的运行中途被超过 → 这次照常完成，之后的才被拦。
2. 跨天时刚好在跑 → 花费记到结束时的那一天。
3. `MODEL_PRICES` 写错（不是 JSON）→ 启动时给出可读错误，不是静默用 0 价。
4. 崩溃时 Slack 也连不上 → 5 秒后照样退出。

### Task 1: 计价 + 预算状态 — `src/budget/pricing.ts`、`src/budget/budget.ts`、`test/budget.test.ts`
- `interface Prices { input; cacheWrite; cacheRead; output }`（$/百万 token）；`DEFAULT_PRICES: Record<'sonnet'|'opus'|'haiku'|'fable', Prices>`；`priceFor(model, overrides?)`（按 id 里的系列名匹配，未知 → opus）；`costUsd(usage, prices)`。
- `parseModelPrices(raw?: string): Record<string, Prices>`（坏 JSON / 缺字段抛 Error）。
- `State.budget?: { date: string; usd: number; byKind: Record<UsageKind, number>; warned80?: boolean; warned100?: boolean }`。
- `createBudget({ store, limitUsd, models: Record<UsageKind, string>, overrides?, notify, now? })` → `{ record(kind, usage): void; blockedReason(): string | undefined; statusText(): string; todayLine(): string }`。`record` 跨天先清零，累加，再按需 `notify`（80% / 100% 各一次，不 await 抛错）；`limitUsd === 0` 永不拦。
- 测试：计价数值；跨天清零；80%、100% 各提醒一次；超额后 `blockedReason` 有值、跨天恢复；覆盖价格生效；未知模型按 opus；坏 JSON 报错；limit 0。

### Task 2: 加固四项
- `src/fix/exec.ts`：`Exec` opts 加 `env?: Record<string, string>`；给了就只用它（再加 `CI=1`）。`src/fix/checks.ts` 的 tsc / eslint 传最小 env（PATH、HOME、TMPDIR、LANG 从 process.env 取）。测试：记录型 exec 收到的 env 只含这些键。
- `src/agent/loop.ts`：finally 里 `onUsage` 抛错只 `logger.warn`。测试：onUsage 抛错时 runAgent 照常返回结果；Agent 失败时抛的是原错误。
- `src/config.ts`：`AUTO_FIX` 空字符串当未设置（config 不可单测——抽 `boolEnv(raw, default)` 到 `src/envBool.ts` 测）。
- `src/digest/digest.ts`：`escapeMrkdwn`，标题和备注转义。测试：标题含 `<b>&` 时文字里是 `&lt;b&gt;&amp;`。

### Task 3: 崩溃处理 — `src/crash.ts`、测试
- `installCrashHandlers({ notify, exit, timeoutMs = 5000, log })`：两个事件都 → `log` → `Promise.race([notify(msg), sleep(timeoutMs)])` → `exit(1)`；只处理一次。导出 `handleCrash(err, deps)` 供测试。
- 测试：通知后 exit(1)；通知永不返回时超时后 exit(1)；重复调用只通知一次。

### Task 4: 接线 + 轮转 + 文档
- config：`DAILY_BUDGET_USD`（≥0，默认 100）、`MODEL_PRICES`（可选，`parseModelPrices` 校验，错了 exit 并提示）；`.env.example`。
- index：`budget = createBudget(...)`，三处 `onUsage` 改成 `budget.record(kind, u)` 并保留 `recordUsage`；`handleChange` 在分析前查 `blockedReason()` → 发普通提醒 + 线程说明；修复（自动和按钮）前同样检查；`onCommand('预算')`；digest 的 `send` 拼上 `budget.todayLine()`；`installCrashHandlers({ notify: sendText, exit: process.exit })`；上线消息加预算一项。
- `scripts/start.sh`：`[ -f data/logs/bot.log ] && [ $(stat -f%z data/logs/bot.log) -gt 10485760 ] && mv data/logs/bot.log data/logs/bot.log.1`。
- 文档：README M6 一节 + 验收；status / PLAN M6；decisions #13；CLAUDE.md Layout + 预算规则。
