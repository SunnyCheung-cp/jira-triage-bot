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
}

export const MAX_AUTO_REPLIES_PER_DAY = 2;
const AUTO_REPLY_PROJECTS = new Set(['B2C']);

/** 模型的建议只是建议：哪些情况可以直接做，由这里的规则说了算 */
export function decideAction(plan: JudgePlan, c: DecideContext): { action: JudgePlan['kind']; why?: string } {
  if (plan.kind === 'fyi' || plan.kind === 'ask') return { action: plan.kind };
  if (!c.enabled) return { action: 'ask', why: '自动处理已暂停' };
  if (plan.commitment) return { action: 'ask', why: '涉及表态，需要你决定' };
  if (plan.confidence !== '高') return { action: 'ask', why: `把握不够（${plan.confidence}）` };
  if (plan.kind === 'reply') {
    if (!plan.reply?.trim()) return { action: 'ask', why: '没有可发的回复' };
    if (c.repliesToday >= MAX_AUTO_REPLIES_PER_DAY) return { action: 'ask', why: `今天已经自动回复 ${c.repliesToday} 次` };
    if (!AUTO_REPLY_PROJECTS.has(c.project)) return { action: 'ask', why: `${c.project} 项目不自动回复` };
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
