import { shanghaiDate } from '../digest/schedule.js';
import type { AutopilotLogEntry, State, Store } from '../store.js';

export interface JudgeOption {
  label: string;
  action: 'reply' | 'fix' | 'defer' | 'none';
  /** action=reply：选了这个就发这段（英文） */
  reply?: string;
}

/** 判断 Agent 对一个变化给出的处理方案 */
export interface JudgePlan {
  kind: 'reply' | 'fix' | 'ask' | 'fyi';
  confidence: '高' | '中' | '低';
  /** 是否涉及表态：承诺时间、改需求、关闭 / 不修、把工作推给别人 */
  commitment: boolean;
  /** 一句中文：发生了什么、打算怎么处理 */
  summary: string;
  /** kind=reply：要发的英文回复（也作为问你时的建议回复） */
  reply?: string;
  /** kind=ask：要问你的问题和选项 */
  question?: string;
  options?: JudgeOption[];
}

export interface DecideContext {
  /** AUTOPILOT 开着且没有暂停 */
  enabled: boolean;
  /** 今天已经给这个任务自动回复了几次 */
  repliesToday: number;
  /** 任务所在项目（任务号前缀） */
  project: string;
  /** 这次变化里有别人（不是你）的评论；只有这种情况才自动回复 */
  otherComment: boolean;
  /** 任务分配给你 */
  mine: boolean;
  /** 这次的评论 @ 了你 */
  mentionedMe: boolean;
  /** 任务标题、描述和这次之前就有的评论原文：回复里的链接必须在这里出现过 */
  knownText: string;
  /** 这次新评论的原文（只用于说明；不算已知内容） */
  newText?: string;
}

export const MAX_AUTO_REPLIES_PER_DAY = 2;
export const MAX_AUTO_REPLY_LENGTH = 1200;

/**
 * 回复里出现这些字眼就是在表态（时间承诺、关闭 / 不修、指派、接活），不管模型怎么标，都要先问你。
 * 宁可多问：误判只会多一张决策卡，漏判会以你的名义许诺。
 */
const COMMITMENT_PATTERNS: RegExp[] = [
  /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
  /\b(eod|eow|eta|deadline|asap)\b/i,
  /\bend of (the )?(day|week|month|sprint)\b/i,
  /\b(next|this) (sprint|release|week|month)\b/i,
  /\bin \d+ (hours?|days?|weeks?)\b/i,
  /\bwill be (done|ready|fixed|deployed|released|live|out)\b/i,
  /\b(will|should) (go out|be live|ship)\b/i,
  /\b(deploy|deploying|ship|shipping|release|releasing) (it |this )?(today|tomorrow|now)\b/i,
  /\b(won'?t|will not|not going to) (fix|do|change)\b/i,
  /\bclos(e|ing|ed)\s+(the\s+|this\s+|it\b|out\b|(issue|ticket|bug)\b)/i,
  /\b(mov(e|ing)|transition(ing)?) (it |this )?to (done|closed|resolved|qa|stg|in progress)\b/i,
  /\bresolv(e|ing)( it| this)?\b/i,
  /\b(mark(ing)?|set(ting)?) (it |this )?as (done|duplicate|resolved|won'?t fix)\b/i,
  /\bduplicate of\b/i,
  /\b(re-?)?assign(ed|ing)? (it |this )?to\b/i,
  /\bre-?assign/i,
  /\b\w+ will (take|own|pick up|handle)\b/i,
  /\bi('ll| will) (fix|handle|take|do|have|look into|follow up|update|get)\b/i,
  /\bwe('ll| will) (fix|handle|take|do|ship|release|deploy|update)\b/i,
  /\bpromise\b/i,
];
const isCommitment = (text: string) => COMMITMENT_PATTERNS.some((re) => re.test(text));
const URL_RE = /https?:\/\/[^\s)>\]|]+/gi;
const AUTO_REPLY_PROJECTS = new Set(['B2C']);

/** 模型的建议只是建议：哪些情况可以直接做，由这里的规则说了算 */
export function decideAction(plan: JudgePlan, c: DecideContext): { action: JudgePlan['kind']; why?: string } {
  if (plan.kind === 'fyi' || plan.kind === 'ask') return { action: plan.kind };
  if (!c.enabled) return { action: 'ask', why: '自动处理已暂停' };
  if (plan.commitment) return { action: 'ask', why: '涉及表态，需要你决定' };
  if (plan.confidence !== '高') return { action: 'ask', why: `把握不够（${plan.confidence}）` };
  if (plan.kind === 'reply') {
    const reply = plan.reply?.trim() ?? '';
    if (!reply) return { action: 'ask', why: '没有可发的回复' };
    if (!c.otherComment) return { action: 'ask', why: '不是有人评论，不自动回复' };
    if (!c.mine && !c.mentionedMe) return { action: 'ask', why: '别人的任务、也没 @ 你，不替你发言' };
    if (c.repliesToday >= MAX_AUTO_REPLIES_PER_DAY) return { action: 'ask', why: `今天已经自动回复 ${c.repliesToday} 次` };
    if (!AUTO_REPLY_PROJECTS.has(c.project)) return { action: 'ask', why: `${c.project} 项目不自动回复` };
    if (reply.length > MAX_AUTO_REPLY_LENGTH) return { action: 'ask', why: '回复太长，先给你看' };
    // 链接必须在任务原有内容里出现过（不含这次新评论：新评论里的链接可能是诱导回复的）；忽略大小写和结尾标点
    const known = c.knownText.toLowerCase();
    const unknown = (reply.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:!?'"]+$/, '')).filter((u) => !known.includes(u.toLowerCase()));
    if (unknown.length) return { action: 'ask', why: `回复里有任务里没出现过的链接：${unknown[0]}` };
    if (isCommitment(reply)) return { action: 'ask', why: '回复里有表态的字眼（时间 / 关闭 / 指派 / 接活等）' };
  }
  return { action: plan.kind };
}

const MAX_LOG = 500;

export function appendLog(store: Store, entry: AutopilotLogEntry): void {
  store.update((s) => {
    s.autopilotLog = [...(s.autopilotLog ?? []), entry].slice(-MAX_LOG);
  });
}

export function repliesToday(state: State, key: string, now: Date): number {
  const today = shanghaiDate(now);
  return (state.autopilotLog ?? []).filter((e) => e.key === key && e.kind === 'reply' && shanghaiDate(new Date(e.at)) === today).length;
}

export interface PendingDecision {
  plan: JudgePlan;
  channel: string;
  ts: string;
  doneAt?: string;
}

/** 点了决策卡上的选项：只认最新那张卡、没选过的，回复选项必须带自己的文字（不拿别的内容顶替） */
export function resolveOption(
  pending: PendingDecision | undefined,
  clickedTs: string,
  index: number,
): { error?: string; option?: JudgeOption; self?: boolean } {
  if (!pending) return { error: '这张卡片的信息找不到了' };
  if (pending.ts !== clickedTs) return { error: '这张卡已过期，请看这个任务最新的卡片' };
  if (pending.doneAt) return { error: '已经选过了' };
  if (index < 0) return { self: true };
  const option = pending.plan.options?.[index];
  if (!option) return { error: '选项不存在' };
  if (option.action === 'reply' && !option.reply?.trim()) return { error: '这个选项没有回复内容' };
  return { option };
}
