# 「回复」按钮 + Jira 发评论 / 改状态 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 分诊卡片按钮改成「修复 / 暂缓 / 回复」；点「回复」生成英文回复草稿，可编辑、可换模版，确认后发 Jira 评论，并在「需要修复」时把状态改成 In Progress。

**Architecture:** Jira 写操作加在 `JiraClient`；草稿生成是一次无读代码工具的 `runAgent` 调用（只有 `submit_reply` 结束工具）；业务编排放在不依赖 Slack / config 的 `src/reply/flow.ts`，便于用 `FakeJira` + `ScriptedLlm` 测试；`slack/*` 只负责按钮、对话框和消息渲染，`index.ts` 负责接线。

**Tech Stack:** Node 20 · TypeScript ESM (`NodeNext`, `.js` 后缀导入) · `@slack/bolt` Socket Mode · `zod` · `node:test` via `tsx`。

**Spec:** `docs/superpowers/specs/2026-12-08-reply-button-design.md`

## Global Constraints

- 只有 `index.ts` 和 `slack/*` 能 import `config.ts`；`src/reply/*`、`src/jira/*` 通过参数拿依赖。
- 不加新依赖。Block Kit 类型从 `@slack/types` 导入。
- 所有按钮 / 对话框提交只响应 `SLACK_OWNER_USER_ID`，非 owner 用 ephemeral 拒绝（沿用 `registerDecisionAction` 的写法）。
- Slack 用户可见文字中文；草稿 / Jira 评论正文英文。
- 目标状态名：`In Progress`（按 `to.name` 不区分大小写匹配）。
- 模版小标题（英文，原样）：`Root cause` / `After the fix` / `QA suggestions`；不需要修复：`Why this doesn't need a fix`。
- 每次提交前 `npm run typecheck` 和 `npm test` 都要通过；Conventional Commits，一行主题，不加 `Co-Authored-By` / "Generated with"。
- 测试里不出现真实 token；不调用真实模型。
- `src/index.ts` 和 `src/llm/bedrock.ts` 里有 owner 自己未提交的改动（代理代码、删掉的注释）：不要修改、不要提交这些改动。提交 `index.ts` 时只暂存本任务的 hunk（生成只含本任务改动的 patch，`git apply --cached`），提交后 `git diff src/index.ts` 应只剩 owner 原来的那部分。

## Review Focus

1. 点「回复」时任务没有存过分析结果（旧卡片 / 分析失败 / 重启前的卡片）→ 线程里提示 `先私信发「分析 KEY」`，不报错。→ Task 3 测试 `没有分析结果时提示先分析`。
2. 报告文件被删了但 `state.json` 还有记录 → 只用摘要字段生成，不抛 ENOENT。→ Task 3 测试 `报告文件缺失时只用摘要生成`。
3. 「发送到 Jira」被连点两次 → 第二次不再发评论。→ Task 3 测试 `重复发送只发一次`。
4. 任务已经是 In Progress，或工作流里没有到 In Progress 的转换 → 只发评论，线程里说明原因，不当成失败。→ Task 1 测试 `transitionTo 三种结果` + Task 3 测试 `没有转换时仍然发评论`。
5. 编辑对话框里删空了内容 / 写了很长的文字 → 空内容拒绝保存（对话框里显示错误）；Slack 显示时截断到 2800 字，但发 Jira 用完整文本。→ Task 4 测试 `草稿块截断但保留完整文本` + Task 3 测试 `保存空草稿报错`。

---

### Task 1: Jira 写操作（评论 + 改状态）

**Files:**
- Modify: `src/jira/adf.ts`（新增 `textToAdf`）
- Modify: `src/jira/client.ts`（新增 `send()`、`addComment()`、`transitionTo()`、`commentUrl()`）
- Modify: `test/fakeJira.ts`（支持 POST 评论、GET/POST transitions，记录 method）
- Test: `test/units.test.ts`（`textToAdf`）、新建 `test/jiraWrite.test.ts`

**Interfaces:**
- Produces:
  - `textToAdf(text: string): AdfNode` — 轻量 Markdown → ADF doc：`## 标题` → `heading`(level 3)；连续 `- ` / `• ` 行 → 一个 `bulletList`；空行分段；其余行 → `paragraph`（段内换行用 `hardBreak`）。
  - `JiraClient.addComment(key: string, body: AdfNode): Promise<{ id: string }>` — `POST /rest/api/3/issue/{key}/comment`，请求体 `{ body }`。
  - `type TransitionResult = 'moved' | 'already' | 'unavailable'`（从 `client.ts` 导出）
  - `JiraClient.transitionTo(key: string, statusName: string): Promise<TransitionResult>` — 先 `getIssue` 看 `fields.status.name`，相同（不区分大小写）返回 `'already'`；否则 `GET …/transitions`，找 `to.name` 匹配的项 `POST …/transitions` `{ transition: { id } }` 返回 `'moved'`；找不到返回 `'unavailable'`。
  - `JiraClient.commentUrl(key: string, commentId: string): string` → `${baseUrl}/browse/${key}?focusedCommentId=${commentId}`
  - 写请求错误：403 时消息含 `（Token 没有写权限）`，其余提示和 `get()` 一致；把 `get()` 的错误处理提成私有 `request()` 共用。

- [ ] **Step 1: 写失败的测试**

`test/units.test.ts` 加：
```ts
describe('textToAdf', () => {
  it('标题、段落、列表', () => {
    const doc = textToAdf('## Root cause\nThe date string\nis invalid.\n\n## QA suggestions\n- iOS Safari\n- Chrome');
    assert.deepEqual(doc.content?.map((n) => n.type), ['heading', 'paragraph', 'heading', 'bulletList']);
    assert.equal(doc.content?.[0]?.attrs?.level, 3);
    assert.equal(doc.content?.[3]?.content?.length, 2);
    assert.equal(adfToText(doc.content?.[1]), 'The date string\nis invalid.');
  });
});
```
`test/jiraWrite.test.ts`：
- `addComment 发 ADF 并返回 id`：`fake.addIssue('B2C-1')`，`addComment('B2C-1', textToAdf('hi'))` → 返回的 `id` 非空；`fake.issues.get('B2C-1')!.issue.fields.comment!.total === 1`；`fake.requests` 含 `'POST /rest/api/3/issue/B2C-1/comment'`。
- `transitionTo 三种结果`：初始状态 `To Do` → `transitionTo(k,'in progress')` 返回 `'moved'` 且 fake 状态变成 `In Progress`；再调一次返回 `'already'`；`fake.transitions = []` 的另一个任务返回 `'unavailable'`。
- `写操作 403 提示没有写权限`：`fake.failWrites = 403` → `addComment` rejects，`message` 匹配 `/没有写权限/`，`status === 403`。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL（`textToAdf` / `addComment` 不存在）

- [ ] **Step 3: 实现**

`FakeJira` 改动：`requests` 记录成 `` `${method} ${pathname}` ``（现有测试没有断言 `requests`）；新增 `transitions: { id: string; to: { name: string } }[]`，默认 `[{ id: '21', to: { name: 'In Progress' } }]`；`failWrites?: number`；`fetch` 读 `init.method` / `init.body`，处理 `POST …/comment`（push 到 `comment.comments`，返回 `{ id }`）、`GET/POST …/transitions`（POST 时把 `status` 改成对应 `to.name`）。
`JiraClient` 按 Interfaces 实现。

- [ ] **Step 4: 运行确认通过**

Run: `npm run typecheck && npm test`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/jira/adf.ts src/jira/client.ts test/fakeJira.ts test/units.test.ts test/jiraWrite.test.ts
git commit -m "feat: add jira comment and transition support"
```

---

### Task 2: 英文回复草稿生成

**Files:**
- Create: `src/reply/draft.ts`
- Create: `test/scriptedLlm.ts`（把 `test/agent.test.ts` 里的 `ScriptedLlm` 和 `use()` 移过来并导出，`agent.test.ts` 改为导入）
- Test: 新建 `test/reply.test.ts`

**Interfaces:**
- Consumes: `runAgent`（`src/agent/loop.ts`）、`TriageSummary` / `Recommendation`（`src/types.ts`）
- Produces:
  - `type ReplyKind = 'fix' | 'no_fix'`
  - `REPLY_KIND_LABEL: Record<ReplyKind, string>` = `{ fix: '需要修复', no_fix: '不需要修复' }`
  - `defaultReplyKind(r: Recommendation): ReplyKind | undefined` — `fix` → `'fix'`；`close` / `defer` → `'no_fix'`；`need_info` → `undefined`
  - `interface DraftInput { summary: TriageSummary; report: string; kind: ReplyKind }`
  - `type ReplyDrafter = (input: DraftInput) => Promise<string>` — 返回轻量 Markdown 文本（Task 1 `textToAdf` 能解析的格式）
  - `createReplyDrafter(opts: { llm: LlmClient; model: string }): ReplyDrafter`
  - `SUBMIT_REPLY_TOOL: ToolSpec`，名字 `submit_reply`，字段 `root_cause` / `after_fix` / `qa_suggestions: string[]` / `reason`（全部可选，按 kind 用 zod 校验必填项）
  - `formatReply(kind: ReplyKind, fields): string` — fix：`## Root cause\n…\n\n## After the fix\n…\n\n## QA suggestions\n- …`；no_fix：`## Why this doesn't need a fix\n…`

- [ ] **Step 1: 写失败的测试**（`test/reply.test.ts`）
- `defaultReplyKind 映射`：四种建议分别得到 `'fix'`、`'no_fix'`、`'no_fix'`、`undefined`。
- `fix 草稿三段`：`ScriptedLlm` 脚本返回 `use('submit_reply', { root_cause: 'A', after_fix: 'B', qa_suggestions: ['C1', 'C2'] })` → 结果等于 `'## Root cause\nA\n\n## After the fix\nB\n\n## QA suggestions\n- C1\n- C2'`；请求里的 system 含 `English`，user prompt 含报告正文和 `kind: fix`，`tools` 只有 `submit_reply`。
- `no_fix 草稿一段`：返回 `{ reason: 'R' }` → `"## Why this doesn't need a fix\nR"`。
- `缺字段时报错`：kind 为 fix 但只给 `{ root_cause: 'A' }` → 第一次 parse 失败后模型拿到错误再提交；脚本第二次仍缺 → `createReplyDrafter` rejects（沿用 `runAgent` 的失败行为，断言 rejects 即可）。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL（`src/reply/draft.ts` 不存在）

- [ ] **Step 3: 实现 `createReplyDrafter`**

用 `runAgent({ tools: [], finish: { spec: SUBMIT_REPLY_TOOL, parse }, limits: { maxTurns: 3, maxInputTokens: 200_000, maxTokensPerTurn: 2_000 } })`。系统提示词要点（英文输出）：写给 PM / QA；不出现文件路径、代码、函数名；每段 1-3 句；QA 建议 2-5 条短句；After the fix 描述修好后的表现，不说已修复 / 已部署；no_fix 时说明不修的原因（defer 时写现在不修的原因和什么情况下会再看）。用户提示词包含 `kind: <kind>`、卡片摘要字段和报告正文（截断到 20_000 字）。

- [ ] **Step 4: 运行确认通过**

Run: `npm run typecheck && npm test`
Expected: 全部 PASS（含原有 agent 测试）

- [ ] **Step 5: 提交**

```bash
git add src/reply/draft.ts test/scriptedLlm.ts test/agent.test.ts test/reply.test.ts
git commit -m "feat: draft english jira replies from triage reports"
```

---

### Task 3: 回复流程编排 + 状态存储

**Files:**
- Create: `src/reply/flow.ts`
- Modify: `src/store.ts`（`IssueRecord` 新字段）
- Test: `test/reply.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 `JiraClient.addComment / transitionTo / commentUrl`、`textToAdf`；Task 2 `ReplyDrafter`、`defaultReplyKind`、`ReplyKind`
- Produces:
  - `store.ts`：`IssueRecord` 新增 `triage?: TriageSummary & { reportFile?: string }`（`reportFile` 为绝对路径）、`replyDraft?: ReplyDraftRecord`；`interface ReplyDraftRecord { kind: ReplyKind; text: string; channel: string; ts: string; sentAt?: string; commentUrl?: string }`；`decision` 类型改成 `Decision | 'close' | 'pending'`（兼容旧记录）。
  - `interface ReplyUi { post(text: string): Promise<{ channel: string; ts: string }>; showDraft(ref: { channel: string; ts: string }, d: ReplyDraftRecord, issueKey: string): Promise<void>; askKind(issueKey: string): Promise<void>; say(text: string): Promise<void> }`
  - `createReplyFlow(opts: { store: Store; jira?: JiraClient; drafter?: ReplyDrafter; readReport?: (file: string) => Promise<string> }): ReplyFlow`
  - `interface ReplyFlow { start(issueKey: string, ui: ReplyUi): Promise<void>; generate(issueKey: string, kind: ReplyKind, ui: ReplyUi): Promise<void>; switchKind(issueKey: string, ui: ReplyUi): Promise<void>; saveEdit(issueKey: string, text: string, ui: ReplyUi): Promise<void>; send(issueKey: string, ui: ReplyUi): Promise<string> }`
    - `start`：无 `triage` → `ui.say('还没有 KEY 的分析结果，先私信发「分析 KEY」')`；`defaultReplyKind` 为 `undefined` → `ui.askKind`；否则 `generate`。
    - `generate`：`ui.post('✍️ 正在生成回复…')` 拿 ref → 读报告（失败当空字符串）→ `drafter` → 存 `replyDraft` → `ui.showDraft(ref, …)`。没有 `drafter` 时 `ui.say('AI 未启用…')`。
    - `switchKind`：用另一种 kind 重新 `generate`，替换原草稿记录。
    - `saveEdit`：`text.trim()` 为空抛 `Error('草稿不能为空')`；否则更新 `replyDraft.text` 并 `ui.showDraft` 原 ref。
    - `send`：已有 `sentAt` → 直接返回 `'已经发送过了'`，不调 Jira；否则 `addComment(textToAdf(text))`，kind 为 fix 时 `transitionTo(key, 'In Progress')`；记录 `sentAt` / `commentUrl`，`ui.showDraft` 刷新；返回线程里要说的话：`moved` → `'✅ 已发到 Jira，状态改为 In Progress'`，`already` → `'✅ 已发到 Jira（状态已经是 In Progress）'`，`unavailable` → `'✅ 已发到 Jira。⚠️ 工作流里没有到 In Progress 的转换，状态没改'`，no_fix → `'✅ 已发到 Jira'`；每种都在末尾附 `commentUrl`。没有 `jira` 时抛 `Error('Jira 未启用')`。

- [ ] **Step 1: 写失败的测试**（用临时目录的 `Store`、`FakeJira`、假 drafter `async ({ kind }) => kind === 'fix' ? '## Root cause\nA' : "## Why this doesn't need a fix\nR"`、记录调用的假 `ReplyUi`）
- `没有分析结果时提示先分析`：`say` 收到含 `分析 B2C-1` 的文字，drafter 没被调用。
- `need_info 先让你选模版`：`askKind` 被调用一次，没有生成。
- `报告文件缺失时只用摘要生成`：`triage.reportFile` 指向不存在的路径 → `showDraft` 被调用，drafter 收到 `report === ''`。
- `发送 fix 草稿：评论 + In Progress`：返回值以 `'✅ 已发到 Jira，状态改为 In Progress'` 开头；FakeJira 评论数 1、状态 `In Progress`；`replyDraft.sentAt` 已设置。
- `发送 no_fix 草稿不改状态`：状态仍是 `To Do`。
- `没有转换时仍然发评论`：`fake.transitions = []` → 评论数 1，返回值含 `没有到 In Progress 的转换`。
- `重复发送只发一次`：连调两次 `send`，评论数仍为 1，第二次返回 `'已经发送过了'`。
- `保存空草稿报错`：`saveEdit(k, '   ', ui)` rejects `/不能为空/`；`saveEdit(k, 'new', ui)` 后 `replyDraft.text === 'new'`。
- `换模版`：fix 草稿上 `switchKind` 后 `replyDraft.kind === 'no_fix'`。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL（`src/reply/flow.ts` 不存在）

- [ ] **Step 3: 实现 `createReplyFlow` 和 `store.ts` 类型改动**

`readReport` 默认 `(f) => readFile(f, 'utf8')`。

- [ ] **Step 4: 运行确认通过**

Run: `npm run typecheck && npm test`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/reply/flow.ts src/store.ts test/reply.test.ts
git commit -m "feat: orchestrate reply drafting and sending to jira"
```

---

### Task 4: Slack 按钮、草稿消息、编辑对话框 + 接线 + 文档

**Files:**
- Modify: `src/types.ts`（`Decision = 'fix' | 'defer' | 'reply'`，`DECISION_LABEL.reply = '回复'`）
- Modify: `src/slack/blocks.ts`
- Modify: `src/slack/app.ts`
- Modify: `src/index.ts`
- Modify: `CLAUDE.md`、`docs/decisions.md`、`docs/status.md`、`README.md`（如有按钮说明）
- Test: `test/units.test.ts`（blocks）

**Interfaces:**
- Consumes: Task 3 `createReplyFlow`、`ReplyUi`、`ReplyDraftRecord`；Task 2 `REPLY_KIND_LABEL`、`createReplyDrafter`
- Produces（`blocks.ts`）:
  - `ACTION_IDS` = `{ fix: 'triage_fix', defer: 'triage_defer', reply: 'triage_reply' }`；另导出 `LEGACY_CLOSE_ACTION = 'triage_close'`
  - `REPLY_ACTIONS = { send: 'reply_send', edit: 'reply_edit', switch: 'reply_switch', chooseFix: 'reply_choose_fix', chooseNoFix: 'reply_choose_no_fix' }`；`REPLY_EDIT_VIEW = 'reply_edit_view'`
  - `replyDraftBlocks(issueKey: string, d: ReplyDraftRecord): KnownBlock[]` — 标题 `💬 回复草稿（${REPLY_KIND_LABEL[kind]}）`；正文把 `## X` 转成 `*X*`、`- ` 转成 `• `，经 `clip()`；未发送时按钮 `📤 发送到 Jira`（primary，confirm 对话框：fix 时写明"会同时把状态改成 In Progress"）、`✏️ 编辑`、`🔁 换成「另一种」`；已发送时换成 context `✅ 已发送到 Jira · <commentUrl|查看评论> · 时间`。按钮 value 为 `JSON.stringify({ issueKey })`。
  - `kindChooserBlocks(issueKey: string): KnownBlock[]` — 一句说明 + 两个按钮（需要修复 / 不需要修复）。
  - `replyEditView(issueKey: string, text: string): View` — `callback_id: REPLY_EDIT_VIEW`，`private_metadata: issueKey`，一个多行 `plain_text_input`（`block_id: 'draft'`, `action_id: 'text'`, `initial_value: text`, `max_length: 3000`）。
- Produces（`app.ts`）: `onReply(flow: ReplyFlow): void` — 注册 `REPLY_ACTIONS` 各按钮、`REPLY_EDIT_VIEW` 提交、legacy `triage_close`（回线程 `「关闭」已经去掉了，用「回复」写不修复的理由`）。所有入口校验 owner；`ReplyUi` 用 `client.chat.postMessage({ thread_ts: 卡片 ts })` / `chat.update` / `postEphemeral` 实现。`saveEdit` 抛错时用 `ack({ response_action: 'errors', errors: { draft: message } })`。
- 「回复」按钮点击后**不**把卡片按钮行换成"已决定"（之后还能点修复 / 暂缓）；修复 / 暂缓保持原行为。

- [ ] **Step 1: 写失败的测试**（`test/units.test.ts`，只测纯函数）
- `卡片按钮是修复 / 暂缓 / 回复`：`triageBlocks(summary)` 的 actions 块 `action_id` 依次为 `triage_fix`、`triage_defer`、`triage_reply`，没有 `triage_close`。
- `草稿块截断但保留完整文本`：`text` 为 5000 字的 `replyDraftBlocks` 所有 section 文本长度 ≤ 3000；传入的 `d.text` 未被修改。
- `已发送草稿没有按钮`：`sentAt` 有值时没有 `actions` 块，context 含 `已发送到 Jira`。
- `编辑对话框带上草稿`：`replyEditView('B2C-1', 'abc')` 的 `private_metadata === 'B2C-1'`，输入框 `initial_value === 'abc'`。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL

- [ ] **Step 3: 实现 blocks / app / types**

- [ ] **Step 4: 接线 `index.ts`**

- 把 `JiraClient` 的创建从 `setupJira()` 提到模块顶层（`jiraEnabled` 时创建），`setupJira` 复用它。
- `handleChange` 分析成功后 `store.update` 写入 `rec.triage = { ...summary, reportFile: resolve(summary.reportPath) }`（`reportPath` 存在时）。
- `const replyFlow = createReplyFlow({ store, jira, drafter: llm ? createReplyDrafter({ llm, model: config.ANALYSIS_MODEL }) : undefined })`；`onReply(replyFlow)`；`onDecision('reply', …)` 调 `replyFlow.start`。BedrockClient 实例提成 `const llm` 供分析和草稿共用。删掉 `onDecision('close', …)`，`recordDecision` 参数类型改成 `'defer'`。

- [ ] **Step 5: 更新规则和文档**

- `CLAUDE.md` 安全约定：`transition/comment on Jira` 改成 "comment on or transition Jira except when the owner clicks 「发送到 Jira」 (comment + move to In Progress only)"；Layout 加 `reply/draft.ts`、`reply/flow.ts`。
- `docs/decisions.md` 追加 `## 10. 回复按钮：草稿确认后才写 Jira`（日期 2026-12-08；去掉「关闭」；只允许发评论和改到 In Progress；为后续自动修复复用）。
- `docs/status.md` 待办 / 下一步更新；`README.md` 里按钮说明（如有）同步。

- [ ] **Step 6: 验证**

Run: `npm run typecheck && npm test`
Expected: 全部 PASS。
手动验证（Slack 审批通过、有可用模型之后才能做，本次不做）：点回复 → 草稿 → 编辑 → 发送，Jira 上看到格式正确的评论、状态变成 In Progress。

- [ ] **Step 7: 提交**

```bash
git add src/types.ts src/slack/blocks.ts src/slack/app.ts test/units.test.ts CLAUDE.md docs/decisions.md docs/status.md README.md docs/superpowers
# index.ts：只暂存本任务的 hunk（见 Global Constraints）
git commit -m "feat: replace close with reply button and send drafts to jira"
```
