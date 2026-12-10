# 方案卡 / 交接简报 / 开 PR 前的 AI 审查 Implementation Plan

**Goal:** 借鉴 aide 的修复流程：有风险或有多种修法时先出方案卡让你选；你自己修时给交接简报，并接回后续跟进；开 PR 前让另一个模型按团队 `/review` 清单审查。
**Work on:** `main`；每项一个提交；改完重启 launchd。
**Owner 决定（2026-12-10）：** 方案卡按风险发；审查员用分析模型（默认 Sonnet），和修复模型分开。

## Global Constraints
- 不加依赖；只有 index / config / slack 能 import config；Slack 文字中文、Jira / GitHub 文字英文。
- 提交前 typecheck + test 通过；Conventional Commits 一行，无 Co-Authored-By；不动 index.ts 里 owner 的代理代码。
- 新的 Jira 写操作写进仓库 CLAUDE.md。

## 决定
1. **分析输出结构化方案**：`submit_triage` 加 `fix_options`（0-3 个：title / approach / files / tradeoffs / recommended）和 `sensitive`（是否碰付费墙 / 登录 / 埋点 / 共享配置）。方案卡直接用，不再单独跑「出方案」。
2. **什么时候发方案卡** `planReasons(triage)`：方案 ≥ 2 个、工作量 ≥ M、风险 ≥ 中、跨仓库、sensitive，任一条成立。自动修复和你点「修复」都先过这一关；从方案卡选了方案就不再问。
3. **方案卡**：每个方案一个按钮 + 「💬 写意见」（弹框，带着意见重新分析）+「🙋 我自己修」。选了方案：Jira 状态类别是 new 时改到 In Progress，然后按这个方案修（不受自动修复门槛限制，和你点「修复」一样）。
4. **交接简报** `buildBrief`（纯函数，不调模型）：原因、推荐改法和备选、文件清单（`仓库/路径:行` 转成 GitHub 链接，基于修复基础分支）、QA 要点、跨仓库提醒、一行 Claude Code 开头（`/ticket KEY …`）。存到 `data/briefs/<KEY>.md` 并发到线程。触发：决策卡「🙋 我自己处理」、方案卡「🙋 我自己修」、审查没通过。
5. **接回你自己的 PR**：发过简报的任务，跟进时用 `gh pr list --search <KEY> --author @me` 找你开的 PR（分支 `fix/<KEY>-*`）；找到就记成 `fix.adopted = true` 的 pr_opened，合并 / 上 STG 走同一套。**你的分支机器人不推代码**：别人的 review 意见只转告你。
6. **AI 审查** `reviewChanges`：检查通过后、提交前，审查员（分析模型，只读工具）拿到 diff、分析结论、选定的方案和 `.claude/commands/review.md` 清单，返回 findings（Critical / Important / Minor）。Critical / Important 交回修复 Agent 改，最多 2 轮；还不过 → 不开 PR，修复记为失败（worktree 保留），线程里列出问题 + 交接简报 + 重修按钮。通过时 PR 描述加 `## AI review` 一节。
