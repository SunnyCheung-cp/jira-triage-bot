# 决策记录

按时间顺序记录项目里重要的技术决定和原因。新的决定加在最后；旧决定被推翻时不删除，标注"已被 #N 取代"。

---

## 1. 自建 Slack 机器人，而不是只用定时任务或官方 Claude in Slack

**日期：** 2026-12-07

**背景：** 需求是每天 10 点或 Jira 有更新时分析问题，并且能在 Slack 里直接做决定。

**可选方案：**
1. 官方 Claude in Slack：读不到本地代码，也不能改代码。
2. 桌面应用定时任务 + 推送到 Slack：最快，但按钮交互和实时触发都做不了。
3. 自建机器人：能按按钮直接操作、实时触发、本地修复代码，但需要开发。

**决定：** 选方案 3。它也可以作为 AI 应用 / FDE 方向的作品集项目。

---

## 2. 运行在自己的 Mac 上，只给自己用

**日期：** 2026-12-07

**原因：** 修复代码需要本地仓库；零成本；权限和风险都最小。以后迁到服务器时只需要换运行环境。

**代价：** Mac 关机时不工作，靠启动补抓兜底（见 #4）。

---

## 3. Slack 用 Socket Mode

**日期：** 2026-12-07

**原因：** 按钮回调走 WebSocket，Slack 这一侧不需要公网地址，Mac 上可以直接运行。

---

## 4. 先用轮询，webhook 代码保留

**日期：** 2026-12-08 · 取代原计划"Jira Webhook 实时推送"

**背景：** 你没有 B2C 项目的管理员权限，项目菜单里没有 Space settings，建不了 Jira Automation 规则。

**决定：** 每 5 分钟用 JQL `updated >= -Nm` 轮询一次。webhook 接收端照样写好、测好，设置 `TRIGGER_MODE=webhook` 就能切换，同时轮询降为每 30 分钟兜底一次。

**代价：** 最多延迟 5 分钟。好处是不需要 ngrok，也不需要管理员。

---

## 5. 状态用 JSON 文件，不用 SQLite

**日期：** 2026-12-08

**原因：** 只有一个用户、数据量小；不需要依赖原生模块（better-sqlite3 在不同平台要分别编译）。写入时先写临时文件再 rename，保证不会写坏。

**什么时候重新考虑：** 多人使用，或者需要按条件查询历史记录时。

---

## 6. 自己写 Agent 循环，不用 Claude Agent SDK

**日期：** 2026-12-08 · 取代原计划"用 `@anthropic-ai/claude-agent-sdk`"

**原因：**
- 工具和安全边界全部在自己的代码里，可以逐条写测试证明危险操作会被拒绝。
- 可以用 `ScriptedLlm` 模拟模型，测试不花钱也不需要网络。
- 模型这一层和厂商无关，换模型只需要换 `src/llm/`（这个决定在 #8 时派上了用场）。
- 少一个很重的依赖。

**代价：** 文件编辑、受限 bash 这些工具要在 M4 自己实现。

---

## 7. `undici` 固定在 7.x

**日期：** 2026-12-08

**背景：** Bolt 接受 undici 7 或 8，npm 默认装了 8.14。undici 8 要求 Node ≥ 22.19，在你 Mac 上较旧的 Node 里一启动就报错（`createZstdDecompress` 未定义）。

**决定：** 把 `undici: ^7.30.5` 写成直接依赖，`engines.node` 设为 `>=20.18.1`。不要随便升级到 8。

---

## 8. 模型请求不走代理；改接所在地区可合规使用的模型

**日期：** 2026-12-08

**背景：** Bedrock API Key 是有效的，但不走代理时请求 Claude 返回 `400 Access to Anthropic models is not allowed from unsupported countries, regions, or territories`。设置了本地代理（`https_proxy=127.0.0.1:7897`）之后同一个请求就成功了，说明能通过是因为代理改变了请求的来源地区。

**决定：**
- 机器人不加代理支持，模型请求不经过代理或 VPN，不绕过 Anthropic 的地区限制。
- M3 的模型接入改为所在地区可以合规使用的模型（Qwen / DeepSeek 等），在 `src/llm/` 里新增实现，用 `LLM_PROVIDER` 切换。
- 同时向公司 IT / AI Hub 确认 Bedrock Key 的正式使用方式；如果有合规的 Claude 接入方式，到时候切回去。

**影响：** 只影响 `src/llm/` 和 `.env`；Slack、Jira、工具、Agent 循环、卡片和测试都不需要改。

---

## 9. 只读分析和修复分成两个阶段

**日期：** 2026-12-07

**原因：** 分析会自动运行，所以必须是只读的；修复只有在你点了「修复」之后才执行，工具集也要另外受限。这和工作区 `CLAUDE.md` 里"先计划再改动"的约定一致。

---

## 10. 「关闭」改成「回复」；草稿确认后才写 Jira

**日期：** 2026-12-08 · 取代 #9 里"不改 Jira"的部分

**背景：** 想少花时间在 Jira 上写回复。分析结果已经有原因和方案，只差整理成团队看得懂的英文。

**决定：**
- 卡片按钮改成「修复 / 暂缓 / 回复」。「回复」按 AI 建议选模版：需要修复（Root cause / After the fix / QA suggestions）或不需要修复（原因）；建议是"需要更多信息"时先让你选。
- 草稿先发到 Slack 线程，可以编辑、换模版；点「发送到 Jira」才以你的身份发评论。需要修复的回复同时把状态改成 In Progress。
- 机器人对 Jira 的写操作只有这两种。之后的自动修复流程复用同一套接口。

**代价：** Jira Token 需要写评论和改状态的权限；评论显示为你本人发的。

---

## 11. 自动修复：门槛、worktree、按仓库配置基础分支

**日期：** 2026-12-08 · 取代 #9 里"点了「修复」才改代码"的部分

**背景：** 很多任务分析完就很清楚（工作量 S、风险低、只动一个仓库），每次都要手动点「修复」、再自己建分支、跑检查、开 PR、回 Jira，重复劳动多。

**决定：**
- **门槛**（`src/fix/gate.ts`，全部满足才自动修）：建议是 fix、根因置信度高、工作量 S、风险低、只涉及一个仓库且在检查表里、主仓库本地当前分支等于基础分支、没有 running / pr_opened / failed 的修复记录、`AUTO_FIX=true`。`AUTO_FIX` 默认 `false`：满足其余条件时卡片只提示"符合自动修复条件（AUTO_FIX 未开启）"，仍可手动点「修复」。不满足时卡片按钮上方写出原因。
- **worktree**：在 `<DATA_DIR>/worktrees/<KEY>/<repo>` 从基础分支建 `fix/<KEY>-<slug>`，主仓库的当前分支和未提交改动都不动。PR 开好后删掉 worktree；失败时保留，重修会先清理机器人自己建的 worktree 和本地分支。
- **基础分支**按仓库配置：`FIX_BASE_<仓库名大写，- 换成 _>`（例如 `FIX_BASE_PATHFINDER_WEB=release/new-years-sale`），没配用 `origin/HEAD` 指向的分支，再不行用 `main`。
- **模型的权限**：只有只读工具 + `edit_file` / `write_file` / `run_checks`，写操作拒绝锁文件、`.env*` 和密钥、`node_modules`、`.git`、ESLint / tsconfig / package.json / lint-staged 配置、`.husky/`、CI / 部署配置（`.circleci/`、`.github/`、`netlify.toml`：CI 带密钥上下文，push 后直接执行）和以 `-` 开头的路径段（防止被 ESLint 当成参数；ESLint 的文件参数也一律写成 `./<path>`）。规则只在 `isProtectedPath()` 定义一次，写入时查 lexical 和真实路径，「提交」前再对每个改动文件查一遍，命中就不提交。模型不能 push、不能跑 git 写命令或 `gh`、不能改 Jira。
- **机器人代码**负责：跑 typecheck（和基线比，只看新增错误）+ 改动文件的 ESLint，不过就让模型重试一次；通过后 commit（`fix: <subject> [<KEY>]`，不带 Co-Authored-By）、只 push 本次新建的 `fix/<KEY>-*` 分支、`gh pr create`；然后在 Jira 发一条带 PR 链接的英文评论，状态类别是 new 时改到 In Progress。
- 修复任务和轮询 / 分析共用 watcher 的串行队列，同一时间只跑一个 Agent。进程重启时还在 running 的记录改成 failed（"进程重启，上次修复中断"），保留清理需要的字段。

**代价：** 需要本机 `gh` 已登录、对仓库有 push 权限；自动修复用 Opus，单次最多 40 轮 / 300 万输入 token（可调）。

---

## 12. 每日汇总在常驻进程内做，不用 node-cron

**日期：** 2026-12-09

**决定：**
- 机器人每 60 秒检查一次：上海时间工作日、已过 10:00、今天还没发 → 发汇总。`state.json` 记 `digest.lastSentDate`，所以 Mac 睡眠错过 10:00 时醒来补发、一天只发一次。
- 汇总前用 JQL 查一次 Jira 去掉已关闭的任务；查询失败照发并标注。Slack 发送失败不记为已发，下一分钟重试。
- 分析、修复、回复草稿每次跑完把 token 用量累加到 `state.json`，汇总里显示，发完清零（M6 的预算上限会用到）。
- 常驻用 launchd（`scripts/com.sunny.jira-triage-bot.plist` + `scripts/start.sh`），崩溃自动重启；只提供文件和安装命令，由你自己安装。

**没选：** `node-cron`（多一个依赖，睡眠时一样错过）；launchd 定时单独跑汇总脚本（多一个进程和一次 Slack 连接）。

