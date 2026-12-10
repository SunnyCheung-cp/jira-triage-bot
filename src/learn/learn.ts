import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
import type { EditLogEntry, State, Store } from '../store.js';

/** 改过的草稿攒够这么多条才提一次规则建议 */
export const MIN_EDITS_TO_LEARN = 5;
const MAX_LOG = 200;

/** skill 里机器人维护的那一节（你点了「写进 skill」才追加） */
export const LEARNED_HEADING = "## Learned from Sunny's edits";

const norm = (t: string) => t.replace(/\s+/g, ' ').trim();

/** 草稿发出时调用：记下 AI 原文和你最终发的版本（没有 AI 原文 = 你自己写的，不记） */
export function recordSend(store: Store, kind: EditLogEntry['kind'], ai: string | undefined, final: string): void {
  if (!ai?.trim()) return;
  store.update((s) => {
    const log = (s.editLog ??= []);
    log.push({ at: new Date().toISOString(), kind, ai, final, edited: norm(ai) !== norm(final) });
    if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  });
}

export function editsSince(state: State, since?: string): EditLogEntry[] {
  // 日报的改法和 Jira 回复不是一回事：不拿来学回复规范
  return (state.editLog ?? []).filter((e) => e.edited && e.kind !== 'devlog' && (!since || e.at > since));
}

const SUBMIT_RULES_TOOL: ToolSpec = {
  name: 'submit_rules',
  description: 'Submit the new writing rules (may be empty).',
  inputSchema: {
    type: 'object',
    properties: { rules: { type: 'array', items: { type: 'string' }, description: 'English, one short imperative rule each, max 5' } },
    required: ['rules'],
  },
};

const rulesSchema = z.object({ rules: z.array(z.string().min(1).max(300)).max(5) });

/**
 * 对比 AI 草稿和你改后的版本，找出反复出现的改法，写成新的回复规则。
 * 只给结束工具，不给任何读写工具；现有规范里已经有的不再提。
 */
export async function proposeRules(o: { llm: LlmClient; model: string; edits: EditLogEntry[]; skill: string; onUsage?: (u: Usage) => void }): Promise<string[]> {
  if (o.edits.length < MIN_EDITS_TO_LEARN) return [];
  const pairs = o.edits
    .slice(-30)
    .map((e, i) => `### ${i + 1} (${e.kind === 'jira' ? 'Jira comment' : 'Slack reply'})\nDRAFT:\n${e.ai.slice(0, 1500)}\nSENT:\n${e.final.slice(0, 1500)}`)
    .join('\n\n');
  const result = await runAgent({
    llm: o.llm,
    model: o.model,
    system:
      'You compare reply drafts written by an assistant with the versions Sunny actually sent, and turn the changes Sunny makes repeatedly into writing rules for future drafts.',
    prompt: `## Current writing rules\n${o.skill.slice(0, 12_000) || '(none)'}\n\n## Drafts and what Sunny sent\n${pairs}\n\nFind patterns that appear in at least two of the edits (tone, length, openings, wording, structure, what gets removed or added). Skip one-off content fixes and anything the current rules already say. Call submit_rules with at most 5 rules; an empty list is fine.`,
    tools: [],
    finish: { spec: SUBMIT_RULES_TOOL, parse: (x) => rulesSchema.parse(x) },
    limits: { maxTurns: 2, maxInputTokens: 100_000, maxTokensPerTurn: 2_000 },
    onUsage: o.onUsage,
  });
  return result.output.rules.map((r) => r.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** 把规则追加到 skill 的「Learned from Sunny's edits」一节（没有就建在末尾），重复的跳过 */
export function appendLearnedRules(skill: string, rules: string[]): string {
  const lines = skill.replace(/\s+$/, '').split('\n');
  let start = lines.findIndex((l) => l.trim() === LEARNED_HEADING);
  if (start < 0) {
    lines.push('', LEARNED_HEADING, '');
    start = lines.length - 2;
  }
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end);
  const have = new Set(section.filter((l) => l.startsWith('- ')).map((l) => norm(l.slice(2)).toLowerCase()));
  const fresh = rules.filter((r) => !have.has(norm(r).toLowerCase())).map((r) => `- ${norm(r)}`);
  // 去掉这一节末尾的空行，追加，再留一个空行给后面的小节
  let last = end;
  while (last > start + 1 && !lines[last - 1]!.trim()) last--;
  const body = lines.slice(start + 1, last);
  const head = body.some((l) => l.trim()) ? body : [''];
  const rebuilt = [...lines.slice(0, start + 1), ...head, ...fresh, ...(end < lines.length ? [''] : []), ...lines.slice(end)];
  return `${rebuilt.join('\n')}\n`;
}
