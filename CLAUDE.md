# jira-triage-bot

Personal Slack bot: Jira update → Claude Agent analysis → Slack DM with Fix / Defer / Reply buttons →
on Fix (or automatically when `AUTO_FIX=true` and the gate passes), fix in a git worktree, run checks,
push a `fix/<KEY>-*` branch, open a PR and comment on Jira. Single user (the owner), runs on
the owner's Mac. Plan and milestones: `docs/PLAN.md` — keep its milestone table and README checklist
current.

## Stack

Node 24 (official tarball in `~/.local/node24`, bot-only — `scripts/start.sh` and `npm run dev/start/test` put it
first on PATH; the global Homebrew node 23.4 stays for the other repos; `node:sqlite` + FTS5 need 24) · TypeScript (ESM, `NodeNext`, run with `tsx`, no build step) · `@slack/bolt` Socket Mode ·
`zod` config · `pino` logs · own agent loop on the Bedrock Converse API (API-key auth, no AWS SDK, no
Claude Agent SDK). No scheduler dependency: the digest is an in-process 60 s check. State is a JSON file, not SQLite (single user; revisit if that changes).

## Layout

```
src/
├── index.ts          # entry: start Slack, wire handlers
├── config.ts         # env parsing (zod); exits with a readable error
├── logger.ts
├── types.ts          # Decision, TriageSummary
├── store.ts          # JSON state (data/state.json), atomic writes
├── queue.ts          # serial queue — one job at a time
├── jira/client.ts    # REST v3 (search/jql, issue, changelog, comment, transitions), Basic auth
├── jira/changes.ts   # pure: what counts as a meaningful change
├── notify/notice.ts  # routeChange (notice vs analyze), notice lines, thread continuation, latest activity
├── release/board.ts  # release board text grouped by workflow status
├── release/checklist.ts # launch checklist (staging up to date, prod env equal across repos, sale window back to prod, QA, open PRs) + 7/3/1-day reminders
├── qa/*.ts           # release QA cases: parse / expand / write back Result (cases.ts), find the release doc (doc.ts), STG runner via the e2e tool's Playwright (runner.ts)
├── release/todo.ts   # my follow-up list (decide / waiting on others / fixing / deferred / mine) + nudge text
├── deploy/*.ts       # deploy cards: status vs tags (deploy.ts), prechecks (env via S3, typecheck, ESLint), tag → CircleCI → smoke (run.ts), flow + cards (flow.ts), CircleCI log + AI explanation
├── devlog/devlog.ts  # daily devlog: collect today's commits / PRs / Jira / bot log (read-only), draft, Markdown → mrkdwn
├── learn/learn.ts    # edit log (AI draft vs sent), rule proposals, append to the jira-reply skill
├── followup/*.ts     # PR follow-up: gh reads (gh.ts), loop (followup.ts), review-feedback agent (agent.ts)
├── autopilot/*.ts    # judge agent → decideAction policy → reply / fix / ask / fyi; action log; 12:00 / 18:00 summary; Friday 18:00 weekly review (weekly.ts)
├── assistant/*.ts    # DM chat assistant: read-only Jira/local tools + submit_answer with proposed actions
├── jira/scope.ts     # effectiveScope: base JQL OR children of the watched release (`监控 KEY`)
├── jira/watcher.ts   # poll loop, baseline, catch-up, triggerIssue(), enqueueJob() (same serial queue)
├── jira/webhook.ts   # optional receiver (TRIGGER_MODE=webhook)
├── llm/types.ts      # provider-neutral message/tool types (Converse-shaped)
├── llm/bedrock.ts    # Bedrock Converse client, prompt-cache points, retries
├── llm/deepseek.ts   # DeepSeek (OpenAI-compatible chat/completions + function calling) client
├── llm/models.ts     # MODELS catalog (keep docs/models.md in sync), providerOf, RoleClient routing per role
├── agent/tools.ts    # read-only tools + Workspace path guard
├── agent/loop.ts     # tool-use loop with turn/token limits and a finish tool
├── agent/writeTools.ts # fix-agent tools: edit_file / write_file (resolveForWrite deny list) + run_checks
├── fix/gate.ts       # auto-fix gate (pure) + evaluateAutoFix (reads the local branch)
├── fix/repos.ts      # per-repo typecheck commands, FIX_BASE_<REPO> parsing
├── fix/exec.ts       # execFile wrapper with timeouts (no shell)
├── fix/git.ts        # worktree / branch / push helpers
├── fix/checks.ts     # typecheck baseline vs after, ESLint on changed files
├── fix/plan.ts       # planReasons: when to show a plan card before fixing
├── fix/brief.ts      # hand-off brief for fixing it yourself (code links, Claude Code starter line)
├── fix/review.ts     # AI review of the worktree diff before the PR (team /review checklist)
├── fix/prompts.ts    # fix prompts, submit_fix schema, PR body
├── fix/pipeline.ts   # worktree → agent → checks → commit → push → PR → Jira comment; resetInterruptedFixes
├── budget/pricing.ts # $/MTok per model family, costUsd, MODEL_PRICES parsing
├── budget/budget.ts  # daily USD budget: record / blockedReason / alerts at 80% and 100%
├── budget/usage.ts   # per-day usage history (90 days: USD by kind / model, tokens, calls), 「用量」 report, CSV export
├── crash.ts          # uncaught error → DM → exit 1 (launchd restarts)
├── envBool.ts        # true/false env parsing (empty = default)
├── digest/schedule.ts # pure: Shanghai date, isDigestDue (weekdays ≥ 10:00, once a day)
├── digest/digest.ts  # digest groups + text, createDigest (maybeSend / sendNow)
├── triage/analyze.ts # prompts, submit_triage schema, report file, TriageSummary
├── reply/draft.ts    # English Jira reply drafts (submit_reply, fix / no_fix templates)
├── reply/flow.ts     # reply flow: draft → edit / switch → send comment (+ In Progress)
├── slack/app.ts      # Bolt app, owner DM, decision actions, onDecision()/onReply()/onCommand()
├── slack/blocks.ts   # Block Kit builders
└── scripts/          # one-off scripts (demo card)
scripts/              # launchd agent (com.sunny.jira-triage-bot.plist) + start.sh — the owner installs it
test/                 # node:test via tsx; FakeJira mocks Jira, ScriptedLlm mocks the model
```

## Rules

- `npm run typecheck` and `npm test` must pass before every commit. New Jira behaviour gets a test
  against `test/fakeJira.ts` — no real tokens in tests.
- Only `index.ts` and `slack/*` may import `config.ts` (it validates Slack env and exits); `jira/*`,
  `store.ts`, `queue.ts`, `agent/*`, `fix/*` and `reply/*` take settings as options so tests run without a `.env`.
- Every tool path goes through `Workspace.resolve()` (realpath + root check + secret-file deny list).
  Tools never spawn a shell: `execFile` with an args array only. New tools or git args need a test in
  `test/agent.test.ts` proving the unsafe variant is rejected.
- `undici` is pinned to `^7` on purpose: Bolt accepts 7 or 8, but undici 8 needs Node ≥ 22.19 and
  crashes on older Node (`createZstdDecompress` undefined). Don't bump it without checking Node.
- ADF sent to Jira must be `{ version: 1, type: 'doc', content }` — `version` top-level, no `attrs` on `doc`
  (Jira answers `400 INVALID_INPUT` otherwise). `FakeJira` doesn't validate ADF, so cover new ADF shapes with a
  unit test on `textToAdf`'s output.
- Import Block Kit types from `@slack/types` (Bolt does not re-export `KnownBlock`).
- Only `SLACK_OWNER_USER_ID` may trigger actions; non-owners get an ephemeral refusal. Commands and chat only run in the
  owner's DM (`channel_type === 'im'`) — channel messages are only scanned for "someone @-mentioned the owner".
- Talking in the DM thread of a channel draft card runs assistant mode `redraft`: its `slack_reply` replaces the draft
  text and the card is updated in place — the owner still sends it with the card's button. The assistant never claims it
  can post to Slack itself.
- Channel answers (`app_mention`, assistant mode `colleague`) are read-only: actions are always dropped, and the prompt
  forbids commitments on the owner's behalf. Drafts for messages that @ the owner are only posted after the owner clicks.
- Secrets live only in `.env` (git-ignored); add every new variable to `.env.example` and `config.ts`.
- Safety contract for the fix agent (M4): the model only gets read-only tools plus `edit_file` /
  `write_file` / `run_checks` inside `<DATA_DIR>/worktrees/<KEY>/`. It cannot push, run any git write
  command, run `gh`, or touch Jira. Writes are refused for lock files, `.env*` / keys, anything under
  `node_modules` or `.git`, ESLint / `tsconfig*.json` / `package.json` / lint-staged configs, `.husky/`,
  CI / deploy config (`.circleci/`, `.github/`, `netlify.toml`) and any path segment starting with `-`.
  The rules live once in `isProtectedPath()` (`agent/tools.ts`): `resolveForWrite` applies it to the lexical
  and real paths, and the pipeline re-checks every changed file at 「提交」 and refuses to commit. ESLint gets
  files as `./<path>` so a file name can never be parsed as an option.
  The main checkout is never switched or modified (work happens in a worktree from the base branch).
  Follow the target workspace's `CLAUDE.md` (`/Users/cpuser/Desktop/office/project/career/CLAUDE.md`).
- Bot code (not the model) commits, then pushes only the `fix/<KEY>-*` branch it created in this run —
  never an existing branch, no merge, no force push — and opens the PR with `gh`. The one exception is PR follow-up
  (`followup/*`, `PR_FOLLOWUP`): for a PR the bot opened (`fix.status = pr_opened`), review feedback from a repo
  OWNER / MEMBER / COLLABORATOR other than the PR author (bots — `[bot]`, `app/*`, `is_bot` — never count) runs the
  follow-up agent (same tools and write rules as the fix agent) in a **detached** worktree of `origin/fix/<KEY>-*`
  (no local branch is created or deleted in the main checkout); checks must pass, then it pushes with
  `HEAD:refs/heads/<that branch>` (fast-forward only) and answers on the PR with `gh pr comment`. At most
  `MAX_FOLLOWUP_ROUNDS` rounds per PR, then new feedback goes to the owner.
- Before any fix (auto or owner-requested), `planReasons` (`fix/plan.ts`) decides whether to ask first: ≥ 2 `fixOptions`,
  effort ≥ M, risk ≥ 中, several repos or `sensitive` → a plan card (`planCardBlocks`). Choosing an option fixes with that
  option (`fixer.fix(key, ui, { plan })`, no gate; saved as `plan.chosen` and reused on retries) and moves a
  `new`-category issue to `In Progress` once the fix is queued (a card is only marked used when its action started); 「💬 写意见」 re-runs
  the analysis with the feedback; 「🙋 我自己修」 sends the hand-off brief.
- Hand-off brief (`fix/brief.ts`, no model call) → `data/briefs/<KEY>.md` + the thread. For issues with a brief, follow-up
  looks for the owner's own `fix/<KEY>-*` PR (`findOwnerPr`: open and created after the brief, or merged after it; branches
  of earlier fixes excluded — the bot's PRs use the same gh login) and adopts it as `fix.adopted`: merge / STG are followed as
  usual, but review feedback is only forwarded — the bot never pushes to the owner's branch.
- AI review before the PR (`fix/review.ts`, `FIX_REVIEW`): the analysis model (not the fix model) gets read-only tools, the
  worktree diff, the analysis / chosen plan and `<WORKSPACE_DIR>/.claude/commands/review.md`. Critical / Important findings
  go back to the fix agent, at most `MAX_REVIEW_FIXES` rounds; still failing → no commit, no push, no PR, fix `failed`
  (worktree kept) plus a brief and a retry button. A passing review adds `## AI review` to the PR body.
- Auto-fix needs the gate to pass (`fix/gate.ts`: recommendation fix, confidence 高, effort S, risk 低, one repo in
  `REPO_CHECKS`, local branch == base, assigned to me, no running / pr_opened / failed record). With the autopilot on
  (`AUTOPILOT=true`, default) the judge decides when to try a fix and the gate is the only switch; `AUTO_FIX` only
  controls the legacy path (autopilot off / no judge). A failed gate becomes a decision card.
- Autopilot (`autopilot/*`): the judge only gets read-only tools and returns a plan; `decideAction` (pure, tested)
  decides what really runs. Never let the model's own `kind` bypass it — commitments, non-高 confidence, pause,
  >2 auto replies/day/issue and non-B2C projects always become a decision card.
- The chat assistant (`assistant/*`) only gets read-only tools. Its proposed comments become reply drafts
  (`createDraft`, kind `custom`), proposed transitions and fixes become confirm buttons (fix → `queueManualFix`, same path as a decision-card fix); nothing writes Jira until
  the owner clicks. Changes default to light notices (`notify/notice.ts`); only `routeChange` → analyze runs the model.
- QA bounce (`isBounce`: status moves from In STG or later back to a known earlier workflow status — Done / Won't Do
  don't count) always notifies at once, archives the old fix into `fixHistory` (`archiveFix`, only when all its PRs are
  merged or closed) so the issue can be fixed again on a `fix/<KEY>-r<N>-*` branch, and tells the judge to prioritise it.
- Jira writes: (1) the owner clicks 「发送到 Jira」 on a reply draft — one comment, plus a move to
  `In Progress` for fix-type replies; (2) a fix that opened a PR — one comment with the PR links, and a
  move to `In Progress` only when the status category is `new`; (3) autopilot replies that pass `decideAction`;
  (4) PR follow-up: once every PR of a fix is merged and the newest staging tag (`STAGING_TAG_PREFIX`) contains the merge
  commit with CircleCI status `success` and the issue is still before In STG, one fixed-template comment (`stagingComment`) plus a move to `In STG` when the
  status is earlier — only with the autopilot on and a B2C issue, otherwise it becomes a reply draft; (4b) choosing an
  option on a plan card moves a `new`-category issue to `In Progress`; (5) the owner clicks
  「🎫 建单」 on a ticket the assistant drafted (`create_issue` action — from the DM chat, or the owner @-ing the bot with
  「建单」 / "create ticket" in a channel, `isTicketRequest`): one issue in B2C, parent defaults to the watched release. (6) the owner clicks 「🔄 N 个改成 In STG」 on a staging deploy result card. Nothing else writes to Jira.
- Budget: every agent run reports usage through `onUsage`; `budget.record` prices it. When
  `blockedReason()` is set, don't start analyses or fixes (reply drafts are allowed). Checks (`tsc` /
  `eslint`) run with `CHECK_ENV_KEYS` only — never pass the bot's env to commands that execute repo code.
- Jira reply wording lives in the shared skill `<WORKSPACE_DIR>/.claude/skills/jira-reply/SKILL.md` (also used by
  Claude Code's `/jira-comment`). The drafter re-reads it on every draft; change tone rules there, not in code.
  The bot only ever appends to its own section `## Learned from Sunny's edits` (`learn/learn.ts`), and only after the
  owner clicks 「✅ 写进 skill」 on a proposal. Proposals come from comparing each draft's `aiText` with what was sent
  (`editLog`); the model gets no tools, and needs `MIN_EDITS_TO_LEARN` edited drafts since the last proposal.
- User-facing Slack text is Chinese; code, comments for APIs and commits are English-or-Chinese as
  already used in the file.
- Deploy (`deploy/*`): one environment per click (「🧪 发 dev」 or 「🚀 发 staging」, never both at once; after dev the card
  offers 「⬆️ 推到 staging」 as a separate decision). The bot only creates `dev-*` / `staging-*` tags (GitHub API `git/refs`, never a local tag, never
  `prod-*`) on the release branch head (`FIX_BASE_<REPO>`) after the owner clicks a deploy card button. Prechecks run in
  a detached worktree; CircleCI statuses only count if updated after the tag was created; failures stop and ask
  (retry = a new tag on the same commit). After staging, issues from the commits that are still before In STG are listed
  and only moved when the owner clicks (only the owner's own issues). Production is always deployed by hand. A deploy card
  snapshots the commits it shows; clicks deploy exactly those (retry re-tags the failed env's commit). CircleCI is read from
  the combined commit status, matching the exact context (`ci/circleci: build-<env>-ct`). The typecheck baseline is only
  saved after an env deploys. `aws s3 cp` (read-only, env comparison) runs with the bot's environment — it executes no repo code.
- After a staging deploy, `E2E_AFTER_STAGING` runs `career-e2e-testing`'s onboarding suite (STG only, guarded by the tool)
  with a minimal env (`PATH`, `HOME`, `TARGET_URL`, `HEADLESS` — never the bot's secrets) and posts the analytics result in
  the deploy thread. The bot never edits that repo.
- QA cases (`qa/*`): the release doc (`docs/releases/**/*.md` with `Release: <KEY>`, written by `/release`) holds a
  `## QA cases` table. After every staging deploy (and on `跑用例 [KEY]`) the bot runs the `auto:page` / `auto:event` cases
  on STG only — no login, no clicks, no form submits; the runner script runs in `career-e2e-testing` with only `PATH`, `HOME`,
  `QA_RUNS`, `QA_SHOTS` — and writes back only the `Result` cells by ID (re-reading the file first). Manual cases get
  `✅ QA` when their sub-issue passes QA. No model calls.
- Launch checklist (`上线检查`, `上线日期 YYYY-MM-DD`): read-only checks; also sent 7 / 3 / 1 days before the launch date at
  10:00 and once when every release sub-issue has passed QA. Production env files are only read (S3), never written.
- Devlog (`DEVLOG_CHANNEL`, `devlog/flow.ts`): weekdays 18:00 the bot drafts `devlog/<date>.md` and DMs a card; it only
  posts to the channel (as the bot, scheduled 18:30 or now) after the owner clicks. The file is the source of truth (long
  devlogs are edited there); a devlog that is scheduled / sent, or a file the bot didn't write, is never overwritten.
  Devlog edits are logged as kind `devlog` and never feed the jira-reply rules. The old `com.careertakes.devlog` launchd job is
  disabled so there is one draft a day.
- Commits: Conventional Commits, one-line subject, no `Co-Authored-By` / "Generated with" lines.
