# 架构说明

Sunny-Sherlock 是一个只给自己用的 Slack 机器人。Jira 任务有更新时，它在本地读代码分析原因、修复方案和影响，再通过 Slack 私信发一张分诊卡片，由你决定**修复 / 暂缓 / 回复**。

- 运行位置：你的 Mac（以后可迁到服务器，代码不用改）
- 使用者：只有你（`SLACK_OWNER_USER_ID`）
- 代码规模：业务代码约 2,160 行，测试约 640 行（27 个测试）

## 1. 技术栈

| 层 | 技术 | 用途 |
|---|---|---|
| 语言 / 运行 | TypeScript（ESM，`NodeNext`）+ Node.js ≥ 20.18.1，`tsx` 直接运行 | 不需要构建 |
| Slack | `@slack/bolt` Socket Mode + Block Kit | 私信、交互卡片、按钮；Slack 这一侧不需要公网地址 |
| Jira | Jira Cloud REST API v3（Basic Auth + API Token） | `search/jql`、任务详情、评论、changelog |
| AI | 模型调用接口（目前是 Bedrock Converse）+ 自己写的 Agent 循环 | 模型调用只读工具读代码，最后用 `submit_triage` 提交结构化结论 |
| 配置 | `zod` + `dotenv` | 校验 `.env`，填错时报出具体是哪一项 |
| 日志 | `pino` | 结构化 JSON 日志 |
| 存储 | JSON 文件（`data/state.json`） | 任务记录、决定、Slack 消息位置 |
| 测试 | `node:test` + `FakeJira` + `ScriptedLlm` | 不需要任何真实 token |

运行时依赖只有 7 个：`@slack/bolt`、`@slack/types`、`dotenv`、`pino`、`undici`（固定在 7.x）、`zod`。Jira 和模型都直接用 `fetch` 调用，没有用 SDK。

## 2. 总体结构

```mermaid
flowchart LR
  subgraph Mac["你的 Mac"]
    W[JiraWatcher<br/>轮询 / 补抓 / 去重] --> Q[串行队列]
    Q --> A[分析 Agent<br/>只读工具]
    A --> R[(data/reports)]
    W <--> S[(data/state.json)]
    A --> B[Slack Bolt]
    B --> D[决定处理<br/>暂缓 / 回复 / 修复]
    D --> S
    A -. 读代码 .-> WS[[CareerTakes 工作区<br/>pathfinder-web 等]]
  end
  J[(Jira Cloud<br/>askmo.atlassian.net)] -- REST API --> W
  J -. 预留：Automation Webhook .-> W
  A -- HTTPS --> L[(模型 API)]
  B <-- Socket Mode WebSocket --> SL[(Slack)]
```

## 3. 工作流程

```mermaid
sequenceDiagram
  autonumber
  participant T as 定时器 / 「检查」指令
  participant W as JiraWatcher
  participant J as Jira
  participant A as 分析 Agent
  participant M as 模型
  participant S as Slack 私信
  participant U as 你

  T->>W: 每 5 分钟触发
  W->>J: JQL：分配给我、未完成、最近 N 分钟有更新
  J-->>W: 任务列表
  loop 每个 updated 有变化的任务
    W->>J: 详情 + 评论 + changelog
    W->>W: 判断是否有效变化（跳过自己的改动和小字段）
    alt 有效变化
      W->>S: 「🔍 正在分析…」
      W->>A: 分析这个任务
      loop 最多 30 轮
        A->>M: 对话 + 工具定义
        M-->>A: 调用 grep / read_file / git …
        A->>A: 在工作区里执行（只读）
      end
      M-->>A: submit_triage（结构化结论）
      A->>A: 保存完整报告到 data/reports/
      A->>S: 把占位消息换成分诊卡片
    end
    W->>W: 记录 updated（发送成功后才记）
  end
  U->>S: 点 修复 / 暂缓 / 回复
  S->>W: 记录决定（修复在 M4 实现）
```

### 什么算"有效变化"

| 会触发分析 | 只更新记录、不提醒 |
|---|---|
| 别人的新评论 / 编辑评论 | 你自己的任何改动（可用 `IGNORE_OWN_CHANGES=false` 关闭） |
| 标题、描述、优先级、状态、经办人 | Sprint、Rank、标签 |
| 附件、类型、解决结果、修复版本、关联任务 | 工时、Story Points 等其他字段 |
| 新分配给你的任务（别人分配的） | 你自己新建并分给自己的任务 |

### 兜底机制

- **首次运行只记录基线**：把现有任务都记下来，不会一下子发几十条提醒。
- **启动补抓**：按"上次轮询时间"计算回看窗口（最多 7 天），Mac 睡眠或关机期间漏掉的更新会补上。
- **失败重试**：Slack 发送失败时不记录 `updated`，下一轮会重试；连续 3 次连不上 Jira 时私信提醒你一次。
- **分析失败**：卡片退回成普通的 🔔 更新提醒，线程里写明原因，发 `分析 KEY` 可以重试。
- **串行执行**：同一时间只跑一个任务，同一个任务不会重复排队。

## 4. 代码结构

```
src/
├── index.ts            入口：串起 Slack / Jira / AI，注册私信指令和按钮处理
├── config.ts           .env 校验（zod）；jiraEnabled / llmEnabled 开关
├── logger.ts           pino
├── types.ts            Decision、TriageSummary（卡片数据）
├── store.ts            JSON 状态文件，写临时文件再 rename，保证原子写入
├── queue.ts            串行队列（同一个 key 不重复入队）
│
├── jira/
│   ├── types.ts        用到的 Jira 字段类型
│   ├── client.ts       REST：myself / search（nextPageToken 分页）/ issue / changelog
│   ├── adf.ts          Atlassian Document Format → 纯文本
│   ├── changes.ts      纯函数：判断什么算有效变化，并生成中文描述
│   ├── watcher.ts      轮询、基线、补抓；triggerPoll / triggerIssue / forceIssue
│   └── webhook.ts      预留的 webhook 接收端（TRIGGER_MODE=webhook 时启用）
│
├── llm/
│   ├── types.ts        与厂商无关的消息 / 工具 / 用量类型（结构贴近 Converse）
│   └── bedrock.ts      Bedrock Converse：API Key 鉴权、提示词缓存断点、429/5xx 重试
│
├── agent/
│   ├── tools.ts        Workspace 路径守卫 + 5 个只读工具
│   └── loop.ts         工具调用循环：轮数 / token 上限、提交格式校验、催交卷
│
├── triage/
│   └── analyze.ts      system / user 提示词、submit_triage 格式定义、报告文件、生成卡片数据
│
├── slack/
│   ├── app.ts          Bolt 应用；私信、按钮回调（只认 owner）、onDecision / onCommand
│   └── blocks.ts       分诊卡片、更新提醒、"已决定"状态
│
└── scripts/sendDemo.ts 发一张示例卡片（M1 验收用）

test/
├── fakeJira.ts         内存里的假 Jira（实现 client 用到的接口）
├── watcher.test.ts     基线、去重、自己的改动、小字段、新分配、重试、补抓、webhook 路径
├── agent.test.ts       只读工具安全、Agent 循环、分析器、Bedrock 请求格式
└── units.test.ts       ADF、时间解析、触发摘要、webhook 密钥校验
```

### 模块依赖

```mermaid
flowchart TD
  index[index.ts] --> config[config.ts]
  index --> slack[slack/app.ts]
  index --> watcher[jira/watcher.ts]
  index --> analyze[triage/analyze.ts]
  index --> bedrock[llm/bedrock.ts]
  slack --> config
  slack --> blocks[slack/blocks.ts]
  watcher --> client[jira/client.ts]
  watcher --> changes[jira/changes.ts]
  watcher --> store[store.ts]
  watcher --> queue[queue.ts]
  analyze --> loop[agent/loop.ts]
  analyze --> tools[agent/tools.ts]
  loop --> llmtypes[llm/types.ts]
  bedrock --> llmtypes
```

规则：只有 `index.ts` 和 `slack/*` 可以引入 `config.ts`。其他模块的设置都通过参数传入，这样测试不需要 `.env`。

## 5. AI 分析

### 提示词

- **system**：角色和硬性规则（只读、必须引用证据、推测要标注、控制在 15–25 次工具调用以内、不清楚的地方写进待确认问题），加上工作区仓库列表、`docs/releases/` 文件列表和工作区 `CLAUDE.md` 全文。
- **user**：任务号、标题、类型/优先级/状态、本次触发的变化、描述（最多 8k 字符）、最近 10 条评论。
- system 和工具定义后面都加了**提示词缓存断点**，后续每一轮这部分按缓存价计费。

### 只读工具

| 工具 | 作用 | 限制 |
|---|---|---|
| `list_dir` | 列目录 | 跳过 node_modules / .git / dist 等，最多 500 项 |
| `read_file` | 读文件，带行号 | 一次最多 400 行，文件不超过 2MB |
| `grep` | 扩展正则搜索 | 不经过 shell；排除 `.env*`、lock 文件、压缩文件；最多 300 条 |
| `find_files` | 按文件名通配查找 | 深度 12，最多 200 个 |
| `git` | 只读 git | 只允许 status/log/diff/show/blame/branch（只能列出），禁用写文件或执行程序的参数 |

### 提交格式（`submit_triage`）

`symptom` · `root_cause` · `root_cause_confidence`（高/中/低）· `fix_plan` · `impact` · `affected_repos` · `recommendation`（fix/defer/close/need_info）· `recommendation_reason` · `effort`（S/M/L）· `risk`（低/中/高）· `open_questions` · `report_markdown`

提交的内容用 zod 校验。格式不对时把错误回给模型让它重新提交；模型不提交就结束时先催一次，再不交就判定失败。

### 预算

最多 30 轮（`ANALYSIS_MAX_TURNS`），累计输入最多 200 万 token（`ANALYSIS_MAX_INPUT_TOKENS`），每轮输出最多 8k token。卡片底部会显示实际用了几轮、多少 token、多长时间。

## 6. 安全边界

| 风险 | 防护 | 测试 |
|---|---|---|
| 读到工作区外的文件 | `Workspace.resolve()`：先解析真实路径（含符号链接），再检查是否在工作区根目录内 | `../`、绝对路径、符号链接越界 |
| 读到密钥 | 文件名黑名单：`.env*`、`*.pem/.key/.p12/.pfx`、`id_rsa` 等、`.npmrc`、`.netrc` | 读 `.env` 被拒；grep 结果里不出现 |
| 命令注入 | 一律用 `execFile` 加参数数组，不经过 shell | `$(touch /tmp/pwned)` 不会执行 |
| git 写操作 | 子命令白名单；禁止 `--output`、`-c`、`--exec`、`-C`、`-D` 等参数；`branch` 只能列出 | push / checkout / diff --output / branch -D 都被拒 |
| 别人点按钮 | 只认 `SLACK_OWNER_USER_ID`，其他人点了只有他自己能看到拒绝提示 | — |
| 伪造 webhook | `X-Triage-Secret` 用 timingSafeEqual 比较；任务号用正则校验；请求体最大 64KB | 错误密钥返回 401，注入式任务号返回 400 |
| 密钥泄露 | 只存在 `.env` 里（已 git-ignore），日志里不打印 | — |

修复阶段（M4）的安全约定已经写在 `CLAUDE.md` 里：不 push、不 reset/rebase/merge、不切换到已有分支、不部署、不改 Jira；目标仓库有未提交的改动时先停下来问你。

## 7. 配置项

必填项（`.env`）：

| 变量 | 说明 |
|---|---|
| `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` / `SLACK_OWNER_USER_ID` | Slack App 和你本人 |
| `JIRA_BASE_URL` / `JIRA_EMAIL` / `JIRA_API_TOKEN` | 三项都填才会启用 Jira 监控 |
| 模型接入（当前是 `AWS_BEARER_TOKEN_BEDROCK` / `AWS_REGION` / `ANALYSIS_MODEL` / `FIX_MODEL`） | 填了才会启用 AI 分析，见 [status.md](status.md) 里关于模型接入的说明 |

可选项都有默认值，见 `.env.example`：轮询间隔、监控范围 JQL、是否忽略自己的改动、分析预算、日志级别、数据目录、工作区目录，以及 webhook 模式的配置。

## 8. 私信指令

| 指令 | 作用 |
|---|---|
| `ping` | 测试机器人是否在线 |
| `检查` | 立即检查一次 Jira 更新 |
| `检查 B2C-123` | 检查指定任务有没有新的有效变化 |
| `分析 B2C-123` | 不管有没有变化，强制分析一次 |
