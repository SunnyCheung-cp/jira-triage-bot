# 修复跟进 / QA 打回 / 建单 / 学习 / 周复盘 Implementation Plan

**Goal:** 修复从开 PR 到交给 QA 不用插手；QA 打回的单马上处理；频道讨论一键建单；从你的修改里学回复规范；每周复盘自动化的效果。
**Work on:** `main`（项目早期，owner 要求）；每个功能一个提交；改完重启 launchd。
**Owner 决定（2026-12-09）：** 五个一起做；只跟进机器人自己开的 PR；其余按下面「我替你定的」。

## Global Constraints
- 不加依赖；只有 index / config / slack 能 import config；Slack 文字中文、Jira / GitHub 文字英文；上海时区。
- 提交前 typecheck + test 通过；Conventional Commits 一行，无 Co-Authored-By；不动 `src/index.ts` 里 owner 的代理代码。
- gh / git 一律 `execFile` 参数数组；测试里用假 Exec，不碰真仓库。
- 新的 Jira 写操作写进仓库 `CLAUDE.md` 的 Jira writes 列表。

## 查到的事实
- pathfinder-web / career-takes-web 的 STG 部署靠 tag `staging-ct-vYYYY-MM-DD[a-z]`，career-jobs-web 是 `staging-cj-v…`。
  CircleCI 在 tag 指向的提交上写 commit status（`ci/circleci: build-staging-ct` = success），`gh api repos/<o>/<r>/commits/<sha>/status` 能读。
- PR 上目前没有 CI 检查；`gh` 用的是 owner 的账号（PR 作者就是 owner）。
- B2C 的任务类型：Bug / Task / Story / Improvement（release 子单是 `parent = B2C-4971` 的 Bug，不是 Sub-task）。

## 我替你定的（可改）
1. 跟进只看机器人开的 PR（`fix.status = pr_opened` 的记录）。每次轮询后最多查一次，每个 PR 一次 `gh pr view` + 一次 review 评论接口。
2. 别人（不是 PR 作者 / owner、不是 bot）的 review 意见 → 跟进 Agent 在 worktree 里按意见改、跑检查、提交并 push 到**同一个 fix 分支**，然后在 PR 上回一条英文说明；意见只是提问时只回复不改。改不动 / 检查不过 → 在修复线程里告诉你。
3. CI 检查失败：只通知（现在没有 PR 检查，不值得做自动修）。
4. PR 合并 → 记下合并提交；之后每次跟进查最新的 staging tag：包含合并提交且 CircleCI 状态 success → 在 Jira 发英文「已上 STG，请验证」+ QA 要点，状态在 In STG 之前时改到 `In STG`。暂停自动驾驶、非 B2C → 改成决策卡。
5. QA 打回 = 状态从 In STG 或之后退回到之前。总会立刻发提醒（不等总结），旧的修复记录归档（允许重修，分支名加 `-r2` 等后缀），交给自动驾驶并提示它这是打回、优先修。
6. 建单：只有 owner 能触发——频道里 owner @ 机器人并带「建单 / create ticket」，或私信里让助手建单。助手起草（类型、标题、描述、复现步骤，默认挂到当前监控的 release 下），私信里出确认卡，点了才建，建好后把链接发回频道线程。
7. 学习：记录每条 AI 草稿的原文和你最终发出的版本（Jira 回复草稿 + 频道草稿）。改过的累计到 5 条以上时，周复盘里跑一次模型，提出要加到 skill 的规则；你点「✅ 写进 skill」才追加到 `jira-reply/SKILL.md` 末尾的「Learned from Sunny's edits」一节。
8. 周复盘：每周五 18:00 跟晚间总结一起发（私信 `复盘` 立即发）：这周自动回复 / 修复 / 问你的次数，你在决策卡上选了什么（选了建议项 vs 自己处理），改过的草稿比例，打回的修复，加上第 7 条的规则建议。放权建议用规则算，不调模型。

---

### Task 1: QA 打回 — `src/jira/changes.ts`、`src/notify/notice.ts`、`src/index.ts`、`src/autopilot/judge.ts`、`src/fix/pipeline.ts`
- `IssueChange` 加 `from?` / `to?`（字段变化的原值 / 新值）。
- `isBounce(changes): boolean`：有 status 变化，`from` 是 fixed stage，`to` 不是。
- 打回：立即提醒（`🔁 QA 打回`）；`fix` 归档到 `fixHistory`，清空 `fix`、`sweptUpdated`；judge 的 prompt 带上「QA 打回」；非自动驾驶时 `routeChange` → analyze。
- 修复分支：`fixHistory` 里已有分支时，新分支名加 `-r<N>`；远端检查跳过历史分支。
- 测试：isBounce 各种情况；routeChange 打回 → analyze；重修分支名。

### Task 2: 修复跟进 — `src/followup/*.ts`、`src/fix/repos.ts`、`src/store.ts`、`src/index.ts`
- `FixRecord.followup?: { seenFeedback: string[]; mergedSha?; mergedAt?; stagingTag?; stgDoneAt?; notifiedChecks?: string[] }`。
- `gh.ts`：`prStatus(gh, url)`、`reviewFeedback(gh, url)`、`stagingTagFor(gh, repoSlug, sha, prefix)`（tags 按名字倒序取前 30，compare API 判断包含，commit status 判断成功）。
- `agent.ts`：跟进 Agent（同修复工具集、同安全规则），worktree 从 `origin/<fix 分支>` 检出，结束工具 `submit_followup { changed, reply, commitSubject? }`。
- `followup.ts`：`createFollowup({...}).check()` 跑一遍所有 pr_opened 的记录，按顺序处理 新意见 → 合并 → STG。
- `STAGING_TAG_PREFIX` 按仓库。
- 测试：假 gh 输出 → 新意见触发 Agent、自己的评论跳过、已处理的不重复；合并后找到 tag 且 success → STG 动作一次；status pending → 不动。

### Task 3: 建单 — `src/jira/client.ts`、`src/assistant/*.ts`、`src/slack/*.ts`、`src/index.ts`
- `JiraClient.createIssue({ project, issueType, summary, description, parent? })`。
- 助手 action `{ type: 'create_issue'; issueType; summary; description }`；确认卡 `create_issue_confirm`；owner 点了才建。
- 频道里 owner @ 机器人且带「建单 / create ticket」→ 助手 `ticket` 模式（读线程）→ 私信确认卡；建好后回频道线程链接。
- 测试：createIssue 的请求体（ADF 格式、parent）；colleague 模式丢掉 create_issue；没点确认不调用。

### Task 4: 学习 — `src/learn/*.ts`、`src/reply/flow.ts`、`src/store.ts`、`src/index.ts`
- 草稿记 `aiText`；发送时 `aiText !== text` 记一条 `editLog { at, kind: 'jira'|'slack', ai, final }`（最多 200 条）。
- `proposeRules({ llm, edits, skill })` → 规则列表；`appendLearnedRules(skillPath, rules)` 追加到固定小节。
- 测试：只记改过的；追加不重复小节标题；没有 5 条不调模型。

### Task 5: 周复盘 — `src/autopilot/weekly.ts`、`src/index.ts`
- `renderWeekly(state, now)`：纯函数，统计和放权建议。周五 18:00（和晚间总结同一个 tick）+ 私信 `复盘`。
- 测试：统计口径；只在周五发一次。
