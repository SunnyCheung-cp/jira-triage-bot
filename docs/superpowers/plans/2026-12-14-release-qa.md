# Release QA 用例 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** `/release` 写出带 QA 用例的 release 文档；机器人解析用例、staging 部署后自动跑 `auto:*` 用例、回填结果、把用例带进「请验证」评论、在看板和上线检查里显示通过率。
**Architecture:** 纯函数解析 / 回填（`src/qa/cases.ts`），在 `career-e2e-testing` 目录里用 `node -e` 跑的验证脚本（`src/qa/runner.ts`，复用那里的 Playwright、`createEventCapture`、`blockProductionTraffic`），index 接线。
**Tech Stack:** TypeScript ESM、node:test；不加依赖。
**Spec:** `docs/superpowers/specs/2026-12-14-release-qa-design.md`

## Global Constraints
- 自动用例只访问 `https://staging.careertakes.ai`（脚本里再用 E2E 的 `resolveTargetUrl` / `blockProductionTraffic` 把关），不登录、不提交表单、不点按钮。
- 验证脚本只拿 `PATH`、`HOME`、`QA_RUNS`（JSON）三个环境变量。
- 机器人只改文档里 `## QA cases` 表的 `Result` 列，按 ID 定位；其它内容逐字节不变。
- 不调模型；提交前 typecheck + test 通过；Conventional Commits 一行；不动 index.ts 里 owner 的代理代码。

## Review Focus
1. 表格里单元格带 `\|`、行尾没有 `|`、表格后面还有别的小节 → 解析和回填都不乱。
2. 回填时 Sunny 刚删了一行 / 加了一行 → 只改还在的 ID，其它不动。
3. `Stage` 是 `-` → 不加 `?promo_stage=`；路径已经带 `?` → 用 `&` 拼。
4. 页面 5xx / 超时 → 这条用例 ❌，不影响别的用例。
5. 文档找不到 / 没有 `## QA cases` → 跑用例时说清楚，上线检查提醒。

---

### Task 1: 用例解析和回填 — `src/qa/cases.ts`、`test/qaCases.test.ts`
- `parseQaDoc(md): { release?: string; cases: QaCase[]; errors: string[] }`：`Release: B2C-xxxx` 行；`## QA cases` 下第一张表；列按表头名找（大小写不敏感）。
- `QaCase { id; ticket; title; steps; expected; stages: (1|2|3|4)[]; devices: ('desktop'|'phone')[]; check: Check; result: string }`，
  `Check = { kind: 'manual' } | { kind: 'page'; path; texts: string[] } | { kind: 'event'; path; event; params: { name; value? }[] }`；格式不对的进 `errors`（带 ID）。
- `expandRuns(c): QaRun[]`：每个 stage × device 一次；`url = STG + path + (stage ? (path 有 ? ? '&' : '?') + 'promo_stage=' + stage : '')`；`width` 1440 / 390。
- `writeResults(md, results: Record<id, string>): { md; missing: string[] }`：只替换对应行的 Result 格子。
- 测试：三种 Check、转义的 `|`、stage `-`、路径带 `?`、坏格式进 errors；回填只改 Result 列、删掉的 ID 进 missing、其它行逐字节不变。

### Task 2: 验证脚本 — `src/qa/runner.ts`、`test/qaRunner.test.ts`
- `RUNNER_SCRIPT`：读 `QA_RUNS`，每个 run 新开 context（`isMobile` + 390 宽 for phone），`blockProductionTraffic`、`createEventCapture().attach`，`goto(url, { waitUntil: 'networkidle', timeout: 45s })`，
  page：状态 < 400 且每段文字都在 `document.body.innerText` 里；event：等 5s 内出现事件、参数齐（给了值就比对）；失败截图到 `QA_SHOTS` 目录；最后一行打印 JSON 结果。
- `runQa(exec, e2eDir, runs, shotsDir): Promise<QaRunResult[] | undefined>`（env 只给 PATH / HOME / QA_RUNS / QA_SHOTS，超时 15 分钟）。
- `caseResults(cases, runResults, tag, date): Record<id, string>`：一条用例所有 run 都过才 `✅ <date> <tag>`，否则 `❌ <date> <第一个失败原因>`；manual 不出现。
- `qaSummary(cases, results): string`：线程里的一段话（通过 N / M，失败的列出 ID、单号、原因）。
- 测试：env 只有那四个；聚合规则；摘要文字。

### Task 3: 接线 — `src/index.ts`、`src/deploy/flow.ts`（已有 afterStaging）、`src/followup/followup.ts`、`src/release/checklist.ts`、`src/release/board.ts`
- `findReleaseDoc(dir, key)`：`<WORKSPACE>/docs/releases/**/*.md` 里 `Release:` 等于 key 的第一份。
- staging 部署后（E2E 之后）跑全部 `auto:*`，回填、发摘要；私信 `跑用例` / `跑用例 B2C-xxxx`。
- 手动用例：看板刷新时，子单到 QA PASSED / IN PROD / Closed，就把它的 `manual` 用例回填 `✅ QA <date>`（Result 为空时）。
- `stagingComment(deploys, qaNotes, cases?)`：追加 `Test cases:` 列表（ID、Case、Expected、Stage、Device、直达链接）。
- 上线检查加「QA 用例都通过了」：有 ❌ 或空 → bad；没有文档 / 没有用例的子单 → bad 并列出。看板标题下加一行「用例 通过 N / M」。

### Task 4: 工作区 — `.claude/commands/release.md`、`CLAUDE.md`、`.claude/commands/review.md`
- `/release <KEY>`：收集 → 分析 → 写文档（`Release:` 行 + `## QA cases` 表，格式按 spec 第 2 节）→ 列待确认问题后停下。
- 工作区 CLAUDE.md 的 Working agreement 加一条；`/review` 的 Correctness 加一条。
