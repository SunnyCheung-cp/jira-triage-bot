import type { FixRecord } from '../store.js';
import type { TriageSummary } from '../types.js';
import { join } from 'node:path';
import type { Exec } from './exec.js';
import { currentBranch, defaultBranch } from './git.js';
import { REPO_CHECKS } from './repos.js';

export interface GateInput {
  triage: TriageSummary;
  autoFix: boolean;
  fix?: FixRecord;
  localBranch?: string;
  base?: string;
}

export type GateResult = { ok: true; repo: string } | { ok: false; reason: string };

/**
 * 检查是否满足自动修复门槛。
 * 按 Global Constraints 的顺序检查，reason 是中文短句（卡片上显示）。
 */
export function autoFixGate(input: GateInput): GateResult {
  const { triage, autoFix, fix, localBranch, base } = input;

  // 1. recommendation === 'fix'
  if (triage.recommendation !== 'fix') {
    return { ok: false, reason: `建议是 ${triage.recommendation}，不是 fix` };
  }

  // 2. confidence === '高'
  if (triage.confidence !== '高') {
    return { ok: false, reason: `根因置信度是 ${triage.confidence}，不是高` };
  }

  // 3. effort === 'S'
  if (triage.effort !== 'S') {
    return { ok: false, reason: `工作量是 ${triage.effort}，不是 S` };
  }

  // 4. risk === '低'
  if (triage.risk !== '低') {
    return { ok: false, reason: `风险是 ${triage.risk}，不是低` };
  }

  // 5. affectedRepos.length === 1
  if (triage.affectedRepos.length !== 1) {
    return { ok: false, reason: `涉及多个仓库：${triage.affectedRepos.join('、')}` };
  }

  const repo = triage.affectedRepos[0]!;

  // 6. 仓库在检查表里
  if (!REPO_CHECKS[repo]) {
    return { ok: false, reason: `仓库 ${repo} 不在检查表里` };
  }

  // 7. 本地当前分支 === 基础分支
  if (localBranch && base && localBranch !== base) {
    return { ok: false, reason: `本地在 ${localBranch}，修复基础是 ${base}` };
  }

  // 8. 没有 running / pr_opened / failed 的修复记录
  if (fix) {
    if (fix.status === 'running') {
      return { ok: false, reason: '修复中' };
    }
    if (fix.status === 'pr_opened') {
      const url = fix.prUrls?.[0] || '';
      return { ok: false, reason: `已有 PR：${url}` };
    }
    if (fix.status === 'failed') {
      return { ok: false, reason: '上次修复失败' };
    }
  }

  // 9. AUTO_FIX 为 true (特殊：其余全满足时返回特殊消息)
  if (!autoFix) {
    return { ok: false, reason: '符合自动修复条件（AUTO_FIX 未开启）' };
  }

  return { ok: true, repo };
}

export interface EvaluateInput {
  triage: TriageSummary;
  autoFix: boolean;
  fix?: FixRecord;
  /** 按仓库配置的基础分支（FIX_BASE_*） */
  bases: Record<string, string>;
  workspaceDir: string;
  exec: Exec;
  /** 经办人是不是我；false 时只分析不自动修（监控 release 时会分析别人的任务） */
  assignedToMe?: boolean;
}

/**
 * 卡片发出前算门槛：其它条件都满足时才去读本地分支（只在单仓库、仓库在检查表里时调 git）。
 * git 出错不抛，返回不符合 + 原因，卡片照常发。
 */
export async function evaluateAutoFix(input: EvaluateInput): Promise<GateResult> {
  const { triage, autoFix, fix, bases, workspaceDir, exec } = input;
  if (input.assignedToMe === false) return { ok: false, reason: '不是你的任务，只分析不自动修' };
  const pre = autoFixGate({ triage, fix, autoFix: true });
  if (!pre.ok) return pre;
  const dir = join(workspaceDir, pre.repo);
  let localBranch: string;
  let base: string;
  try {
    localBranch = await currentBranch(exec, dir);
    base = bases[pre.repo] ?? (await defaultBranch(exec, dir));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `读不到 ${pre.repo} 的本地分支：${msg.slice(0, 200)}` };
  }
  if (!localBranch) return { ok: false, reason: `${pre.repo} 本地不在任何分支上（detached HEAD）` };
  return autoFixGate({ triage, fix, autoFix, localBranch, base });
}

/** 分析完以后：卡片显示什么、要不要自动修。预算用完时不显示"正在修复"，保留按钮 */
export function planAfterAnalysis(
  gate: GateResult | undefined,
  overBudget: string | undefined,
): { card: { autoFixing?: boolean; note?: string }; autoFix: boolean } {
  if (gate?.ok && overBudget) return { card: { note: `${overBudget}，这次不自动修复` }, autoFix: false };
  if (gate?.ok) return { card: { autoFixing: true }, autoFix: true };
  return { card: { note: gate?.reason }, autoFix: false };
}
