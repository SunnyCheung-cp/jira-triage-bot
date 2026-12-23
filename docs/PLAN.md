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

## 8. Dashboard（D1–D3）

> 状态：计划，待确认后再动手（2026-12-23）
> 已定：只给我自己用（本机 localhost）· 需求以 release 文档为准，可以另外追加 · D1 只读 · 本地 SQLite（`node:sqlite`，Node 24）

### 8.1 要解决什么

Slack 适合"有事打断我"，但看不到全局。dashboard 负责"我主动来看"：当前 release 的 Jira 情况、修改记录、devlog、已确认 / 待确认的需求，并且**按 ticket 串起来**。Slack 推送保持不变，两边互相加跳转链接。

### 8.2 架构

```
bot 进程（同一个 launchd 进程）
├── 现有：poll / 分析 / 修复 / Slack …（不改）
└── src/dashboard/
    ├── server.ts   node:http，只监听 127.0.0.1:DASHBOARD_PORT，只有 GET（D1）
    ├── db.ts       node:sqlite → data/dashboard.db，建表 + schema_version
    ├── ingest/*.ts 纯函数解析 + 写库：jira / releaseDoc / worklog / devlog / prs / state
    └── api.ts      /api/release /api/issues/:key /api/search …（JSON）
web/                独立 package.json（Vite + React + TS），build → web/dist，由 server.ts 托管
```

- 默认关闭：`DASHBOARD=false`。关闭时 bot 的行为和现在完全一样。
- `index.ts` 只加一处调用：`startDashboard({ store, jira, workspaceDir, … })`。设置都通过参数传入，不 import `config.ts`，可以单测。
- `state.json` 通过内存里的 `Store` 对象读取，**dashboard 从不写它**。`store.ts` 不改。
- 前端依赖放在 `web/` 自己的 package.json 里，bot 的 `dependencies` 不增加。

### 8.3 存储：SQLite 是可重建的索引

| 表 | 来源（事实来源不变） | 说明 |
|---|---|---|
| `issues` | Jira `search(effectiveScope(...))` | 当前 release 子任务的最新快照 |
| `issue_events` | 快照对比（状态 / 经办人变化）+ `getChangelog` 补历史 | 用来画 release 进度，Jira 不会直接给 |
| `requirements` | `docs/releases/<release>.md` 的 Behaviour / Decisions / Open questions | `source = doc \| added`；重建时只删 `doc` 行 |
| `qa_cases` | 同一份文档的 `## QA cases`，复用 `qa/cases.ts` 的 `parseQaDoc` | |
| `worklog` | `docs/worklog/*.md`，按 `## 日期 · KEY · 标题` 切分 | repo / branch / sha / tags / logic-lives-in |
| `devlog` | `devlog/*.md` + `state.devlogs` 的状态 | 记录每天提到的 KEY |
| `prs` | `gh pr list --state all --search <KEY>`（只读，缓存 1 小时） | 按标题里的 KEY 匹配 |
| `docs_fts` | 以上所有文本 | FTS5 全文搜索（中英文都要能搜） |
| `meta` | — | `schema_version`、各来源最后同步时间 |

- 删掉 `data/dashboard.db` 后能完整重建，**只有 `requirements.source = added` 的行例外**：D2 起，每次追加都同时写到 release 文档末尾的 `## Decisions (added)` 一节，所以也能 grep 到，库丢了也能恢复。
- 同步时机：启动时一次；每次轮询结束后同步 Jira；md 文件按 mtime 每 60 秒检查一次，变了才重新解析。
- 解析器遇到认不出的格式时，保存原文并在页面上标"未解析"，不能静默丢内容。

### 8.4 页面

1. **Release 看板**（首页）：按 `STATUS_ORDER` 分列；每张卡片显示 AI 分析摘要（`state.issues[KEY].triage`）、决定、fix 状态、QA 通过数、PR 数；顶部是进度曲线和上线日期倒计时。
2. **Ticket 全景页** `/issue/:key`：Jira 状态和最近活动 · 相关需求和 QA 用例 · worklog 条目（`file:line`）· PR · 提到它的 devlog 日期 · AI 报告（`data/reports/`）· Slack 线程 permalink。
3. **需求页**：已确认（Decisions + added）/ 待确认（Open questions，按"挂了几天"排序）。
4. **修改记录**：worklog 时间线，可以按 KEY / repo / 标签筛选。
5. **Devlog**：日历，点日期看全文。
6. **用量**：`usageDaily` 的趋势（按 kind / model）。
7. **全局搜索**：FTS5。

### 8.5 安全

- 只监听 `127.0.0.1`；D1 只有 GET，任何非 GET 请求返回 405。
- API 不返回 `.env`、token 和 `CHECK_ENV_KEYS`；读文件只经过 `Workspace.resolve()`（沿用 agent 的路径检查和密钥文件黑名单）。
- `gh` 只用 `pr list` / `pr view`，通过 `execFile` 传参数数组，不经过 shell。
- D3 加写操作前再定：本地 token + Origin 检查防 CSRF；所有动作调用现有函数（`queueManualFix`、`createDraft` …），并更新 CLAUDE.md 里"什么情况下会写 Jira"那张清单。

### 8.6 Node 24（只给 bot 用）

- `brew install node@24`。它是 keg-only，**不影响全局的 `/opt/homebrew/bin/node`（v23.4）**，其他仓库照旧。
- 在 `scripts/start.sh` 的 PATH 最前面加上 `/opt/homebrew/opt/node@24/bin`，`package.json` 的 `engines` 改为 `>=24`。
- 切换前用 Node 24 跑 `npm run typecheck` 和 `npm test`，并手动跑一次 `npm start` 冒烟（undici 仍然是 ^7，CLAUDE.md 的规定不变）。
- 验证 `node:sqlite` 和 FTS5 可用：建一张 fts5 表，查询中文。

### 8.7 现有行为风险

| 风险 | 怎么防 |
|---|---|
| `index.ts`（109KB，现在有未提交的改动）被改乱 | 只加一行 `startDashboard` 调用，并且放在 `DASHBOARD` 开关后面；先让你提交或处理好现在的改动 |
| 同步 Jira 让轮询变慢，或撞上频率限制 | 同步在轮询之后、在串行队列之外异步执行；复用同一次 `search` 的结果，不额外请求 |
| Node 升级弄坏 bot | 8.6 的步骤；有问题就把 `start.sh` 的 PATH 改回去 |
| 端口冲突 | 端口用 `DASHBOARD_PORT` 配置，被占用时打日志并跳过，bot 照常运行 |
| 解析 release 文档出错 | 纯函数 + 用真实文档的片段当测试数据 |

### 8.8 里程碑

| # | 内容 | 验收标准 |
|---|---|---|
| D0 | Node 24 + `node:sqlite` / FTS5 验证 + `DASHBOARD` 开关 | 在 Node 24 下 typecheck 和测试全过，launchd 重启后 bot 正常；`DASHBOARD=false` 时行为不变 |
| D1 | 只读：同步 + 看板 + ticket 全景页 + 搜索 | B2C-4971 的子任务数、状态和 Jira 一致；每个 ticket 能看到它的 QA 用例、worklog 条目、PR 和 devlog 日期；搜 "countdown" 和 "倒计时" 都有结果；删库后重启能恢复 |
| D2 | 需求页 + 追加决策（只写本地库和 release 文档，不写 Jira）+ 修改记录 / devlog / 用量页 | 追加的决策同时出现在页面和 `## Decisions (added)`；删库后能从文档恢复 |
| D3 | 操作：分析 / 修复 / 回复草稿，全部走现有函数 | 和 Slack 按钮是同一条路径；CSRF 测试通过；CLAUDE.md 已更新 |

测试：解析器、快照对比和 API 都用 `node:test` 写，Jira 用 `FakeJira`；`npm run typecheck` 和 `npm test` 必须通过。

### 8.9 已定（2026-12-23）

- 端口 `4317`（`DASHBOARD_PORT`，默认值）。
- 前端：Vite + React + TS，放在 `web/`。
- 原来未提交的改动已经分 3 次提交（`45bb34e`、`381eddd`、`d6511f1`），D0 可以开始。

### 8.10 进度与交接（2026-12-23，换到 Claude Desktop 前）

**D0 状态：代码完成并已提交（2026-12-23，在 Node 23.4 上验证），Node 24 还没装好。**

已完成（`jira-triage-bot` 的 `main` 上，已提交）：

| 文件 | 内容 |
|---|---|
| `src/dashboard/db.ts` | `openDb(file)`：建目录、WAL、`meta` 表写 `schema_version`（`SCHEMA_VERSION = 1`）；`hasFts5(db)` 检测 FTS5 |
| `src/dashboard/server.ts` | `startDashboard({ port, dbFile })`：只监听 `127.0.0.1`；只有 `GET /api/health`（`{ ok, schemaVersion, fts5, node }`）；非 GET/HEAD → 405；Host 不是 `127.0.0.1:<port>` / `localhost:<port>` → 421（防 DNS rebinding）；端口被占用 → 打日志、返回 `undefined`，bot 照常运行 |
| `test/dashboard.test.ts` | 6 个测试；FTS5 + trigram 中文搜索那条在没有 FTS5 时自动 skip |
| `src/config.ts` | `DASHBOARD: boolean(false)`、`DASHBOARD_PORT`（默认 4317） |
| `src/index.ts` | +3 行：import；`main()` 末尾 `if (config.DASHBOARD) dashboard = await startDashboard(...)`；`shutdown` 里 `dashboard?.close()` |
| `.env.example` | `DASHBOARD` / `DASHBOARD_PORT` 说明 |
| `README.md` | 进度清单加 D0–D3 |

已验证（Node 23.4）：`npm run typecheck` 通过；`test/dashboard.test.ts` 5 pass / 1 skip（FTS5，预期）。全量 `npm test`（Node 23.4）：444 个，443 pass / 1 skip（FTS5）/ 0 fail。

**更新（2026-12-23）：** brew 没装上 `node@24`，改用官方 tar 包 → `~/.local/node24`（v24.24.0）。步骤 1–3 已完成：
FTS5 trigram 中英文都命中；Node 24 下 typecheck 通过，`npm test` 444 pass / 0 fail / 0 skip（dashboard 6 pass）；
`start.sh` / `package.json` 已改为 `$HOME/.local/node24/bin`。下面的 `/opt/homebrew/opt/node@24/bin` 都换成这个路径。剩步骤 4–5。

**未完成（按顺序做）：**

1. **装好 Node 24。** `brew install node@24` 在 2026-12-23 发起，Homebrew 正在从源码编译依赖（cmake），非常慢。先 `ls /opt/homebrew/opt/node@24/bin/node` 看装好没有。
   - 还没好或失败：改用 nodejs.org 官方的 macOS arm64 tar 包，解压到 `~/.local/node24`（不进全局 PATH），下面的路径相应替换。
   - 不要 `brew upgrade node`：全局的 `/opt/homebrew/bin/node`（v23.4）是其他仓库共用的。
2. **在 Node 24 下验证：**
   `PATH=/opt/homebrew/opt/node@24/bin:$PATH npm run typecheck && PATH=/opt/homebrew/opt/node@24/bin:$PATH npm test`
   全量通过；`dashboard.test.ts` 的 FTS5 测试必须是 **pass 而不是 skip**（trigram 搜得到"倒计时"和"countdown"）。
   如果 trigram 分词不可用，在 D1 前重新决定中文搜索方案。
3. **让 bot 跑在 Node 24 上：**
   - `scripts/start.sh` 的 `export PATH=` 最前面加 `/opt/homebrew/opt/node@24/bin:`
   - `package.json`：`engines.node` 改为 `>=24`；`dev` / `start` / `test` 命令前加同样的 PATH（`typecheck` 不需要）
4. **重启并冒烟：**
   - `launchctl kickstart -k gui/$(id -u)/com.sunny.jira-triage-bot`，看 `data/logs/bot.log` 和 Slack 私信里的"已上线"
   - `.env` 加 `DASHBOARD=true` 再重启，`curl -s http://127.0.0.1:4317/api/health` → `fts5: true`、`node: v24.x`
   - `curl -s -H 'Host: evil.example:4317' http://127.0.0.1:4317/api/health` → 421
   - `DASHBOARD=false` 时日志里没有 dashboard、4317 端口没被占用（`lsof -i :4317`）
5. **记录并提交：** 把 `docs/worklog/other-2026-12.md` 里 D0 那条的 "Verified" 补全；步骤 3 的 `start.sh` / `package.json` 改动单独提交，如 `chore: run the bot on node 24`（不加 Co-Authored-By）。README 勾上 D0。

**然后是 D1**（见 8.3 / 8.4 / 8.8）：建 8.3 的表 → `ingest/*` 纯函数解析（release 文档复用 `qa/cases.ts` `parseQaDoc` 和 `qa/doc.ts` `findQaDoc`；Jira 复用 `effectiveScope` + `JiraClient.search`，挂在 watcher 的 `onPolled` 之后、队列之外）→ `api.ts` → `web/`（Vite + React + TS，独立 package.json，build 到 `web/dist`，由 server.ts 托管）。D1 开工前先给出文件清单和表结构，确认后再写。
