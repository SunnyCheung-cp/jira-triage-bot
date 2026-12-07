# jira-triage-bot

Jira 分诊 Slack 机器人：Jira 任务更新 → AI 分析原因 / 修复方案 / 影响 → Slack 私信里点 **修复 / 暂缓 / 关闭** → 选修复后在本地仓库改代码并回贴 diff。

架构与里程碑见 [`docs/PLAN.md`](docs/PLAN.md)。

## 当前进度

- [x] **M1** 项目骨架 + Slack 私信 + 按钮往返
- [ ] M2 Jira Webhook + REST + 去重 + 启动补抓
- [ ] M3 分析 Agent（Bedrock，只读）
- [ ] M4 修复流程 + 危险命令拦截
- [ ] M5 每日 10:00 汇总 + launchd 常驻
- [ ] M6 加固

## M1 上手

### 1. 创建 Slack App

1. 打开 <https://api.slack.com/apps> → **Create New App** → **From a manifest** → 选公司 workspace → 粘贴 [`slack-app-manifest.yml`](slack-app-manifest.yml)。
2. **Basic Information → App-Level Tokens** → Generate，scope 选 `connections:write` → 得到 `xapp-...`。
3. **Install App** → Install to Workspace（公司可能需要管理员批准）→ 得到 `xoxb-...`。
4. Slack 里点自己头像 → 个人资料 → **⋮** → 复制成员 ID（`U...`）。

### 2. 配置并运行

```bash
npm install
cp .env.example .env    # 填 SLACK_BOT_TOKEN / SLACK_APP_TOKEN / SLACK_OWNER_USER_ID
npm run dev             # 启动；私信里会收到"🟢 Jira 分诊助手已上线"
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

## 命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式（改代码自动重启） |
| `npm start` | 正常启动 |
| `npm run demo` | 发示例卡片 |
| `npm run typecheck` | 类型检查 |
