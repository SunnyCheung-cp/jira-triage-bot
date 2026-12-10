import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import type { Exec } from '../fix/exec.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';

/** 日报：收集你今天做了什么（只读），起草一份，你在私信卡片上决定怎么发 */

export interface DayActivity {
  /** 上海时区的日期 YYYY-MM-DD */
  date: string;
  commits: { repo: string; sha: string; subject: string; refs: string }[];
  prs: { repo: string; number: number; title: string; state: string; url: string }[];
  issues: { key: string; summary: string; status: string }[];
  /** 机器人今天替你做的事（自动驾驶记录） */
  bot: string[];
}

const TIMEOUT = 30_000;

/** 每个仓库里你今天的提交（所有分支）。只跑 git config / git log */
export async function collectCommits(exec: Exec, workspaceDir: string, repos: string[], date: string): Promise<DayActivity['commits']> {
  const out: DayActivity['commits'] = [];
  for (const repo of repos) {
    const dir = `${workspaceDir}/${repo}`;
    const email = (await exec('git', ['-C', dir, 'config', 'user.email'], { cwd: workspaceDir, timeoutMs: TIMEOUT })).stdout.trim();
    if (!email) continue;
    const r = await exec(
      'git',
      ['-C', dir, 'log', '--all', `--since=${date}T00:00:00+08:00`, `--until=${date}T23:59:59+08:00`, `--author=${email}`, '--format=%h|%s|%D'],
      { cwd: workspaceDir, timeoutMs: TIMEOUT },
    );
    if (r.code !== 0) continue;
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      const [sha, subject, ...refs] = line.split('|');
      out.push({ repo, sha: sha!, subject: subject ?? '', refs: refs.join('|') });
    }
  }
  return out;
}

const SUBMIT_DEVLOG_TOOL: ToolSpec = {
  name: 'submit_devlog',
  description: "Submit today's devlog draft (Markdown).",
  inputSchema: { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'] },
};

export async function draftDevlog(o: { llm: LlmClient; model: string; day: DayActivity; examples: string[]; onUsage?: (u: Usage) => void }): Promise<string> {
  const d = o.day;
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- (none)');
  const result = await runAgent({
    llm: o.llm,
    model: o.model,
    system:
      "You write Sunny's daily devlog for the team channel. Follow the format, headings and tone of the example devlogs exactly. Describe outcomes, not files. Merge items of the same Jira ticket. Do not invent work that is not in the data; if something is unclear, leave it out.",
    prompt: [
      `Date: ${d.date}`,
      '',
      '## Commits today',
      list(d.commits.map((c) => `${c.repo}@${c.sha} ${c.subject}${c.refs ? ` (${c.refs})` : ''}`)),
      '',
      '## PRs touched today',
      list(d.prs.map((p) => `${p.repo} PR #${p.number} ${p.title} — ${p.state} ${p.url}`)),
      '',
      '## Jira issues updated today',
      list(d.issues.map((i) => `${i.key} ${i.summary} — ${i.status}`)),
      '',
      '## What the assistant did for Sunny today',
      list(d.bot),
      '',
      '## Recent devlogs (follow this format)',
      o.examples.map((e) => e.slice(0, 4000)).join('\n\n---\n\n') || '(none)',
      '',
      'Write the devlog for this date and call submit_devlog.',
    ].join('\n'),
    tools: [],
    finish: { spec: SUBMIT_DEVLOG_TOOL, parse: (x) => z.object({ markdown: z.string().min(1) }).parse(x) },
    limits: { maxTurns: 2, maxInputTokens: 80_000, maxTokensPerTurn: 3_000 },
    onUsage: o.onUsage,
  });
  return result.output.markdown.trim();
}

/** 定时发的时间：当天 18:30（上海 = UTC+8）的 unix 秒；已经过了返回 undefined */
export function scheduleAt(date: string, now: Date): number | undefined {
  const at = Date.parse(`${date}T18:30:00+08:00`);
  return at > now.getTime() ? at / 1000 : undefined;
}

/** 发到频道前：Markdown 标题 / 粗体 / 列表 → Slack mrkdwn */
export function toSlackText(md: string): string {
  return md
    .split('\n')
    .map((l) =>
      l
        .replace(/^#{1,6}\s+(.*)$/, '*$1*')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/^(\s{2,})[-*]\s+/, '$1◦ ')
        .replace(/^[-*]\s+/, '• '),
    )
    .join('\n');
}
