# 进度与待办

最后更新：2026-12-08

## 里程碑

| # | 内容 | 代码 | 实测 | 卡在哪里 |
|---|---|---|---|---|
| M1 | Slack 骨架、私信、按钮往返 | ✅ | ⏳ | 公司 Slack workspace 的安装申请**等管理员审批** |
| M2 | Jira 轮询、有效变化判断、去重、启动补抓 | ✅ | ⏳ | 等 M1（Jira Token 已经准备好） |
| M3 | AI 分析（只读 Agent）→ 分诊卡片 + 报告 | ✅ | ⏳ | **模型接入**：Bedrock 上的 Claude 受地区限制，要改接 Qwen 或 DeepSeek（见 [decisions.md #8](decisions.md)） |
| M3.5 | 「回复」按钮：英文草稿 → 编辑 / 换模版 → 发 Jira 评论（需要修复时改 In Progress） | ✅ | ⏳ | 等 M1 和模型接入 |
| M4 | 修复流程：worktree 建 fix 分支、改代码、typecheck + lint、push、开 PR、Jira 评论；满足门槛时自动修（`AUTO_FIX`，默认关） | ✅ | ⏳ | 等 M3 跑通；本机 `gh` 需登录 |
| M5 | 工作日 10:00 汇总（睡眠后补发、`汇总` 指令、用量统计）、launchd 开机自启、停用桌面应用里的 `jira-triage-daily` 定时任务 | ✅ | ⏳ | 等 M1；plist 需要你安装，旧定时任务需要你在桌面应用里停用 |
| M6 | 加固：每日美元预算（80% / 100% 提醒、超额暂停）、崩溃提醒、日志轮转、检查命令最小环境变量 | ✅ | ⏳ | 等 M1 |

## 已准备好的东西

- [x] GitHub 仓库 `SunnyCheung-cp/jira-triage-bot`
- [x] Slack App `Sunny-Sherlock`：manifest、英文描述、头像（`assets/avatar-1024.png`）
- [x] App-Level Token（`xapp-`）
- [ ] Bot Token（`xoxb-`）：等管理员审批
- [x] Jira 地址 `https://askmo.atlassian.net`、API Token
- [x] `.env` 整理好（10 项）
- [ ] 模型 API Key（Qwen 或 DeepSeek，待定）

## 待决定

1. **用哪个模型平台：** 阿里云百炼的 Qwen，还是 DeepSeek 开放平台？
2. **向公司确认：** Bedrock Key 的正式使用场景，以及在本地写工具调用是否合规。
3. **模型分工：** 分析用便宜、快的模型，修复用更强的模型。换平台后需要重新对应。
4. **以后切 webhook 吗：** 要等项目管理员愿意帮你建 Automation 规则。

## 下一步

1. 选定模型平台，申请 API Key。
2. 在 `src/llm/` 里新增这个平台的接入，加上 `LLM_PROVIDER` 切换和测试。
3. Slack 审批通过后，按 README 里 M1 → M2 → M3 的验收清单依次实测。
4. 按 README 里的 M4 清单实测：先手动点「修复」跑通一次，再考虑开 `AUTO_FIX=true`。

## 已知问题

- 在沙盒里对仓库运行 git 命令会留下删不掉的 `.git/index.lock`。我这边已经约定不在你的仓库里运行 git，所有检查都复制到临时目录里做。
- `node_modules` 是按 macOS 安装的。如果在别的系统上跑，要先删掉重新 `npm install`。
