import type { KnownBlock } from '@slack/types';
import { DECISION_LABEL, type Decision, type TriageSummary } from '../types.js';

export const ACTION_IDS: Record<Decision, string> = {
  fix: 'triage_fix',
  defer: 'triage_defer',
  close: 'triage_close',
};

const RECOMMENDATION_LABEL: Record<TriageSummary['recommendation'], string> = {
  fix: '🛠 建议修复',
  defer: '⏸ 建议暂缓',
  close: '🗑 建议关闭',
  need_info: '❓ 需要更多信息',
};

/** Slack section 文本上限 3000 字符，留余量 */
const clip = (text: string, max = 2800) => (text.length > max ? `${text.slice(0, max)}…` : text);

const field = (label: string, body: string): KnownBlock => ({
  type: 'section',
  text: { type: 'mrkdwn', text: clip(`*${label}*\n${body}`) },
});

/** 按钮 value 里带上任务 key，回调时据此定位任务 */
export interface ActionValue {
  issueKey: string;
}

export function triageBlocks(s: TriageSummary): KnownBlock[] {
  const titleLink = s.issueUrl ? `<${s.issueUrl}|${s.issueKey}>` : s.issueKey;
  const value = JSON.stringify({ issueKey: s.issueKey } satisfies ActionValue);

  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`*${titleLink}* ${s.title}`) },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `${s.issueType} · ${s.priority} · ${s.status} · 触发：${s.trigger} · 工作量 ${s.effort} · 风险 ${s.risk}`,
        },
      ],
    },
    { type: 'divider' },
    field('问题现象', s.symptom),
    field('根本原因', s.rootCause),
    field('修复方案', s.fixPlan),
    field('影响范围', s.impact),
    field(RECOMMENDATION_LABEL[s.recommendation], s.recommendationReason),
  ];

  if (s.openQuestions.length > 0) {
    blocks.push(field('待确认问题', s.openQuestions.map((q) => `• ${q}`).join('\n')));
  }
  const footer = [s.reportPath ? `完整报告：\`${s.reportPath}\`` : '', s.meta ?? ''].filter(Boolean).join(' · ');
  if (footer) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: footer }] });
  }

  blocks.push({
    type: 'actions',
    block_id: 'triage_decision',
    elements: [
      {
        type: 'button',
        action_id: ACTION_IDS.fix,
        text: { type: 'plain_text', text: '🛠 修复' },
        style: 'primary',
        value,
        confirm: {
          title: { type: 'plain_text', text: '确认修复？' },
          text: {
            type: 'mrkdwn',
            text: `将在本地仓库为 *${s.issueKey}* 新建分支并修改代码（不会 push、不会改 Jira）。`,
          },
          confirm: { type: 'plain_text', text: '开始修复' },
          deny: { type: 'plain_text', text: '取消' },
        },
      },
      {
        type: 'button',
        action_id: ACTION_IDS.defer,
        text: { type: 'plain_text', text: '⏸ 暂缓' },
        value,
      },
      {
        type: 'button',
        action_id: ACTION_IDS.close,
        text: { type: 'plain_text', text: '🗑 关闭' },
        style: 'danger',
        value,
      },
    ],
  });

  return blocks;
}

/** 做出决定后，把按钮行替换成一行"已决定"说明，防止重复点击 */
export function withDecisionMade(
  original: KnownBlock[],
  decision: Decision,
  userId: string,
): KnownBlock[] {
  const at = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  return original.map((b) =>
    b.type === 'actions' && b.block_id === 'triage_decision'
      ? {
          type: 'context',
          elements: [
            { type: 'mrkdwn', text: `✅ <@${userId}> 选择了 *${DECISION_LABEL[decision]}* · ${at}` },
          ],
        }
      : b,
  );
}

export function fallbackText(s: TriageSummary): string {
  return `[${s.issueKey}] ${s.title} — ${RECOMMENDATION_LABEL[s.recommendation]}`;
}

export interface ChangeNotice {
  issueKey: string;
  title: string;
  url: string;
  issueType?: string;
  priority?: string;
  status?: string;
  changes: { by?: string; detail: string }[];
}

/** M2 临时提醒：检测到有效变化。M3 起换成完整分析卡片 */
export function changeNoticeBlocks(n: ChangeNotice): KnownBlock[] {
  const meta = [n.issueType, n.priority, n.status].filter(Boolean).join(' · ');
  const lines = n.changes.slice(0, 10).map((c) => `• ${c.by ? `*${c.by}* ` : ''}${c.detail}`);
  if (n.changes.length > 10) lines.push(`…还有 ${n.changes.length - 10} 项`);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(`🔔 *<${n.url}|${n.issueKey}>* ${n.title}`) } },
    ...(meta ? [{ type: 'context' as const, elements: [{ type: 'mrkdwn' as const, text: meta }] }] : []),
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n')) } },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_AI 分析（原因 / 方案 / 影响 + 决定按钮）将在 M3 接入_' }],
    },
  ];
}
