# jira-triage-bot

Jira 分诊 Slack 机器人：Jira 任务更新 → AI 分析原因 / 修复方案 / 影响 → Slack 私信里点 **修复 / 暂缓 / 回复** → 选修复（或满足门槛时自动）在 worktree 里改代码、检查通过后开 PR 并回 Jira；选回复生成英文 Jira 评论草稿，确认后发到 Jira。

架构与里程碑见 [`docs/PLAN.md`](docs/PLAN.md)。

## 当前进度

- [x] **M1** 项目骨架 + Slack 私信 + 按钮往返
- [x] **M2** Jira 轮询（预留 webhook）+ 有效变化判断 + 去重 + 启动补抓
- [x] **M3** AI 分析（Bedrock Sonnet，只读工具）→ 分诊卡片 + 完整报告
- [ ] M4 修复流程 → PR + Jira 评论；满足门槛时自动修（代码完成，待实测）
- [ ] M5 工作日 10:00 汇总 + launchd 常驻（代码完成，待实测）
- [ ] M6 加固：每日预算 + 崩溃提醒 + 日志轮转（代码完成，待实测）
- [ ] D0 Dashboard 基础：Node 24 + 本地 SQLite + `DASHBOARD` 开关（见 PLAN.md 第 8 节）
- [ ] D1 Dashboard 只读：release 看板 + ticket 全景页 + 搜索
- [ ] D2 需求页 + 追加决策 + 修改记录 / devlog / 用量
- [ ] D3 Dashboard 操作（复用 Slack 按钮的同一套函数）

## M1 上手

### 1. 创建 Slack App

1. 打开 <https://api.slack.com/apps> → **Create New App** → **From a manifest** → 选公司 workspace → 粘贴 [`slack-app-manifest.yml`](slack-app-manifest.yml)。
2. **Basic Information → App-Level Tokens** → Generate，scope 选 `connections:write` → 得到 `xapp-...`。
3. **Install App** → Install to Workspace（公司可能需要管理员批准）→ 得到 `xoxb-...`。
4. **Basic Information → Display Information → App icon** 上传 `assets/avatar-1024.png`。
5. Slack 里点自己头像 → 个人资料 → **⋮** → 复制成员 ID（`U...`）。

### 2. 配置并运行

```bash
npm install
cp .env.example .env    # 填 SLACK_BOT_TOKEN / SLACK_APP_TOKEN / SLACK_OWNER_USER_ID
npm run dev             # 启动；私信里会收到"🟢 Sunny-Sherlock 已上线"
```

另开一个终端：

```bash
npm run demo            # 发一张示例分诊卡片
```

### 3. M1 验收

- [ ] 私信收到"已上线"
- [ ] 私信发 `ping` → 回复 `pong`
- [ ] 示例卡片点 **暂缓** → 按钮变成"✅ 你选择了 暂缓"，线程里有回执
- [ ] 点 **修复** → 先弹确认框，确认后线程里有回执
- [ ] （可选）让同事点按钮 → 只有他自己看到"只有主人可以做决定"

## M2 上手：接入 Jira

1. 在 <https://id.atlassian.com/manage-profile/security/api-tokens> 创建 API token（选不带 scopes 的经典版）。
2. `.env` 填 `JIRA_EMAIL`、`JIRA_API_TOKEN`（`JIRA_BASE_URL` 已预填 `https://askmo.atlassian.net`）。
3. `npm run dev`，私信会显示"每 5 分钟轮询一次"。第一次运行只记录现有任务作为**基线**，不会逐个提醒。
4. 之后别人对你的任务做了**有效变化**，私信会收到 🔔 提醒（M3 起换成完整分析卡片）。

**什么算有效变化：** 新评论/编辑评论、标题、描述、优先级、状态、经办人、附件、类型、解决结果、修复版本、关联任务，以及新分配给你的任务。Sprint、Rank、标签、工时等只更新记录不提醒；你自己的改动默认不提醒（`IGNORE_OWN_CHANGES=false` 可关闭）。

**私信指令：** `检查`（立即检查一次）、`检查 B2C-123`（检查指定任务）、`ping`。

**M2 验收：**

- [ ] 启动后私信显示轮询间隔，第一次出现"已记录 N 个进行中的任务作为基线"
- [ ] 请同事在你的某个任务下评论，5 分钟内（或发 `检查`）收到 🔔 提醒，内容带评论摘要
- [ ] 自己评论一条 → 不提醒
- [ ] 重启机器人 → 不会重复提醒已提醒过的变化

状态存在 `data/state.json`（已 git-ignore）。想重新建立基线：停掉机器人，删掉这个文件再启动。

**以后切到 webhook：** 管理员建好 Jira Automation 规则后，设 `TRIGGER_MODE=webhook` + `JIRA_WEBHOOK_SECRET`，配合 ngrok 即可；轮询自动降为每 30 分钟兜底一次。

## M3 上手：AI 分析

1. `.env` 填 `AWS_BEARER_TOKEN_BEDROCK`、`AWS_REGION`，模型 ID 先用 curl 测通（见 `.env.example`）。
2. `npm run dev`，上线消息会显示"AI 分析：claude-sonnet-…"。
3. 私信发 `分析 B2C-123`（换成你手上真实的任务号）→ 先出现"🔍 正在分析…"，完成后变成分诊卡片。

**卡片内容：** 问题现象、根本原因（带文件:行号和置信度）、修复方案、影响范围（含涉及仓库）、建议、待确认问题；底部是完整报告路径和用量（轮数、token、耗时）。完整报告在 `data/reports/YYYYMMDD-HHmm-KEY.md`。

**安全边界（写死在代码里，有测试）：**
- 只有只读工具：`list_dir`、`read_file`、`grep`、`find_files`、`git`（仅 status/log/diff/show/blame/branch 列出）
- 只能访问 `WORKSPACE_DIR` 里的文件；`../`、绝对路径、符号链接越界都会被拒绝
- 不能读 `.env*`、私钥、证书、`.npmrc`
- 命令不经过 shell（防注入）；git 禁止 `--output`、`-c`、`--exec` 等会写文件/执行程序的参数
- 单次分析最多 30 轮、累计输入 200 万 token（可在 `.env` 调）；system 和工具定义开了提示词缓存

**分析失败时：** 卡片退回成普通的 🔔 更新提醒，线程里写明原因，私信 `分析 KEY` 可重试。

**M3 验收：**

- [ ] `分析 <真实任务号>` 能出卡片，根本原因引用了真实存在的文件和行号
- [ ] 打开 `data/reports/` 里的报告，内容完整
- [ ] 点 **暂缓** → `data/state.json` 里该任务的 `decision` 变成 `defer`
- [ ] 点 **回复** → 线程里出现英文草稿（需要修复：Root cause / After the fix / QA suggestions；不需要修复：Why this doesn't need a fix）；**编辑** 能改、**换成另一种** 能重新生成
- [ ] 草稿点 **发送到 Jira** → Jira 上出现格式正确的评论；需要修复时状态变成 In Progress；草稿按钮换成“已发送到 Jira”
- [ ] 看一下卡片底部的 token 用量，评估成本是否可以接受

## M4 上手：修复 → PR

1. 本机 `gh auth status` 已登录，对目标仓库有 push 权限。
2. 需要时在 `.env` 配基础分支，例如 `FIX_BASE_PATHFINDER_WEB=release/new-years-sale`；没配用 `origin/HEAD`。
3. 自动驾驶开着（默认）时，由它判断哪些任务该修、再由自动修复门槛把关；门槛不过会发决策卡问你。`AUTO_FIX` 只在自动驾驶关闭时起作用（默认 `false`：卡片上只提示是否符合条件，要手动点 **修复**）。
4. 修复在 `data/worktrees/<KEY>/<repo>` 里做，主仓库的分支和未提交改动不受影响；PR 开好后 worktree 会删掉，失败时保留，线程里会写路径。

**安全边界：** 模型只能读代码和在 worktree 里改文件；不能改锁文件、`.env`、`node_modules`、`.git`、ESLint / tsconfig / package.json / lint-staged / husky 配置、CI / 部署配置（`.circleci/`、`.github/`、`netlify.toml`）和以 `-` 开头的路径；提交前机器人按同一套规则再查一遍所有改动文件，命中就不提交；不能 push、跑 git 写命令或 `gh`、改 Jira。commit、push（只推本次新建的 `fix/<KEY>-*` 分支）、开 PR、Jira 评论都由机器人代码做。

**M4 验收：**

- [ ] 找一个小 bug，卡片上点 **修复** → 线程里依次出现进度，最后是 ✅ 已开 PR、diff 统计和检查结果
- [ ] PR 标题是 `fix: <subject> [KEY]`，基础分支正确，commit 没有 Co-Authored-By
- [ ] Jira 上出现带 PR 链接的英文评论；任务原来是待办时状态变成 In Progress，已经在进行中则不动
- [ ] `data/worktrees/<KEY>` 已删除；主仓库的当前分支没变
- [ ] 不满足门槛的卡片在按钮上方写出原因（例如"工作量是 M，不是 S"）
- [ ] `AUTO_FIX=true` 重启后，满足门槛的任务卡片显示"🤖 符合自动修复条件，正在修复…"且没有按钮，自动跑完同样的流程
- [ ] 检查不通过时（可以挑一个会引入类型错误的任务）：线程里写明停在「检查」、重试一次后仍未通过的错误和 worktree 位置；私信「分析 KEY」出新卡片后再点修复，会先清理旧 worktree
- [ ] 修复中途重启机器人：上线消息提示上次修复中断，记录变成失败

## M5 上手：每日汇总 + 开机自启

**每日汇总：** 机器人每分钟检查一次，工作日（周一到周五）上海时间 10:00 之后、当天还没发过就私信一份汇总：🔔 等你决定 / 🛠 PR 等你合并 / ❌ 修复失败 / ⏸ 暂缓中，末尾是自上次汇总以来的分析、修复、草稿次数和 token 用量。Mac 睡眠错过 10:00 的话，醒来后补发，一天只发一次。私信 `汇总` 可以随时手动发一次（不算当天的自动汇总，也不清零用量）。发之前会查一次 Jira，去掉已关闭的任务；查询失败时照发并标注。

**开机自启（launchd）：** 文件在 `scripts/`，需要你自己安装：

```bash
cp scripts/com.sunny.jira-triage-bot.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sunny.jira-triage-bot.plist
# 重启：launchctl kickstart -k gui/$(id -u)/com.sunny.jira-triage-bot
# 卸载：launchctl bootout gui/$(id -u)/com.sunny.jira-triage-bot && rm ~/Library/LaunchAgents/com.sunny.jira-triage-bot.plist
tail -f data/logs/bot.log
```

- 登录后自动启动；崩溃后 30 秒内重启。正常退出（`launchctl bootout`、普通 `kill` 发的 SIGTERM）不会重启。
- 由 launchd 启动时**只读 `.env`**，终端里 `export` 的变量不生效；`scripts/start.sh` 会设好 PATH（`node`、`npx`、`git`、`gh`）。
- 装了 launchd 之后不要再另开 `npm start`，否则会有两个机器人同时连 Slack。

**停用旧的定时任务：** 在 Claude 桌面应用里打开定时任务列表，找到 `jira-triage-daily`，关闭或删除它（机器人的每日汇总已经替代了它）。

**M5 验收：**

- [ ] 安装 plist 后不手动启动，私信里收到上线消息；`launchctl print gui/$(id -u)/com.sunny.jira-triage-bot` 显示 running
- [ ] 重启 Mac、登录后机器人自动上线
- [ ] 工作日 10:00 左右收到汇总；Mac 睡过 10:00 的话，醒来后一分钟内收到，同一天不再重复
- [ ] 私信 `汇总` 立即收到一份
- [ ] 模拟崩溃：`launchctl kill SIGKILL gui/$(id -u)/com.sunny.jira-triage-bot`，30 秒左右自动重启并发上线消息
- [ ] 桌面应用里的 `jira-triage-daily` 已停用

## M6 上手：预算和崩溃提醒

- **每日预算：** `DAILY_BUDGET_USD`（默认 100 美元，上海时间自然日，0 = 不限）。每次分析、修复、回复草稿跑完按用量计价（普通输入 / 缓存写入 / 缓存读取 / 输出分别算）。用到 80% 和 100% 各私信一次；超出后新的分析只发普通更新提醒、自动修复和「修复」按钮暂停，回复草稿照常，第二天 0 点自动恢复。私信 `预算` 查看今天花了多少；每日汇总末尾也有一行。
- **单价：** 内置的是 Anthropic 官方价（Sonnet 输入 $2 / 缓存写 $2.5 / 缓存读 $0.2 / 输出 $10，Opus $4 / $5 / $0.2 / $20，每百万 token）。Bedrock 单独定价，以 AWS 价格页为准，用 `MODEL_PRICES` 覆盖（格式见 `.env.example`）。认不出的模型按 Opus 价算。
- **崩溃提醒：** 进程遇到未捕获的错误时私信「💥 机器人崩溃：原因」，然后退出，由 launchd 在 30 秒内重启。
- **日志：** `data/logs/bot.log` 超过 10MB 时，下次启动改名为 `bot.log.1`（只留一份）。
- **安全：** `tsc` / `eslint` 只拿到 PATH、HOME、TMPDIR、LANG，看不到任何 token。

**M6 验收：**

- [ ] 私信 `预算` 能看到今天的花费和上限
- [ ] 临时把 `DAILY_BUDGET_USD` 设成 `0.01` 重启 → 下一次分析后收到 🛑 提醒；之后的更新只发普通提醒并说明预算用完；点「修复」提示暂停
- [ ] 故意让 Bedrock 报错（例如临时改错 `AWS_BEARER_TOKEN_BEDROCK`）→ 卡片线程里收到分析失败的原因
- [ ] `MODEL_PRICES` 写成非法 JSON → 启动时给出可读的配置错误

## 频道：帮你回复 @ 你的消息、回答同事的提问

把机器人拉进频道（频道里 `/invite @sunny-sherlock`）后：

- **有人 @ 你：** 机器人读这条消息和线程上下文（必要时查 Jira / 代码），私信你一张卡片——谁在哪个频道说了什么、它的理解、建议回复，按钮「📤 发到线程 / ✏️ 编辑 / 🙈 忽略」。发出去是机器人的身份，不加前缀。需要动手的（修复、Jira 评论、改状态）照常附确认按钮。也会进 12:00 / 18:00 总结。
- **有人 @ 机器人：** 机器人在线程里直接回答（任务状态、谁在做、有没有 PR、release 进度），**只读、不替你表态**，任何写操作都不做；同一线程最多主动回答 5 次。
- 指令和对话只在你和机器人的私信里生效，你在频道里说的话不会被当成指令。
- 看不到别人和你之间的私信（机器人不在里面），只能看到它被拉进去的频道。

**需要先更新 Slack App：** 把 `slack-app-manifest.yml` 粘到 api.slack.com 这个 App 的 *App Manifest* 里保存，然后 *Reinstall to Workspace*（新增了 `app_mentions:read`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`users:read` 和 `message.channels` / `message.groups` / `app_mention` 事件，公司 workspace 可能要管理员审批）。

## 模型

分析和修复各用一个模型，可以用 Bedrock 上的 Claude 或 DeepSeek。**可设置的值和价格见 [docs/models.md](docs/models.md)。** 私信 `模型` 查看当前设置，`模型 分析 deepseek-chat` 切换（立即生效），`模型 重置` 恢复 `.env` 默认。用 DeepSeek 要在 `.env` 里填 `DEEPSEEK_API_KEY`，并按官网价格填 `MODEL_PRICES` 的 `deepseek`。

## 自动驾驶

默认开（`AUTOPILOT=true`）。每个变化先由 AI 读懂（任务、评论、必要时读代码），再按规则处理：

- **直接回复**：问题答案明确、或确认是设计如此——按 jira-reply skill 写好，@ 提问的人，直接发到 Jira。
- **直接修复**：bug 原因和改法都清楚，且满足自动修复门槛——开 PR、回复 PR 链接、改 In Progress。
- **问你**：需求不清、方案取舍、跨仓库、风险高，或任何表态（承诺时间、改需求、关闭 / 不修、推给别人）——立即私信决策卡，每个"发回复"的选项都显示要发的原文，点了它就照做；旧卡片会标成已替换，点了也不执行。
- **代码层的硬规则（不看模型怎么说）：** 只在有人评论时自动回复；别人的任务只有 @ 了你才替你回复；同一任务每天最多自动回复 2 次；回复不超过 1200 字、不能带任务里没出现过的链接；出现"by Friday / will be done / close this / won't fix / assign to"这类表态字眼一律先问你；非 B2C 项目、把握不高、暂停时都问你。
- **知会**：不需要做事的只记录。已经在 In STG / QA PASSED / IN PROD 的任务算修好了：只是状态变化就记一笔，不调模型、不问你；有人评论（比如 QA 说还有问题）才照常判断。

**主动扫一遍：** 自动驾驶不只对新变化做反应。`监控 B2C-xxxx` 时、以及每个工作日 **9:30**，它会把当前 release 下**分配给你、还没到 STG、还没处理过**的子任务逐个过一遍（能修的修、要拿主意的发决策卡、没事的记知会），然后发一份小结；扫过且之后没变化的任务不会重复处理。私信 `扫一遍` 随时触发。

工作日 **12:00 / 18:00** 发总结：我回复了 / 我修了 / 等你决定 / 没做成 / 知会，每条带链接。私信 `总结` 随时发一份。

指令：`暂停自动`（只判断，回复和修复都先问你）· `恢复自动` · `实时提醒 开|关`（每个变化是否也即时提醒，默认关）。有人 @ 你仍然即时提醒。

## 轻提醒、看板和对话助手

- **轻提醒：** 任务有变化时私信一条短消息——谁、在哪个任务、说了什么（评论原文前 300 字 + 查看评论链接），下面是「🧠 分析 / 💬 回复 / ⏸ 暂缓」。同一任务后续的提醒续在它的线程里，根消息换成最新一条。只有新分配给你的任务才自动跑 AI 分析。
- **被 @：** 不在监控范围里的任务，有人在评论里 @ 你也会提醒一次（`JIRA_MENTION_JQL`，默认 `project = B2C`），任务不会因此加入监控。
- **release 看板：** `监控 B2C-xxxx` 后私信里有一条看板，按状态分组、你的任务在前、🔔 是有新动静你还没处理的（点了按钮或在线程里回复就清掉）。每次轮询扫到变化就原地更新；私信 `看板` 把它挪到最底部。
- **对话助手：** 私信里不是指令的话都交给助手，例如"这个 release 还有哪些是我的、没进 STG"、"B2C-5031 卡在哪"、"帮我回复 Prakhar …"。在线程里回复就是接着聊（带最近 20 条上下文）。助手只读；它提议的评论变成可编辑的草稿、改状态和修复变成确认按钮（「🛠 修复」会在独立 worktree 里改代码、跑检查、开 PR、回复 Jira），你点了才会执行。发 `帮助` 看所有指令。

## 回复的写法（skill）

「回复」草稿的语气和格式写在工作区的 `career/.claude/skills/jira-reply/SKILL.md`：第一人称、提到人用名字（不写 "the PM"）、结论直接说、不写假设性的后续。机器人每次生成草稿都会重新读这个文件，并带上任务最近的评论和作者；Claude Code 的 `/jira-comment` 也按它写。觉得哪里不对，直接改这个文件，不用改代码、不用重启。

## 监控 release 主任务

每个 release 有一个主任务（例如 `B2C-4971`）。私信 `监控 B2C-4971` 后，它下面没关闭的子任务不管分配给谁都会被监控：

- 设置时先把现有子任务记成基线，不会一下子推一堆提醒；之后有新变化（别人评论、改状态、新建子任务）会发分析卡片。
- 别人的任务只分析、不自动修（手动点「修复」不受影响）；每日汇总里别人的任务后面标出经办人。
- 同一时间只监控一个 release，换 release 时再发一次 `监控 B2C-xxxx`；`监控` 查看当前设置，`取消监控` 恢复成只监控分配给你的任务。设置存在 `data/state.json`，重启后保留。
- 别人的子任务更新也会触发分析，花费算进每日预算。

## 命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式（改代码自动重启） |
| `npm start` | 正常启动 |
| `npm run demo` | 发示例卡片 |
| `npm run typecheck` | 类型检查 |
| `npm test` | 单元测试（模拟 Jira 和模型，不需要任何 token） |
