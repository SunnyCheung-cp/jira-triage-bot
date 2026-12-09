# 自动驾驶模式 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans.
**Spec:** `docs/superpowers/specs/2026-12-09-autopilot-design.md` · **Work on:** main

## Global Constraints
- 不加依赖；判断 Agent 只读；写 Jira 只在策略允许的分支里由代码执行；Slack 中文、Jira 英文；提交前 typecheck + test；无 Co-Authored-By；不动 owner 的代理代码。

## Review Focus
1. 模型说 reply 且 confidence 高，但 commitment 为真 → 一定是 ask，不发。
2. 同一任务一天第 3 次 → ask。
3. 决策卡点两次 → 只执行一次。
4. 判断 Agent 报错 / 超预算 → 记为知会并带原因，不阻塞轮询。
5. 暂停自动时不发任何评论、不开 PR。

### Task 1: 策略 + 日志 + 定时 — `src/autopilot/policy.ts`、`src/store.ts`、`src/digest/schedule.ts`、`test/autopilot.test.ts`
- `JudgePlan`（spec 字段）、`decideAction(plan, ctx: { enabled; repliesToday; project })` → `{ action: 'reply'|'fix'|'ask'|'fyi'; why?: string }`。
- `State.autopilot?: { paused?; realtime?; lastSummaryDate?: Record<'noon'|'evening', string> }`、`State.autopilotLog?: LogEntry[]`（`{ at; key; title; kind; text; url? }`，最多 500）、`appendLog(store, entry)`、`repliesToday(state, key, now)`。
- `isDueAt(now, hour, lastSentDate)`（工作日、≥ hour、今天没发）；`isDigestDue` 改用它。
### Task 2: 判断 Agent — `src/autopilot/judge.ts`、测试
- `createJudge({ llm, model, jira, store, workspaceDir, boardText, replySkill, onUsage })` → `judge(e) → JudgePlan`；工具 = 助手的只读工具 + 读代码；结束工具 `submit_plan`（zod 校验，ask 时必须有 question + ≥1 option）。
### Task 3: 自动发评论 + 决策卡 — `src/reply/flow.ts`、`src/slack/blocks.ts`、测试
- `ReplyFlow.autoSend(key, text): Promise<{ commentUrl }>`（带 @ 转换，记 replyDraft 为已发送，kind custom，不改状态）。
- `decisionBlocks(key, title, url, plan)`：背景 / 建议 / 选项按钮（`autopilot_option`，value `{ key, index }`）+「🙋 我自己处理」（index -1）；`withDecisionMade` 复用。
- `IssueRecord.pendingDecision?: { plan; channel; ts; doneAt? }`。
### Task 4: 总结 — `src/autopilot/summary.ts`、测试
- `renderSummary(log, since, issueUrl)`：四块 + 空文案；`createSummaryJob({ store, send, now })` → `maybeSend()`（12 / 18 点）、`sendNow()`。
### Task 5: 接线 + 文档 — `src/index.ts`、`src/slack/app.ts`、`src/config.ts`、README、decisions、CLAUDE.md
- handleChange：autopilot 可用且非手动 → judge → decideAction → 执行（reply / fix / ask / fyi）+ 写日志；否则旧路径。轻提醒仅在 `realtime` 时发。
- `autopilot_option` 按钮（owner 校验、doneAt 防重复）；指令 `总结`、`暂停自动`、`恢复自动`、`实时提醒 开|关`；定时器每分钟 `maybeSend`。
- `AUTOPILOT`（默认 true）。
