# Release 开工先写 QA 用例：`/release` + 机器人验证 设计

> 日期：2026-12-14 · 状态：待确认（已过审查）

## 为什么

现在的做法是边做边测，修完才想测试，QA 打回的单（B2C-5030 / 5031 / 5033）多半是「开工时没想到这个场景」。
Sunny 要的流程：**每个 release 开工前先读需求、分析清楚，同时写好 QA 用例；开发时照用例做，做完一项就验证一项**。
用例写一份，开发自测、QA 验证、部署后回归、上线检查都用它。

## 目标 / 非目标 / 反目标

- 目标：开工就有一份带 QA 用例的 release 文档；能自动验证的用例每次 staging 部署后自动跑（= 整个 release 的回归）；
  每张单上 STG 时，QA 拿到的就是这张单的用例；上线检查里能看到「用例通过 N / M」。
- 非目标：机器人自己把整个 release 做完（选了 A：开发由 Sunny 用 Claude Code 做）；替代 QA 的探索测试；登录后页面的自动验证（v1）。
- 反目标：用例写两份（文档一份、Jira 一份）互相不一致；为了自动化把用例写得机器能读、人读不懂。

## 已定的决定（来自对话）

- 方案 2：Claude Code 的 `/release` 命令读需求（Jira + Figma + Confluence / Notion）并写文档；机器人只读文档、跑验证、回填结果。
- 开发由 Sunny 在 Claude Code 里做，照用例一次完成。

## 1. `/release <KEY>`（工作区 `.claude/commands/release.md`，和 `/ticket` 放一起）

1. **收集**：主单、所有子单、评论、链接（Figma 节点、Confluence / Notion 页面）；已有的 `docs/releases/` 文档；涉及的仓库和它们的 CLAUDE.md。
2. **分析**：每张子单写清要做什么 / 为什么、涉及仓库和文件、风险（跨仓库共享配置、埋点、付费墙 / 登录）、和设计 / 数据冲突的地方。
3. **写 `docs/releases/<name>.md`**：沿用现有结构（Goal / Spec source / Design / Repos and branches / Behaviour / Decisions /
   Open questions），加两样：
   - 开头一行 `Release: B2C-xxxx`（机器人靠它找到这份文档）；
   - `## QA cases` 一张表（格式见第 2 节），每张子单至少一条，覆盖它的验收标准、大促阶段、桌面 / 手机、埋点。
4. **停下**：列出待确认问题，等 Sunny 确认后再开发（和 `/ticket` 一样）。之后改需求就改这份文档里的用例。

## 2. QA 用例的格式（人读得懂，机器也能读）

```markdown
## QA cases

| ID | Ticket | Case | Steps | Expected | Stage | Device | Check | Result |
|----|--------|------|-------|----------|-------|--------|-------|--------|
| QA-1 | B2C-5102 | Pricing shows the sale strip | Open /pricing | "New Year Sale" and "Ends in" are visible | 2,3 | desktop,phone | auto:page /pricing "New Year Sale" "Ends in" | |
| QA-2 | B2C-5031 | Paywall view carries the price | Open the paywall from Payment History | CT_Paywall_View has plan_price_usd=19.99 | 2 | phone | manual | |
| QA-3 | B2C-5033 | Promotion id on the home page view | Open / | $mp_web_page_view has promotion_id | 2,3 | desktop | auto:event / $mp_web_page_view promotion_id | |
```

- 英文写（QA 和 PM 读）；一行一条；`Ticket` 是子单号。
- `Stage`：大促阶段 `1`–`4`（用 `?promo_stage=` 强制），`-` 表示和大促无关。`Device`：`desktop`（1440）/ `phone`（390）。
- `Check`（v1 三种）：
  - `auto:page <path> "<文字>"…`：打开 STG 的 `<path>?promo_stage=<阶段>`，页面能打开、没有报错，渲染后的文字里有每段引号里的内容；截图留存。
  - `auto:event <path> <事件名> [<参数>[=<值>]]…`：打开页面时抓 Mixpanel / GA4 请求，要有这个事件和这些参数（给了值就核对值）。
  - `manual`：QA 手动测。
- `Result`：机器人回填（`✅ 12-15 staging-ct-v…`、`❌ 12-15 缺 "Ends in"`）；`manual` 的在子单到 QA PASSED 时填 `✅ QA`。
  人也可以手填。机器人只改这一列。

## 3. 机器人怎么用这份文档

- **找文档**：`docs/releases/*.md` 里 `Release:` 等于当前监控的 release 的那份。
- **每次 staging 部署成功后**（在 E2E 之后）跑所有 `auto:*` 用例（= 整个 release 的回归），结果发在部署线程、回填 `Result`。
  私信 `跑用例` 立即跑一遍，`跑用例 B2C-xxxx` 只跑这张单的。
- **「已上 STG，请验证」的 Jira 评论**附上这张单的用例（Case / Steps / Expected / Stage / Device，带 `?promo_stage=` 的直达链接）。
- **看板和上线检查**加一行「用例 通过 N / M（自动 a / b，手动 c / d）」；有 ❌ 时上线检查这一项是 ❌。
- 文档里没有 `## QA cases`，或某张单没有用例：上线检查提醒「B2C-xxxx 没有用例」。

## 4. 开发时（Claude Code 里）

- 工作区 CLAUDE.md 加一条：release 有文档时，`/ticket` 先读它；一张单的用例没过不算做完（本地能跑的 `auto:page` 用 dev server 先跑）；
  需求变了先改文档里的用例。
- `/review` 清单加一条：这张单的用例都覆盖了 / 都过了。

## 约束

- 自动用例只访问 STG（和 E2E 一样拒绝其他地址），不登录、不提交表单；用 `career-e2e-testing` 里已经装好的 Playwright（在那个目录里运行脚本，不给本仓库加依赖），只给最少的环境变量。
- 自动用例不调模型（文字匹配 + 抓请求），不花 token。
- 机器人只改文档的 `Result` 列，不改别的内容；写文件前确认表格没被人同时改过（改前读、改后对比行数和 ID）。
- Jira 写操作不增加：用例只是追加在已有的「请验证」评论里。

## 实现时的决定（审查后补充，我替你定的）

1. **验证脚本放在哪**：脚本放在机器人仓库里，像 E2E 一样用 `node -e` 在 `career-e2e-testing` 目录里运行（用那里装好的 Playwright，
   按相对路径引用 `tests/utils/` 的请求解析）。不往 E2E 仓库里加文件。
2. **回填时文档被人改过**：写之前重新读一遍，按用例 ID 找行，只改还在的那些行的 `Result` 格子；找不到的 ID 跳过并在线程里说一声。
   不会整份覆盖，也不会改别的列。
3. **两个仓库分开部署时**：机器人的一次 staging 部署本来就把落后的仓库一起发；部署成功后跑全部自动用例，结果里写明是在哪个 tag 上跑的。
   某个仓库这次没发、相关用例失败，也照实记录（下次部署后再跑会更新）。
4. **手动用例什么时候算过**：子单到 QA PASSED / IN PROD / Closed（或状态类别是已完成）时，填 `✅ QA`，和看板、上线检查的口径一样。

## 留给实现的

- Markdown 表格解析（单元格里的 `|` 要转义）、用例 → 子单的映射、`Result` 回填。
- `auto:event` 复用 E2E 工具的请求解析（`tests/utils/` 里的 Mixpanel / GA4 parser）。
- 截图保存位置：`data/qa/<date>/QA-n-<stage>-<device>.png`；失败的截图在线程里列出文件路径（上传图片要额外的 Slack 权限，v1 不做）。

## 审查后的修正（2026-12-14）

- 结果每跑完一条就输出一行，超时也保留已经跑完的；总超时按组合数放宽（每个约 1 分钟，至少 15 分钟）。
- 页面等 `load` 而不是 `networkidle`；文字比对不区分大小写；跳转到别的域名算失败；手机用 iPhone 13 的设备参数。
- 埋点最多等 12 秒（mixpanel 5 秒批量发送），任何一条名字和参数都对就算过。
- 看板文字只读（助手和判断 Agent 也会读）；回填只在轮询刷新看板时做，所有回填排成一队，写临时文件再改名。
- 格式不对的用例、重复的 ID、`## QA cases` 下没有表格都会报出来，并算作没通过；查 Jira 出错时上线检查显示「没检查」。
- 用例列表通过临时文件传给脚本（环境变量只有 `PATH`、`HOME`、`QA_RUNS_FILE`、`QA_SHOTS`）；E2E 开关关掉时 QA 用例照常跑。
