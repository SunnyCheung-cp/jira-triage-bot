# jira-triage-bot

Jira 分诊 Slack 机器人：Jira 任务更新 → AI 分析原因 / 修复方案 / 影响 → Slack 私信里点 **修复 / 暂缓 / 关闭** → 选修复后在本地仓库改代码并回贴 diff。

架构与里程碑见 [`docs/PLAN.md`](docs/PLAN.md)。

## 当前进度

- [x] **M1** 项目骨架 + Slack 私信 + 按钮往返
- [x] **M2** Jira 轮询（预留 webhook）+ 有效变化判断 + 去重 + 启动补抓
- [ ] M3 分析 Agent（Bedrock，只读）
- [ ] M4 修复流程 + 危险命令拦截
- [ ] M5 每日 10:00 汇总 + launchd 常驻
- [ ] M6 加固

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

## 命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式（改代码自动重启） |
| `npm start` | 正常启动 |
| `npm run demo` | 发示例卡片 |
| `npm run typecheck` | 类型检查 |
| `npm test` | 单元测试（模拟 Jira，不需要任何 token） |
