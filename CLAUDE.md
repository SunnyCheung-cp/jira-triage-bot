# jira-triage-bot

Personal Slack bot: Jira update → Claude Agent analysis → Slack DM with Fix / Defer / Reply buttons →
on Fix, edit code in the local CareerTakes repos and report the diff. Single user (the owner), runs on
the owner's Mac. Plan and milestones: `docs/PLAN.md` — keep its milestone table and README checklist
current.

## Stack

Node 20+ · TypeScript (ESM, `NodeNext`, run with `tsx`, no build step) · `@slack/bolt` Socket Mode ·
`zod` config · `pino` logs · own agent loop on the Bedrock Converse API (API-key auth, no AWS SDK, no
Claude Agent SDK). Coming: `node-cron`. State is a JSON file, not SQLite (single user; revisit if that changes).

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
├── jira/watcher.ts   # poll loop, baseline, catch-up, triggerIssue()
├── jira/webhook.ts   # optional receiver (TRIGGER_MODE=webhook)
├── llm/types.ts      # provider-neutral message/tool types (Converse-shaped)
├── llm/bedrock.ts    # Bedrock Converse client, prompt-cache points, retries
├── agent/tools.ts    # read-only tools + Workspace path guard
├── agent/loop.ts     # tool-use loop with turn/token limits and a finish tool
├── triage/analyze.ts # prompts, submit_triage schema, report file, TriageSummary
├── reply/draft.ts    # English Jira reply drafts (submit_reply, fix / no_fix templates)
├── reply/flow.ts     # reply flow: draft → edit / switch → send comment (+ In Progress)
├── slack/app.ts      # Bolt app, owner DM, decision actions, onDecision()/onReply()/onCommand()
├── slack/blocks.ts   # Block Kit builders
└── scripts/          # one-off scripts (demo card)
test/                 # node:test via tsx; FakeJira mocks Jira, ScriptedLlm mocks the model
```

## Rules

- `npm run typecheck` and `npm test` must pass before every commit. New Jira behaviour gets a test
  against `test/fakeJira.ts` — no real tokens in tests.
- Only `index.ts` and `slack/*` may import `config.ts` (it validates Slack env and exits); `jira/*`,
  `store.ts`, `queue.ts` and future agent code take settings as options so tests run without a `.env`.
- Every tool path goes through `Workspace.resolve()` (realpath + root check + secret-file deny list).
  Tools never spawn a shell: `execFile` with an args array only. New tools or git args need a test in
  `test/agent.test.ts` proving the unsafe variant is rejected.
- `undici` is pinned to `^7` on purpose: Bolt accepts 7 or 8, but undici 8 needs Node ≥ 22.19 and
  crashes on older Node (`createZstdDecompress` undefined). Don't bump it without checking Node.
- Import Block Kit types from `@slack/types` (Bolt does not re-export `KnownBlock`).
- Only `SLACK_OWNER_USER_ID` may trigger actions; non-owners get an ephemeral refusal.
- Secrets live only in `.env` (git-ignored); add every new variable to `.env.example` and `config.ts`.
- Safety contract for the fix agent (M4): never `git push`, `reset`, `rebase`, `merge`, switch to an
  existing branch, delete files outside the target repo, deploy, or transition/comment on Jira. Stop
  and ask in the Slack thread when the target repo has uncommitted changes. Follow the target
  workspace's `CLAUDE.md` (`/Users/cpuser/Desktop/office/project/career/CLAUDE.md`).
- Jira writes happen only after the owner clicks 「发送到 Jira」 on a reply draft: one comment, plus a
  move to `In Progress` for fix-type replies. Nothing else writes to Jira.
- User-facing Slack text is Chinese; code, comments for APIs and commits are English-or-Chinese as
  already used in the file.
- Commits: Conventional Commits, one-line subject, no `Co-Authored-By` / "Generated with" lines.
