# M4 自动修复 设计

> 日期：2026-12-08 · 状态：待确认（已过实现者检查）
> 范围：分析判断"该修"的任务，由机器人在独立 worktree 里改代码、跑检查、提交、push、开 PR，然后把 Jira 改成 In Progress 并发英文评论；手动点「修复」走同一条流程。
> 不在范围：M5（每日汇总、launchd 常驻）、M6（加固）、换模型接入。

## 为什么

少花时间看 Jira。能确定的小 bug 由机器人修好并开 PR，你只需要看 PR、决定合并和部署。

## 目标 / 非目标 / 反目标

- 目标：符合门槛的任务轮询后自动修到 PR；不符合的照旧发卡片，点「修复」也能修。
- 目标：修复过程不碰你正在用的工作目录、不碰别人的分支。
- 非目标：合并、部署、改 In Progress 以外的 Jira 状态。
- 反目标：检查没过也提交 / 推送；PR 合到错误的分支；Jira 显示"已修好"但其实没 PR；把你本地未提交的改动卷进去。

## 已定的决定（来自对话）

- 实现方式：方案 1——扩展项目自己的 Agent 循环（`src/agent/`），模型走现有 `LlmClient`，用 `FIX_MODEL`。
- 停在哪：commit → push 机器人自己建的 `fix/<KEY>-<简述>` 分支 → `gh pr create`。
- 基础分支：**按仓库配置**。`.env` 里 `FIX_BASE_<仓库名大写下划线>`（如 `FIX_BASE_PATHFINDER_WEB=release/new-years-sale`），没配就用仓库默认分支；PR 也合到这个分支。理由：团队的修复大多合进 `release/*`，QA 报的 bug 常在还没进 main 的代码里。
- Jira：开 PR 后自动发英文评论（Root cause / After the fix / QA suggestions + PR 链接），不需要你点确认；状态只在还处于 Backlog / Selected for Development（状态类别 `new`）时改成 **In Progress**，已经在 In Progress 或更后面就不动。
- 自动修复门槛：`recommendation = fix` 且根因置信度 `高`、工作量 `S`、风险 `低`。

## 我替你定的（可改）

- **只动一个仓库的任务才自动修**；跨仓库的发卡片，你点「修复」后每个仓库各开一个 PR，同一个 Jira 号，PR 描述互相链接。
- **总开关 `AUTO_FIX`，默认关**：先用「修复」按钮手动跑通几次再打开。关着时符合门槛的卡片上多一行"✅ 符合自动修复条件"。
- worktree 的 `node_modules` 链接到主仓库那份，不重新安装。
- 检查失败时保留 worktree 方便你看，成功开 PR 后删除 worktree（分支在远端）。
- **分析读的代码要和修复的基础分支一致**：自动修复额外要求该仓库本地当前分支 = 配置的基础分支；不一致时不自动修，卡片上写明"本地在 X，修复基础是 Y"。修复 Agent 自己在 worktree 里重新读代码，不依赖分析里的行号。
- **已经开过 PR 的任务**再次分析：不重修，卡片上显示"已有 PR <链接>"；点「修复」也只回这句话，不建新分支、不推已有分支。
- **上次失败的任务**：不自动重试；点「修复」时先删掉旧 worktree 和本地分支，再从头修。
- **和「回复」的关系**：自动评论记成该任务的 `replyDraft`（已发送），「回复」不会再重复发；如果你已经手动发过 fix 类回复，自动评论只发一句 `Pull request: <url>`；线程里有没发的草稿会被标成"已被替换"。

## 流程

```
分析完成 ─┬─ 不符合门槛 / AUTO_FIX 关 → 发卡片（修复 / 暂缓 / 回复）── 点「修复」─┐
          └─ 符合门槛且 AUTO_FIX 开 → 卡片（按钮置灰为"自动修复中"）───────────┤
                                                                              ▼
1. 准备：对每个涉及的仓库 git fetch；远端已有 fix/<KEY>-* 分支（不区分大小写）→ 停下，线程里说明
2. 建 worktree：data/worktrees/<KEY>/<repo>，从 origin/<基础分支> 建 fix/<KEY>-<slug>
3. 基线检查：在 worktree 里跑一次 typecheck，记下错误数（pathfinder-web 约 198）
4. 修复 Agent：工作区根 = data/worktrees/<KEY>/，工具见下；调用 submit_fix 结束
5. 检查：typecheck 错误数不能比基线多、不能有落在改动文件里的新错误；改动文件跑 ESLint 无 error
   └─ 不通过：把错误摘要回给 Agent 重试一次；还不通过 → 停下，不提交，线程里贴错误，保留 worktree
6. 提交：git add 改动文件 → commit "fix: <subject> [KEY]"（不加 Co-Authored-By）
7. push -u origin fix/<KEY>-<slug> → gh pr create --base <基础分支>，标题 "fix: <subject> [KEY]"
8. Jira：发评论（回复草稿的 fix 模版 + "Pull request: <url>"；已手动发过 fix 回复时只发链接）→ 状态类别是 `new` 时 transitionTo('In Progress')
9. Slack 线程：PR 链接、diff 统计、检查结果、Jira 结果；删除 worktree
```

每一步失败都在线程里说明停在哪一步、哪些已经做了（例如"PR 已开，但 Jira 评论失败"），不回滚已 push 的分支。

## 修复 Agent 的工具

工作区根是 `data/worktrees/<KEY>/`，所有路径仍走 `Workspace.resolve()`（含密钥文件拒绝）。

- 沿用只读工具：`list_dir`、`read_file`、`grep`、`find_files`、只读 `git`。
- `edit_file`：`{ path, old, new }` 精确替换，`old` 必须在文件里恰好出现一次。
- `write_file`：`{ path, content }` 新建或整体覆盖；不允许写 `.git/`、`node_modules/`、密钥文件、lock 文件。
- `run_checks`：无参数，对当前改动跑第 5 步的检查并返回摘要。
- 结束工具 `submit_fix`：`{ summary, commit_subject, slug, qa_notes }`。
- **没有** shell、没有 git 写命令；commit / push / PR / Jira 全在机器人代码里做，模型碰不到。

## 检查命令（按仓库）

| 仓库 | typecheck | lint |
|---|---|---|
| career-takes-web | `npx --no-install tsc -b` | `npx --no-install eslint <改动文件>` |
| career-jobs-web | `npx --no-install tsc --noEmit` | 同上 |
| pathfinder-web | `npx --no-install tsc -b`（比基线） | 同上 |

全部 `execFile`、带超时（typecheck 5 分钟、lint 2 分钟）。不认识的仓库不自动修。

## 数据 / 配置

- `TriageSummary` 增加结构化的 `confidence`（高/中/低）和 `affectedRepos: string[]`（目前混在文字里）。
- `state.json` 任务记录增加 `fix?: { status: 'running' | 'failed' | 'pr_opened'; branch?; prUrls?: string[]; worktree?; error?; at }`；同一任务 `running` 时不重复开始。
- `.env` / `config.ts` 新增：`AUTO_FIX`（默认 false）、`FIX_MAX_TURNS`（默认 40）、`FIX_MAX_INPUT_TOKENS`（默认 3,000,000）、`FIX_BASE_<REPO>`（可选，每个仓库一个）。
- 修复任务进现有串行队列，同一时间只跑一个 Agent。

## 规则改动

- 仓库 `CLAUDE.md`：安全约定改成"模型不能 push / 改 Jira；机器人代码只 push 自己建的 `fix/<KEY>-*` 分支、只对开了 PR 的任务发一条评论并改到 In Progress"。
- `docs/decisions.md` 新增一条（自动修复范围、门槛、取代 #9 的"点了修复才改代码"）。

## 测试

- 工具：`edit_file` 唯一匹配 / 多处匹配 / 不存在；`write_file` 拒绝 `.git/`、`node_modules/`、`.env`、lock 文件、工作区外路径（含符号链接）。
- 检查：基线 198 → 修后 198 通过、199 不通过、改动文件里有错不通过；ESLint 有 error 不通过。用假的命令执行器测试，不真跑 tsc。
- 流程：基础分支取配置 / 没配用默认分支；本地分支和基础分支不一致时不自动修；已有 PR 时不重修；失败后手动修会清掉旧 worktree；已手动发过回复时只发 PR 链接；状态已是 In Progress 或更后时不改。
- 流程：用临时 git 仓库当远端（`git init --bare`）、`ScriptedLlm`、`FakeJira`、假的 gh 执行器：成功路径（分支名、commit 信息、PR 参数、Jira 评论和状态）、检查失败不提交不 push、远端已有分支时停下、门槛判断四种组合、`AUTO_FIX` 关时不自动跑。

## 留给实现时决定

- slug 规则（模型给，代码再清洗成小写短横线、限长）。
- 线程消息的具体排版。
- 重试时给 Agent 的错误摘要截多长。
- `node_modules` 是链接时 `tsc -b` 的 build-info 文件放哪（避免和主仓库共用）。
