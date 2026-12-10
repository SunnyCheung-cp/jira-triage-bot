# 部署卡 + 日报 Implementation Plan

**Goal:** 借鉴 aide：点一下就把 release 分支部署到 dev / staging（预检 → 打 tag → 等 CircleCI → 冒烟检查 → 批量改 In STG，失败时 AI 解释 + 重试 / 停止）；工作日 18:00 起草日报，你选定时 / 立即 / 改了再发到 `#dev-log-sunny`。生产环境永远手动。
**Work on:** `main`；日报、部署各一个提交；改完重启 launchd。
**Owner 决定（2026-12-10）：** 日报用机器人身份发，停掉旧的 18:00 devlog 定时任务；部署做完整版（要 CircleCI token 和 dev / staging 网址）；release 上有没部署的提交时 18:00 总结后问一次，也可以私信「部署」。

## 查到的事实
- pathfinder-web / career-takes-web：dev 和 staging 都从 `release/new-years-sale`（= `FIX_BASE_<REPO>`）打 tag：`dev-ct-vYYYY-MM-DD`、`staging-ct-vYYYY-MM-DD[a-z]`（同一天再发加字母；同一个提交可以重复打 tag 重新部署）。career-jobs-web 用 `dev-cj-v` / `staging-cj-v`。
- CircleCI 在 tag 指向的提交上写 commit status（`ci/circleci: build-staging-ct` 等），`target_url` 指向 job；失败日志要 `CIRCLECI_TOKEN`（v1.1 API 的 job steps → output_url）。
- 网址：dev `https://dev.careertakes.ai`，staging `https://staging.careertakes.ai`；career-takes-web 在 `/`、`/pricing`，pathfinder-web 在 `/career/`。
- pathfinder-web CLAUDE.md：没有明确指令不 push / merge / tag —— 机器人只在你点了部署卡按钮后才打 tag。
- 旧日报：`career/.claude/scripts/devlog-cron.sh`（launchd `com.careertakes.devlog`，18:00 跑 `/devlog`，写 `devlog/<date>.md` 并私信草稿）。最近的日报是英文，标题 **Done / In progress / Review / collaboration**。

## 日报（Task 1）
- 18:00（和晚间总结同一个 tick）收集：今天的自动驾驶记录、你在三个仓库的提交（`git log --all --since today --author <email>`，只读）、你今天动过的 PR（`gh search prs --author=@me --updated`）、你今天更新过的 Jira。
- 分析模型起草（不给工具），格式照最近两篇 `devlog/*.md`；写到 `devlog/<date>.md`。
- 私信草稿卡：🕡 18:30 定时发 · 📤 立即发 · ✏️ 改了再发（弹框）· ✅ 我自己发了 · 🗃 留着 · 🗑 不要。定时发用 `chat.scheduleMessage`；点的时候已经过了 18:30 → 提示「时间过了」，改成立即发 / 不发。频道 `DEVLOG_CHANNEL`（默认 `dev-log-sunny`，按名字找 id）。
- 私信 `日报` 立即起草一份。

## 部署（Task 2）
- `deployStatus()`：各仓库 release 分支头（`git ls-remote`）对比最新 dev / staging tag（`matching-refs` + compare），列出没部署的提交和里面的 Jira 号。
- 部署卡：🚀 dev + staging · 🧪 只发 dev · 不发。18:00 总结后有未部署提交时问一次（同一个分支头只问一次）；私信 `部署` 随时问。
- 预检（detached worktree，分支头）：typecheck 错误数不比上次部署多（第一次只记录）、ESLint 只看这次改动的文件、两个仓库的 `src/constant/campaigns.ts` 一致、目标分支上有没合并的 PR → 有问题发卡片问你继续 / 停止。
- 打 tag：`git push origin <sha>:refs/tags/<name>`（不在主仓库建本地 tag）；名字 `nextTagName`。
- 等 CircleCI：每分钟查 tag 提交的 commit status，最多 30 分钟。
- 冒烟：打 tag 前记下页面引用的 JS 文件名；部署后等它变了（最多 10 分钟）、页面 200。
- 成功：结果卡；staging 成功后列出这次带上的、还在 STG 之前的 B2C 单，按钮「批量改 In STG」。只发 dev 时结果卡上有「⬆️ 推到 staging」。
- 失败：读 CircleCI 失败步骤的日志（有 token 时），分析模型解释原因 → 失败卡：🔁 重试（重跑 job）· 🛑 停止。
