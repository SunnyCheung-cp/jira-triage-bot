# jira-triage-bot

Personal Slack bot: Jira update → Claude Agent analysis → Slack DM with Fix / Defer / Close buttons →
on Fix, edit code in the local CareerTakes repos and report the diff. Single user (the owner), runs on
the owner's Mac. Plan and milestones: `docs/PLAN.md` — keep its milestone table and README checklist
current.

## Stack

Node 20+ · TypeScript (ESM, `NodeNext`, run with `tsx`, no build step) · `@slack/bolt` Socket Mode ·
`zod` config · `pino` logs. Coming: `@anthropic-ai/claude-agent-sdk` on AWS Bedrock,
`node-cron`. State is a JSON file, not SQLite (single user; revisit if that changes).

## Layout

```
src/
├── index.ts          # entry: start Slack, wire handlers
├── config.ts         # env parsing (zod); exits with a readable error
├── logger.ts
├── types.ts          # Decision, TriageSummary
├── store.ts          # JSON state (data/state.json), atomic writes
├── queue.ts          # serial queue — one job at a time
├── jira/client.ts    # REST v3 (search/jql, issue, changelog), Basic auth
├── jira/changes.ts   # pure: what counts as a meaningful change
├── jira/watcher.ts   # poll loop, baseline, catch-up, triggerIssue()
├── jira/webhook.ts   # optional receiver (TRIGGER_MODE=webhook)
├── slack/app.ts      # Bolt app, owner DM, decision actions, onDecision()/onCommand()
├── slack/blocks.ts   # Block Kit builders
└── scripts/          # one-off scripts (demo card)
test/                 # node:test via tsx; FakeJira mocks the REST API
```

## Rules

- `npm run typecheck` and `npm test` must pass before every commit. New Jira behaviour gets a test
  against `test/fakeJira.ts` — no real tokens in tests.
- Only `index.ts` and `slack/*` may import `config.ts` (it validates Slack env and exits); `jira/*`,
  `store.ts`, `queue.ts` and future agent code take settings as options so tests run without a `.env`.
- Import Block Kit types from `@slack/types` (Bolt does not re-export `KnownBlock`).
- Only `SLACK_OWNER_USER_ID` may trigger actions; non-owners get an ephemeral refusal.
- Secrets live only in `.env` (git-ignored); add every new variable to `.env.example` and `config.ts`.
- Safety contract for the fix agent (M4): never `git push`, `reset`, `rebase`, `merge`, switch to an
  existing branch, delete files outside the target repo, deploy, or transition/comment on Jira. Stop
  and ask in the Slack thread when the target repo has uncommitted changes. Follow the target
  workspace's `CLAUDE.md` (`/Users/cpuser/Desktop/office/project/career/CLAUDE.md`).
- User-facing Slack text is Chinese; code, comments for APIs and commits are English-or-Chinese as
  already used in the file.
- Commits: Conventional Commits, one-line subject, no `Co-Authored-By` / "Generated with" lines.
