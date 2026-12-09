# 轻提醒 + release 看板 + 对话助手 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 变化先发轻提醒（谁 / 哪里 / 说了什么 + 🧠 分析按钮），被 @ 不漏；一条原地更新的 release 看板；私信里自由对话的只读助手，写 Jira 只经确认按钮。
**Spec:** `docs/superpowers/specs/2026-12-09-assistant-redesign-design.md`
**Work on:** `main`（项目早期，owner 要求），每个任务一个提交；改完 `launchctl kickstart -k gui/$(id -u)/com.sunny.jira-triage-bot`。

## Global Constraints
- 不加依赖；只有 index / config / slack 能 import config；Slack 文字中文、Jira 评论英文；上海时区。
- Slack 权限不变（chat:write、im:write、im:history）：不置顶、不用 Canvas。
- 提交前 typecheck + test 通过；Conventional Commits 一行，无 Co-Authored-By；不动 `src/index.ts` 里 owner 的代理代码。
- 助手的工具全部只读；写 Jira 只能生成确认按钮。

## Review Focus
1. 一次轮询里同一任务有评论 + 状态变化 → 只发一条提醒（续在该任务线程里），不是两条。
2. 新建子任务分配给别人（监控 release 时）→ 轻提醒「🆕 新子任务」，不自动分析、不自动修。
3. 被 @ 的评论是你自己写的 / 已经提醒过 → 不重复提醒。
4. 看板消息被删掉了（`chat.update` 报 message_not_found）→ 重新发一条并记下新 ts，不抛错。
5. 助手回答里提议改状态，你没点确认 → Jira 不变。

---

## 阶段一：轻提醒

### Task 1: 变化里带上评论原文、评论链接和 @ 标记 — `src/jira/changes.ts`、`src/jira/adf.ts`、`test/units.test.ts`
- `IssueChange` 加 `commentId?: string`、`text?: string`（评论纯文本全文）、`mentionsMe?: boolean`。
- `adfMentions(node): string[]`（ADF `mention` 节点的 `attrs.id`）。
- `detectChanges` 的评论分支填这三个字段；`mentionsMe = adfMentions(body).includes(myAccountId)`。
- 测试：评论带 mention 我 → `mentionsMe` true；别人 → false；`text` 是全文、`detail` 仍是 preview。

### Task 2: 提醒路由 + 提醒消息 — `src/notify/notice.ts`、`src/slack/blocks.ts`、`test/notice.test.ts`
- `routeChange(e: IssueChangedEvent, myAccountId: string): 'analyze' | 'notice'`：`source === 'manual'` → analyze；有 `new_to_me` 且经办人是我 → analyze；其余 notice。
- `noticeLines(changes: IssueChange[]): string[]`：评论 → `💬 <by>：<text 前 300 字>` + `（查看评论）` 链接（`<issueUrl>?focusedCommentId=<id>`）、@ 我的前缀 `📣 @你 `；字段 → `🔄 <by>：<detail>`；`new_to_me` → `🆕 <detail>`（经办人不是我时写 `🆕 新子任务（<经办人>）`）。同一任务多条合在一起。
- `noticeBlocks(n: { issueKey; title; url; meta: string; lines: string[] }, opts: { buttons: boolean })`：首行 `🔔 <url|KEY> 标题`、context meta（类型 · 优先级 · 状态 · 经办人）、正文 lines（截断到 2800 字）、`actions`（`block_id: 'triage_decision'`，按钮 `🧠 分析`（`notice_analyze`）、`💬 回复`（`triage_reply`）、`⏸ 暂缓`（`triage_defer`），value `{issueKey}`）。
- 测试：路由三种情况；合并多条变化；截断；按钮 id。

### Task 3: 范围外被 @ — `src/jira/watcher.ts`、`test/watcher.test.ts`、`test/fakeJira.ts`
- `WatcherOptions.mentionJql?: string`（默认不扫）；`onMention?: (e: IssueChangedEvent) => Promise<void>`。
- 增量轮询后：`search('(<mentionJql>) AND updated >= -Nm')`，跳过本轮主范围已处理的 key；对剩下的取详情，用 `detectChanges`（`lastSeenUpdated = lastPollAt`）挑 `mentionsMe` 的评论；`state.mentionsSeen`（comment id，最多保留 500 个）去重后调 `onMention`。不写 `s.issues`（不加入监控）。
- FakeJira：`project = B2C` 子句返回所有任务（再交给其他条件过滤）。
- 测试：范围外任务里别人 @ 我 → onMention 一次；再轮询不重复；我自己 @ 自己不提醒；范围内的不走这里。

### Task 4: 接线 — `src/index.ts`、`src/slack/app.ts`、`src/store.ts`、`src/jira/watcher.ts`
- `IssueRecord.statusCategory?: string`（watcher 的 `recordFields` 写入）；上次是 `done` 时下一次提醒新开根消息。
- `IssueRecord.notice?: { channel; ts; count }`（该任务第一条提醒，后续提醒回复在它的线程里，并 `chat.update` 根消息为最新一条的内容）；`IssueRecord.unread?: boolean`（发提醒时 true）。
- `IssueChangedEvent.thread?: MessageRef`；`watcher.forceIssue(key, thread?)` 透传。
- `handleChange`：`routeChange` → analyze 走原流程（有 `thread` 时占位消息和卡片发在线程里）；notice → `sendNotice`（新任务：新根消息；已有 notice：线程回复 + 更新根）。分析未启用 / 预算用完时也只发提醒（按钮照样有，点分析时再说明原因）。
- `notice_analyze` 按钮：owner 校验 → `watcher.forceIssue(key, { channel, ts: 被点消息 ts })`；回执「🧠 已排队分析」。
- `onMention` → 同 `sendNotice`（不带暂缓按钮）。`config.JIRA_MENTION_JQL`（默认 `project = B2C`，空 = 不扫）。
- 按钮被点 / 在 notice 线程里回复 → `unread = false`（Task 6 的看板用）。
- 提交：`feat: send light notices instead of auto-analysing every change`

## 阶段二：release 看板

### Task 5: 看板内容 — `src/release/board.ts`、`test/board.test.ts`
- `STATUS_ORDER = ['Backlog','Selected for Development','In Progress','IN DESIGN','IN DEV','In STG','QA PASSED','IN PROD','Closed']`（不区分大小写匹配，未知状态排在 In Progress 后）。
- `buildBoard(input: { release: { key; title; url }; children: JiraIssue[]; state: State; myAccountId; now: Date; issueUrl }): string`：标题 + `更新于 HH:mm` + 进度条（到 `In STG` 及之后 / 总数，10 格）；每组 `*状态（N）*` + 行 `• <url|KEY> 标题 🔔? — 经办人(你) · 最新动态`；`IN PROD` / `Closed` 只显示数量；组内我的在前、再按 key；单组最多 20 行 + `…还有 N 个`；全文 ≤ 3800 字。最新动态来自 `IssueRecord.lastActivity?: { text; at }`（Task 4 发提醒时写入，`<by> <相对时间><动作>`）和 `fix.prUrls`。
- 测试：分组顺序、我的在前、🔔、只计数的组、截断、进度条。

### Task 6: 看板接线 — `src/index.ts`、`src/jira/watcher.ts`、`src/store.ts`
- `state.release.board?: { channel; ts }`；`WatcherOptions.onPolled?: (changedKeys: string[]) => Promise<void>`（每次轮询结束调用一次）。
- `refreshBoard({ move?: boolean })`：`search('parent = <KEY>', 500)`（含已完成） → `buildBoard` → 有 ts 就 `chat.update`（失败为 message_not_found 时重发）；`move` 时删旧发新。轮询里 release 子任务有变化时调用。
- `监控 KEY`：旧看板 `chat.update` 成「📦 已归档：<KEY>」，发新看板。`看板` 指令：`refreshBoard({ move: true })`。`取消监控`：旧看板标归档。
- 每日汇总末尾加「📋 发 `看板` 查看 release 进度」。
- 提交：`feat: keep a live release board in the dm`

## 阶段三：对话助手

### Task 7: 助手 Agent — `src/assistant/assistant.ts`、`src/assistant/tools.ts`、`test/assistant.test.ts`
- 工具：`jira_search { jql, limit≤30 }`（返回 key / 标题 / 状态 / 经办人 / 更新时间）、`jira_issue { key }`（描述前 4000 字 + 最近 10 条评论）、`release_board {}`（当前看板文本）、`local_records { key }`（本地建议 / 修复 / 草稿摘要）+ `readOnlyTools(new Workspace(workspaceDir))`。
- 结束工具 `submit_answer { answer: string; actions?: ({ type: 'comment'; issueKey; text } | { type: 'transition'; issueKey; status })[] }`。
- `createAssistant(o: { llm; model; jira; store; workspaceDir; boardText: () => Promise<string>; onUsage })` → `ask(input: { question: string; history: { role: 'user'|'assistant'; text: string }[]; issueKeys: string[] }): Promise<{ answer; actions }>`；limits 15 轮 / 50 万输入 / 4000 每轮。system：中文回答、简洁、引用任务号、不确定就说、写操作只能放进 actions。
- 测试：ScriptedLlm 调 jira_issue 再 submit_answer → 回答和 actions 原样返回；history 和 issueKeys 进了 prompt；工具列表不含任何写工具。

### Task 8: 动作确认 — `src/reply/flow.ts`、`src/slack/blocks.ts`、`src/slack/app.ts`、`test/reply.test.ts`
- `ReplyKind` 加 `'custom'`（发送时不改状态）；`ReplyFlow.createDraft(issueKey, text, ui)`：直接存草稿并 `showDraft`（可编辑 / 发送；无「换模版」按钮）。
- 改状态动作：消息 `把 KEY 改成 <status>？` + 按钮 `✅ 确认`（`assistant_transition`，value `{issueKey,status}`）→ owner 校验 → `jira.transitionTo(key, status)` → 线程回复结果（moved / already / unavailable）。
- 测试：custom 草稿发送不改状态；没点确认时 Jira 不变（不调用）。

### Task 9: 对话接线 + 文档 — `src/slack/app.ts`、`src/index.ts`、README、decisions、CLAUDE.md、`slack-app-manifest.yml`（只改描述）
- `slackApp.message`：先匹配指令；不匹配 → `onChat` 处理器（index 注册）。线程里的消息：`conversations.replies` 取最近 20 条做 history；从线程根消息文字里提取任务号；回复发在同一线程（私信根部的新问题回复在新线程里，作为这段对话的线程）。
- 预算用完 → 回复原因。去掉「没看懂这条指令」，`帮助` 指令列出指令。
- 提交：`feat: chat with the assistant in dm threads`
