# Jira 分诊 Slack 机器人：架构与开发计划

> 状态：草案，待确认后再动手写代码
> 已定的前提：跑在我的 Mac 上 · 只给我自己用 · 模型走公司 AWS Bedrock
> 2026-12-08 变更：没有 B2C 项目管理员权限、建不了 Automation 规则 → **先用每 5 分钟轮询**，webhook 代码保留（`TRIGGER_MODE=webhook`）；状态存储用 JSON 文件代替 SQLite（单用户、零依赖）
> M3 变更：不用 Claude Agent SDK，改为自写精简 Agent 循环 + Bedrock Converse API（API Key 鉴权）。依赖更少、工具和安全边界全在自己代码里、可用模拟模型测试、以后换模型只换 `src/llm/`

## 1. 要做成什么样

1. Jira 上分配给我的任务一有更新，Webhook 就推到我 Mac 上的机器人。
2. 机器人只读分析代码，写出原因、修复方案、影响范围和建议，发到我的 Slack 私信。
3. 私信里有三个按钮：**修复 / 暂缓 / 回复**（2026-12-08 起「关闭」改为「回复」：生成英文评论草稿，确认后发到 Jira）。
4. 点"修复"后（或 `AUTO_FIX=true` 且满足门槛时自动），机器人在 worktree 里建 `fix/<KEY>-*` 分支、改代码、跑 typecheck 和 ESLint，通过后 push 这个新分支、开 PR，在 Jira 发一条带 PR 链接的评论（状态是待办类别时改到 In Progress），并把 PR 链接、diff 摘要和检查结果回贴到同一个消息线程里（2026-12-08 起，见 decisions.md #11）。
5. 每天 10:00 发一份汇总，列出所有还没处理的任务。

## 2. 架构

```
Jira Cloud ──(Automation: Send web request)──▶ ngrok 固定域名 ──▶ Mac:3000 /jira/webhook
                                                                    │
                                     ┌──────────────────────────────┘
                                     ▼
                     ┌──────────── triage-bot (Node 20 + TypeScript) ────────────┐
                     │  webhook 接收 → 校验密钥 → 去重 → 任务队列（串行执行）      │
                     │  Jira REST：取任务详情和评论                                │
                     │  自写 Agent 循环 + Bedrock Converse（API Key）             │
                     │    ├─ 分析 Agent：只读（Read/Grep/Glob/git log）            │
                     │    └─ 修复 Agent：可编辑 + 受限 Bash（禁 push/reset 等）     │
                     │  状态：SQLite（任务、报告、决定、Slack 消息 ts）             │
                     │  进程内每分钟检查：工作日 10:00 汇总；启动时补抓漏掉的更新    │
                     └───────────────┬────────────────────────────────────────────┘
                                     │ Slack Socket Mode（不需要公网地址）
                                     ▼
                         Slack 私信：报告 + [修复][暂缓][回复] 按钮
```

### 关键选型

| 部分 | 选择 | 理由 |
|---|---|---|
| 语言 | TypeScript / Node 20 | 你本身做前端，好维护 |
| Slack | `@slack/bolt` + Socket Mode | Slack 这一侧不需要公网 URL；按钮回调走 WebSocket |
| Jira 触发 | Jira Automation 规则"Send web request" | 项目管理员就能配，不需要 Jira 系统管理员；可以用 JQL 过滤 assignee |
| 公网入口 | ngrok 免费固定域名（备选 Cloudflare Tunnel） | Mac 没有公网 IP，只把 `/jira/webhook` 这一个路径暴露出去 |
| Agent | 自写循环（`src/agent/`）+ Bedrock Converse | 工具和安全边界全在自己代码里、可测试；工作区 `CLAUDE.md` 注入 system 提示词（原计划用 Claude Agent SDK，M3 时改掉） |
| 模型 | Bedrock（`CLAUDE_CODE_USE_BEDROCK=1` + AWS profile） | 走公司账号；分析和修复用的模型可以分开配置 |
| 存储 | SQLite（`better-sqlite3`） | 单用户、零运维；替代现在的 `state.json` |
| 常驻 | launchd plist（参照 `.claude/scripts/com.careertakes.devlog.plist`） | 开机自动启动，崩溃后自动拉起 |

## 3. 流程细节

**Webhook → 分析**
1. 校验请求头里的 `X-Triage-Secret`，不对就返回 401。
2. 用 `issueKey + updated` 去重。只改了 sprint 或标签这类小字段时，只更新记录，不重新分析。
3. 把任务放进队列，同一时间只跑一个 Agent，避免多个任务同时改同一个仓库。
4. 分析 Agent 的权限：只允许 `Read/Grep/Glob`，以及白名单里的 Bash 命令（`git status/log/diff/blame`）。提示词沿用现有的 `/ticket` 流程，即收集信息、分析，然后停下等待。
5. 输出分两份：Slack 里发 Block Kit 摘要（标题、建议、工作量、风险，再加三个按钮）；完整报告写入 `jira-triage/reports/`，消息里附上路径。

**点"修复" / 自动修复**（设计见 `docs/superpowers/specs/2026-12-08-m4-auto-fix-design.md`，决定见 [decisions.md #11](decisions.md)）
1. 分析完先算门槛：建议 fix、置信度高、工作量 S、风险低、单仓库且在检查表里、主仓库本地分支等于基础分支、没有进行中 / 已开 PR / 失败的修复记录。全满足且 `AUTO_FIX=true`（默认 false）时卡片不显示按钮，直接在同一个队列任务里开始修；否则卡片按钮上方写出原因，可以手动点「修复」（只响应我自己的 Slack user ID）。
2. 基础分支按仓库配：`FIX_BASE_<REPO>`，没配用 `origin/HEAD`。在 `data/worktrees/<KEY>/<repo>` 从基础分支建 `fix/<KEY>-<简述>`，主仓库的分支和未提交改动都不动。
3. 先跑一遍基线 typecheck；修复 Agent 只有只读工具和 `edit_file` / `write_file` / `run_checks`，不能改锁文件、`.env`、`node_modules`、`.git`、lint / tsconfig / package.json / husky 配置、`.circleci/` / `.github/` / `netlify.toml`、以 `-` 开头的路径（提交前按同一规则再查改动文件），不能 push、跑 git 写命令或 `gh`、改 Jira。
4. 机器人检查：typecheck 只看新增错误 + 改动文件的 ESLint；不过就带着结果让 Agent 重试一次，还不过就停下，在线程里说停在哪一步、worktree 留在哪。
5. 通过后由机器人代码 commit（`fix: <subject> [KEY]`）、只 push 本次新建的分支、`gh pr create`，然后在 Jira 发一条带 PR 链接的英文评论，状态类别是 new 时改到 In Progress。线程里回贴 PR 链接、diff 统计和检查结果，最后删掉 worktree。

**暂缓**：只记在本地。**回复**：见 `docs/superpowers/specs/2026-12-08-reply-button-design.md`。之后任务有新的有效更新时，重新分析并再次提醒我。

**Mac 睡眠或关机**：Webhook 推送会丢。机器人每次启动时，用 JQL `updated >= 上次在线时间` 补抓一遍。

## 4. 里程碑

| # | 内容 | 验收标准 |
|---|---|---|
| M0 | 准备工作（需要你来做，见第 5 节） | 所有凭证拿到，填进 `.env` |
| M1 ✅（代码完成，待 Slack 审批后实测） | 项目骨架 + Slack 私信 + 按钮往返 | 我点按钮后，机器人在线程里回复 |
| M2 ✅ | 轮询（预留 webhook）+ Jira REST + 有效变化判断 + 去重 + 启动补抓 | 别人评论你的任务，5 分钟内收到提醒；自己的改动不提醒 |
| M3 ✅（代码完成，待实测） | 分析 Agent（只读）+ Slack 报告 | 拿一个真实任务跑出报告，并且引用了具体的文件和行号 |
| M4 ✅（代码完成，待实测） | 修复流程（worktree → 检查 → PR → Jira 评论）+ 自动修复门槛 | 手动点修复跑通一次：开出 PR、Jira 有评论、状态正确；`AUTO_FIX=true` 后满足门槛的任务自动跑 |
| M5 ✅（代码完成，待实测） | 工作日 10:00 汇总（睡眠后补发）+ launchd 常驻 + 停用旧的定时任务 `jira-triage-daily` | 重启 Mac 后机器人自动在线；10:00 收到汇总 |
| M6 ✅（代码完成，待实测） | 加固：每日美元预算（$100，80% / 100% 提醒）、崩溃私信、日志轮转、检查命令最小环境变量 | 故意让 Bedrock 报错，能收到提醒 |

## 5. 需要你准备的东西

1. **Slack App**：在 api.slack.com 创建应用，开启 Socket Mode，加上 scopes `chat:write`、`im:write`。公司的 workspace 可能需要管理员批准安装。拿到 `xoxb-`（Bot Token）和 `xapp-`（App Token）两个 token。
2. **Jira API Token**：在 id.atlassian.com 上生成，配合你的邮箱，用来读取任务。
3. **Jira Automation 规则**：触发条件选"Issue updated / created"，加上条件 `assignee = 我`，动作选"Send web request"指向 ngrok 地址，请求头带上密钥。需要项目管理员权限，没有的话找管理员帮忙配。
4. **AWS Bedrock**：一个能调用 Claude 模型的 AWS profile，还要确认 region 和具体的模型 ID。
5. **ngrok 账号**：免费账号就能领一个固定域名。

## 6. 风险

- **公司政策**：要确认公司允许把代码片段发给 Bedrock，以及允许在 Slack 里接入自建的机器人。
- **成本**：每次分析都会消耗 Bedrock 的 token。会设置单次预算上限，并且在汇总里显示消耗。
- **可用性**：Mac 关机时 Webhook 会丢，靠启动时补抓兜底。如果以后需要 24 小时在线，再迁到服务器上，代码不用改，只需要换运行环境。
- **安全**：所有 token 都放在 `.env` 里，不进 git。公网只暴露 Webhook 这一个路径，并且要求带密钥。

## 7. 待确认

- ~~代码放哪~~ → 已定：独立仓库 `github.com/SunnyCheung-cp/jira-triage-bot`，本地在 `career/jira-triage-bot/`
- 每次 Jira 更新都推送，还是只在新评论、描述或优先级变化时才推送？目前的计划是后者。
- 分析用 Sonnet 级别的模型（便宜、快），修复用 Opus 级别的模型，这样行吗？
