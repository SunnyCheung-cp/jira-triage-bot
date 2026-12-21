import type { KnownBlock, ModalView } from '@slack/types';
import { REPLY_KIND_LABEL } from '../reply/draft.js';
import type { JudgePlan } from '../autopilot/policy.js';
import type { ReplyDraftRecord, SlackDraft } from '../store.js';
import { DECISION_LABEL, type Decision, type FixOption, type TriageSummary } from '../types.js';

/** Sherlock 表情 emoji 名称 */
const SHERLOCK = {
  hello: ':sherlock-hello:',
  analyze: ':sherlock-analyze1:',
  thinking: ':sherlock-thinking:',
  yourCall: ':sherlock-your-call:',
  fixing: ':sherlock-fixing:',
  done: ':sherlock-done:',
  oops: ':sherlock-oops:',
  headsUp: ':sherlock-heads-up:',
  deploy: ':sherlock-deploy:',
  devlog: ':sherlock-devlog:',
  learning: ':sherlock-learning:',
  offline: ':sherlock-offline:',
} as const;

export const ACTION_IDS: Record<Decision, string> = {
  fix: 'triage_fix',
  defer: 'triage_defer',
  reply: 'triage_reply',
};

/** 自动驾驶决策卡上的选项按钮（同一张卡里 action_id 要唯一：后面接序号） */
export const AUTOPILOT_OPTION_ACTION = 'autopilot_option';

export interface OptionValue {
  issueKey: string;
  /** 选项序号；-1 = 我自己处理 */
  index: number;
}

export interface DecisionCard {
  issueKey: string;
  title: string;
  url: string;
  /** 为什么没自动做（规则给出的原因） */
  why?: string;
  plan: JudgePlan;
}

/** 需要你决定：背景、建议、选项；点了就按选项执行 */
export function decisionBlocks(d: DecisionCard): KnownBlock[] {
  const p = d.plan;
  const lines = [`*${escapeText(p.question ?? '这个要怎么处理？')}*`, escapeText(p.summary)];
  if (d.why) lines.push(`_${escapeText(d.why)}_`);
  const quote = (t: string) => `>${escapeText(t).replace(/\n/g, '\n>')}`;
  const replyOptions = (p.options ?? []).filter((o) => o.action === 'reply' && o.reply);
  if (replyOptions.length) {
    // 每个"发回复"的选项都把要发的原文写出来：你点的就是你看到的
    for (const o of replyOptions) lines.push(`*${escapeText(o.label)}* 会发：\n${quote(o.reply!)}`);
  } else if (p.reply) {
    lines.push(`建议回复：\n${quote(p.reply)}`);
  }
  const options = [...(p.options ?? []).map((o, index) => ({ label: o.label, index })), { label: '🙋 我自己处理', index: -1 }];
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(`${SHERLOCK.yourCall} ❓ *<${d.url}|${d.issueKey}>* ${escapeText(d.title)}`) } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n')) } },
    {
      type: 'actions',
      block_id: 'triage_decision',
      elements: options.slice(0, 5).map((o) => ({
        type: 'button' as const,
        action_id: `${AUTOPILOT_OPTION_ACTION}_${o.index < 0 ? 'self' : o.index}`,
        text: { type: 'plain_text' as const, text: o.label.slice(0, 70) },
        value: JSON.stringify({ issueKey: d.issueKey, index: o.index } satisfies OptionValue),
        ...(o.index === 0 ? { style: 'primary' as const } : {}),
      })),
    },
  ];
}

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 频道里有人 @ 你时的草稿卡片按钮 */
export const SLACK_DRAFT_ACTIONS = { send: 'slack_draft_send', edit: 'slack_draft_edit', ignore: 'slack_draft_ignore', delete: 'slack_draft_delete' } as const;
export const SLACK_DRAFT_EDIT_VIEW = 'slack_draft_edit_view';

export function slackDraftBlocks(d: SlackDraft): KnownBlock[] {
  const quote = (t: string) => `>${escapeText(t).replace(/\n/g, '\n>')}`;
  const where = d.permalink ? `<${d.permalink}|#${escapeText(d.channelName)}>` : `#${escapeText(d.channelName)}`;
  const blocks: KnownBlock[] = [
    // from 拿不到名字时是 Slack 的 <@U…>，直接用（Slack 会显示成名字）
    { type: 'section', text: { type: 'mrkdwn', text: clip(`📣 *${/^<@[A-Z0-9]+>$/.test(d.from) ? d.from : escapeText(d.from)}* 在 ${where} @ 了你\n${quote(d.original.slice(0, 1500))}`) } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(`*我的理解：* ${escapeText(d.understanding)}\n*建议回复：*\n${quote(d.text)}`) } },
  ];
  if (d.sentAt || d.ignoredAt) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: d.sentAt ? `✅ 已发到线程 · ${formatAt(d.sentAt)}` : '🙈 已忽略' }] });
    return blocks;
  }
  const value = JSON.stringify({ id: d.id });
  blocks.push({
    type: 'actions',
    block_id: 'slack_draft',
    elements: [
      { type: 'button', action_id: SLACK_DRAFT_ACTIONS.send, text: { type: 'plain_text', text: '📤 发到线程' }, style: 'primary', value },
      { type: 'button', action_id: SLACK_DRAFT_ACTIONS.edit, text: { type: 'plain_text', text: '✏️ 编辑' }, value },
      { type: 'button', action_id: SLACK_DRAFT_ACTIONS.ignore, text: { type: 'plain_text', text: '🙈 忽略' }, value },
      { type: 'button', action_id: SLACK_DRAFT_ACTIONS.delete, text: { type: 'plain_text', text: '🗑️ 删除' }, value },
    ],
  });
  return blocks;
}

export function slackDraftEditView(id: string, text: string): ModalView {
  return {
    type: 'modal',
    callback_id: SLACK_DRAFT_EDIT_VIEW,
    private_metadata: id,
    title: { type: 'plain_text', text: '编辑回复' },
    submit: { type: 'plain_text', text: '保存' },
    close: { type: 'plain_text', text: '取消' },
    blocks: [
      {
        type: 'input',
        block_id: 'draft',
        label: { type: 'plain_text', text: '发到频道线程的内容' },
        element: { type: 'plain_text_input', action_id: 'text', multiline: true, initial_value: text.slice(0, 3000), max_length: 3000 },
      },
    ],
  };
}

/** 助手提议修复时的确认按钮 */
export const ASSISTANT_FIX_ACTION = 'assistant_fix';

export function fixConfirmBlocks(issueKey: string, reason?: string): KnownBlock[] {
  const value = JSON.stringify({ issueKey } satisfies ActionValue);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `🛠 修复 *${issueKey}*${reason ? `：${reason.replace(/[<>&]/g, '')}` : ''}？` } },
    {
      type: 'actions',
      block_id: 'assistant_fix',
      elements: [
        {
          type: 'button',
          action_id: ASSISTANT_FIX_ACTION,
          text: { type: 'plain_text', text: '🛠 修复' },
          style: 'primary',
          value,
          confirm: {
            title: { type: 'plain_text', text: '开始修复？' },
            text: { type: 'mrkdwn', text: `会在独立的 worktree 里为 *${issueKey}* 建分支、改代码、跑检查，通过后开 PR 并回复 Jira。你当前的工作目录不会被动。` },
            confirm: { type: 'plain_text', text: '开始修复' },
            deny: { type: 'plain_text', text: '取消' },
          },
        },
      ],
    },
  ];
}

/** 助手起草的 Jira 单：点了才建 */
export const CREATE_TICKET_ACTION = 'create_ticket';

export interface TicketView {
  id: string;
  issueType: string;
  summary: string;
  description: string;
  parent?: string;
}

export function ticketConfirmBlocks(t: TicketView): KnownBlock[] {
  const quote = (x: string) => `>${escapeText(x).replace(/\n/g, '\n>')}`;
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: clip(`🎫 *建单？* ${escapeText(t.issueType)}${t.parent ? ` · 挂在 ${escapeText(t.parent)} 下` : ''}\n*${escapeText(t.summary)}*\n${quote(t.description.slice(0, 2000))}`),
      },
    },
    {
      type: 'actions',
      block_id: 'create_ticket',
      elements: [
        {
          type: 'button',
          action_id: CREATE_TICKET_ACTION,
          text: { type: 'plain_text', text: '🎫 建单' },
          style: 'primary',
          value: JSON.stringify({ id: t.id }),
          confirm: {
            title: { type: 'plain_text', text: '建单？' },
            text: { type: 'mrkdwn', text: `会以你的身份在 Jira 建这个 ${escapeText(t.issueType)}。` },
            confirm: { type: 'plain_text', text: '建单' },
            deny: { type: 'plain_text', text: '取消' },
          },
        },
      ],
    },
  ];
}

/** 从你的修改里学到的回复规则：点了才写进 jira-reply skill */
export const LEARN_ACTIONS = { accept: 'learn_accept', ignore: 'learn_ignore', delete: 'learn_delete' } as const;

export function learnProposalBlocks(id: string, rules: string[]): KnownBlock[] {
  const value = JSON.stringify({ id });
  return [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`${SHERLOCK.learning} 🧑‍🎓 *从你改过的草稿里学到这些写法*，要写进回复规范（jira-reply skill）吗？\n${rules.map((r) => `• ${escapeText(r)}`).join('\n')}`) },
    },
    {
      type: 'actions',
      block_id: 'learn_proposal',
      elements: [
        {
          type: 'button',
          action_id: LEARN_ACTIONS.accept,
          text: { type: 'plain_text', text: '✅ 写进 skill' },
          style: 'primary',
          value,
          confirm: {
            title: { type: 'plain_text', text: '写进 skill？' },
            text: { type: 'mrkdwn', text: '会追加到 jira-reply/SKILL.md 的「Learned from Sunny\'s edits」一节，以后的草稿都按它写。' },
            confirm: { type: 'plain_text', text: '写进去' },
            deny: { type: 'plain_text', text: '取消' },
          },
        },
        { type: 'button', action_id: LEARN_ACTIONS.ignore, text: { type: 'plain_text', text: '🙈 不要' }, value },
        { type: 'button', action_id: LEARN_ACTIONS.delete, text: { type: 'plain_text', text: '🗑️ 删除' }, value },
      ],
    },
  ];
}

/** 等别人回复太久的任务：「📤 追问」起草一条英文追问（可编辑，你点发送才发） */
export const NUDGE_ACTION = 'todo_nudge';

export function todoNudgeBlocks(items: { key: string; title: string; url: string; waitingOn: string[]; days: number }[]): KnownBlock[] {
  const blocks: KnownBlock[] = [{ type: 'section', text: { type: 'mrkdwn', text: `⏰ *等别人回复超过 2 天（${items.length}）*，要追问吗？` } }];
  items.slice(0, 10).forEach((i, n) => {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`<${i.url}|${i.key}> ${escapeText(i.title)}\n_${i.waitingOn.length ? `等 ${escapeText(i.waitingOn.join('、'))}` : '等回复'} · ${i.days} 天_`) },
    });
    blocks.push({
      type: 'actions',
      block_id: `todo_nudge_${n}`,
      elements: [{ type: 'button', action_id: `${NUDGE_ACTION}_${n}`, text: { type: 'plain_text', text: '📤 追问' }, value: JSON.stringify({ issueKey: i.key } satisfies ActionValue) }],
    });
  });
  return blocks;
}

/** 修之前的方案卡：选一个方案就按它修；也可以写意见重新出方案，或者自己修（给交接简报） */
export const PLAN_ACTIONS = { option: 'plan_option', feedback: 'plan_feedback', self: 'plan_self' } as const;
export const PLAN_FEEDBACK_VIEW = 'plan_feedback_view';

export interface PlanCard {
  issueKey: string;
  title: string;
  url: string;
  /** 为什么要先问你（planReasons） */
  reasons: string[];
  options: FixOption[];
}

export function planCardBlocks(p: PlanCard): KnownBlock[] {
  const lines = p.options.map(
    (o, i) =>
      `*${i + 1}. ${escapeText(o.title)}*${o.recommended ? ' ⭐ 推荐' : ''}\n${escapeText(o.approach)}${o.tradeoffs ? `\n_${escapeText(o.tradeoffs)}_` : ''}${o.files.length ? `\n\`${o.files.map(escapeText).join('` `')}\`` : ''}`,
  );
  const issueValue = (index: number) => JSON.stringify({ issueKey: p.issueKey, index } satisfies OptionValue);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(`${SHERLOCK.thinking} 🧭 *<${p.url}|${p.issueKey}>* ${escapeText(p.title)}\n修之前先选方案（${escapeText(p.reasons.join(' · '))}）`) } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n\n')) } },
    {
      type: 'actions',
      block_id: 'plan_card',
      elements: [
        ...p.options.slice(0, 3).map((o, i) => ({
          type: 'button' as const,
          action_id: `${PLAN_ACTIONS.option}_${i}`,
          text: { type: 'plain_text' as const, text: `🛠 按方案 ${i + 1} 修`.slice(0, 70) },
          value: issueValue(i),
          ...(o.recommended ? { style: 'primary' as const } : {}),
        })),
        { type: 'button', action_id: PLAN_ACTIONS.feedback, text: { type: 'plain_text', text: '💬 写意见' }, value: issueValue(-1) },
        { type: 'button', action_id: PLAN_ACTIONS.self, text: { type: 'plain_text', text: '🙋 我自己修' }, value: issueValue(-1) },
      ],
    },
  ];
}

export function planFeedbackView(issueKey: string, ts: string, channel: string, threadTs: string): ModalView {
  return {
    type: 'modal',
    callback_id: PLAN_FEEDBACK_VIEW,
    private_metadata: JSON.stringify({ issueKey, ts, channel, threadTs }),
    title: { type: 'plain_text', text: `方案意见 ${issueKey}`.slice(0, 24) },
    submit: { type: 'plain_text', text: '重新出方案' },
    close: { type: 'plain_text', text: '取消' },
    blocks: [
      {
        type: 'input',
        block_id: 'feedback',
        label: { type: 'plain_text', text: '对方案的意见（例如：桌面端不要动、先确认 PM 的需求）' },
        element: { type: 'plain_text_input', action_id: 'text', multiline: true, max_length: 2000 },
      },
    ],
  };
}

/** 日报草稿卡：定时 18:30 / 立即发 / 改了再发 / 我自己发了 / 留着 / 不要 / 删除 */
export const DEVLOG_ACTIONS = {
  schedule: 'devlog_schedule',
  now: 'devlog_now',
  edit: 'devlog_edit',
  self: 'devlog_self',
  keep: 'devlog_keep',
  delete: 'devlog_delete',
  drop: 'devlog_drop',
} as const;
export const DEVLOG_EDIT_VIEW = 'devlog_edit_view';
export type DevlogStatus = 'draft' | 'scheduled' | 'sent' | 'self' | 'kept' | 'dropped';

const DEVLOG_STATUS_TEXT: Record<Exclude<DevlogStatus, 'draft'>, string> = {
  scheduled: '🕡 已定时 18:30 发出',
  sent: '✅ 已发到频道',
  self: '✅ 你自己发了',
  kept: '🗃 留着没发',
  dropped: '🗑 不发了',
};

export function devlogCardBlocks(d: { date: string; text: string; status: DevlogStatus; channelName: string; note?: string; url?: string }): KnownBlock[] {
  const value = JSON.stringify({ date: d.date });
  const btn = (id: string, text: string, primary = false) => ({
    type: 'button' as const,
    action_id: id,
    text: { type: 'plain_text' as const, text },
    value,
    ...(primary ? { style: 'primary' as const } : {}),
  });
  const blocks: KnownBlock[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `${SHERLOCK.devlog} 📓 *${d.date} 日报草稿* · 发到 #${escapeText(d.channelName)}` } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(escapeText(d.text)) } },
  ];
  const status = d.status === 'draft' ? '' : `${DEVLOG_STATUS_TEXT[d.status]}${d.url ? ` · <${d.url}|查看>` : ''}`;
  const note = [status, d.note ?? ''].filter(Boolean).join(' · ');
  if (note) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] });
  if (d.status === 'draft') {
    blocks.push({
      type: 'actions',
      block_id: 'devlog',
      elements: [
        btn(DEVLOG_ACTIONS.schedule, '🕡 18:30 定时发', true),
        btn(DEVLOG_ACTIONS.now, '📤 立即发'),
        btn(DEVLOG_ACTIONS.edit, '✏️ 改了再发'),
        btn(DEVLOG_ACTIONS.self, '✅ 我自己发了'),
        btn(DEVLOG_ACTIONS.keep, '🗃 留着'),
        btn(DEVLOG_ACTIONS.drop, '🗑 不要'),
      ],
    });
  } else if (d.status === 'scheduled') {
    blocks.push({ type: 'actions', block_id: 'devlog', elements: [btn(DEVLOG_ACTIONS.now, '📤 改成立即发'), btn(DEVLOG_ACTIONS.drop, '🗑 取消定时')] });
  } else {
    // 已经处理过的日报：加删除按钮
    blocks.push({ type: 'actions', block_id: 'devlog', elements: [btn(DEVLOG_ACTIONS.delete, '🗑️ 删除此卡片')] });
  }
  return blocks;
}

export function devlogEditView(date: string, text: string): ModalView {
  return {
    type: 'modal',
    callback_id: DEVLOG_EDIT_VIEW,
    private_metadata: date,
    title: { type: 'plain_text', text: `日报 ${date}`.slice(0, 24) },
    submit: { type: 'plain_text', text: '保存' },
    close: { type: 'plain_text', text: '取消' },
    blocks: [
      {
        type: 'input',
        block_id: 'devlog',
        label: { type: 'plain_text', text: '日报内容（保存后再选定时或立即发）' },
        element: { type: 'plain_text_input', action_id: 'text', multiline: true, initial_value: text.slice(0, 3000), max_length: 3000 },
      },
    ],
  };
}

/** 部署：dev / staging 靠打 tag；生产环境永远手动 */
export const DEPLOY_ACTIONS = {
  dev: 'deploy_dev',
  staging: 'deploy_staging',
  skip: 'deploy_skip',
  promote: 'deploy_promote',
  go: 'deploy_go',
  retry: 'deploy_retry',
  stop: 'deploy_stop',
  markStg: 'deploy_mark_stg',
} as const;

export interface DeployLine {
  repo: string;
  branch: string;
  /** 落后几个提交 */
  dev: number;
  staging: number;
  keys: string[];
  stagingTag?: string;
  /** 本地分支和远端的关系 */
  localVsRemote?: 'up-to-date' | 'ahead' | 'behind' | 'diverged';
  /** 本地落后/领先/分歧的提交数 */
  localDiff?: { ahead: number; behind: number };
}

const deployBtn = (id: string, action: string, text: string, primary = false) => ({
  type: 'button' as const,
  action_id: action,
  text: { type: 'plain_text' as const, text },
  value: JSON.stringify({ id }),
  ...(primary ? { style: 'primary' as const } : {}),
});

const deployConfirm = (env: 'dev' | 'staging') => ({
  title: { type: 'plain_text' as const, text: `部署 ${env}？` },
  text: { type: 'mrkdwn' as const, text: `会以你的 GitHub 账号在 release 分支上打 ${env} 的 tag。` },
  confirm: { type: 'plain_text' as const, text: '部署' },
  deny: { type: 'plain_text' as const, text: '取消' },
});

export function deployCardBlocks(id: string, lines: DeployLine[]): KnownBlock[] {
  const rows = lines.map((l) => {
    let localStatus = '';
    if (l.localVsRemote === 'behind') {
      localStatus = ` ⚠️ *本地落后 ${l.localDiff!.behind} 个提交*`;
    } else if (l.localVsRemote === 'ahead') {
      localStatus = ` · 本地领先 ${l.localDiff!.ahead} 个提交`;
    } else if (l.localVsRemote === 'diverged') {
      localStatus = ` ⚠️ *本地分歧*（领先 ${l.localDiff!.ahead}，落后 ${l.localDiff!.behind}）`;
    }

    return `• *${escapeText(l.repo)}* \`${escapeText(l.branch)}\` — dev 落后 ${l.dev} 个提交 · staging 落后 ${l.staging} 个提交${l.stagingTag ? `（上次 \`${escapeText(l.stagingTag)}\`）` : ''}${localStatus}${l.keys.length ? `\n  带上：${l.keys.map(escapeText).join('、')}` : ''}`;
  });
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(`${SHERLOCK.deploy} 🚀 *要部署吗？*\n${rows.join('\n')}`) } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: '先预检（typecheck / ESLint / 两个仓库的 env），再打 tag、等 CircleCI、冒烟检查。生产环境不会动，永远手动。部署基于远端分支状态，不受本地分支影响。' }] },
    {
      type: 'actions',
      block_id: 'deploy',
      // 每次只发一个环境：dev 和 staging 分开决定
      elements: [
        { ...deployBtn(id, DEPLOY_ACTIONS.dev, '🧪 发 dev'), confirm: deployConfirm('dev') },
        { ...deployBtn(id, DEPLOY_ACTIONS.staging, '🚀 发 staging', true), confirm: deployConfirm('staging') },
        deployBtn(id, DEPLOY_ACTIONS.skip, '不发'),
      ],
    },
  ];
}

/** 预检有问题：列出来，你决定继续还是停 */
export function deployPrecheckBlocks(id: string, env: string, problems: string[], notes: string[]): KnownBlock[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(`⚠️ *${escapeText(env)} 预检有问题*\n${problems.map((p) => `• ${escapeText(p)}`).join('\n')}`) } },
    ...(notes.length ? [{ type: 'context' as const, elements: [{ type: 'mrkdwn' as const, text: clip(notes.join(' · '), 2000) }] }] : []),
    { type: 'actions', block_id: 'deploy', elements: [deployBtn(id, DEPLOY_ACTIONS.go, '继续部署'), deployBtn(id, DEPLOY_ACTIONS.stop, '🛑 停止')] },
  ];
}

export function deployFailureBlocks(id: string, f: { env: string; repo: string; tag?: string; reason: string; url?: string; explanation?: string }): KnownBlock[] {
  const lines = [
    `❌ *${escapeText(f.env)} 部署没成功* · ${escapeText(f.repo)}${f.tag ? ` \`${escapeText(f.tag)}\`` : ''}`,
    escapeText(f.reason),
    ...(f.explanation ? [`*AI 看了日志：* ${escapeText(f.explanation)}`] : []),
    ...(f.url ? [`<${f.url}|CircleCI job>`] : []),
  ];
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n')) } },
    { type: 'actions', block_id: 'deploy', elements: [deployBtn(id, DEPLOY_ACTIONS.retry, '🔁 重试（打新 tag）'), deployBtn(id, DEPLOY_ACTIONS.stop, '🛑 停止')] },
  ];
}

/** 只发了 dev：问要不要推到 staging */
export function deployPromoteBlocks(id: string, tags: string[]): KnownBlock[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `✅ *dev 部署好了*（${tags.map((t) => `\`${escapeText(t)}\``).join('、')}）。要推到 staging 吗？` } },
    { type: 'actions', block_id: 'deploy', elements: [deployBtn(id, DEPLOY_ACTIONS.promote, '⬆️ 推到 staging', true), deployBtn(id, DEPLOY_ACTIONS.stop, '先不了')] },
  ];
}

/** staging 部署好了：这次带上的、还在 STG 之前的单 */
export function deployMarkStgBlocks(id: string, tags: string[], issues: { key: string; title: string; status: string; url: string }[]): KnownBlock[] {
  const head = `✅ *staging 部署好了*（${tags.map((t) => `\`${escapeText(t)}\``).join('、')}）`;
  if (!issues.length) return [{ type: 'section', text: { type: 'mrkdwn', text: `${head}\n这次带上的单都已经是 In STG 或之后了。` } }];
  return [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`${head}\n这次带上的单还没到 In STG：\n${issues.map((i) => `• <${i.url}|${i.key}> ${escapeText(i.title)} — ${escapeText(i.status)}`).join('\n')}`) },
    },
    {
      type: 'actions',
      block_id: 'deploy',
      elements: [
        {
          ...deployBtn(id, DEPLOY_ACTIONS.markStg, `🔄 ${issues.length} 个改成 In STG`, true),
          confirm: {
            title: { type: 'plain_text', text: '改成 In STG？' },
            text: { type: 'mrkdwn', text: `会以你的身份把这 ${issues.length} 个单改成 In STG。` },
            confirm: { type: 'plain_text', text: '改' },
            deny: { type: 'plain_text', text: '取消' },
          },
        },
      ],
    },
  ];
}

/** 助手提议改状态时的确认按钮 */
export const ASSISTANT_TRANSITION_ACTION = 'assistant_transition';

export interface TransitionValue {
  issueKey: string;
  status: string;
}

export function transitionConfirmBlocks(issueKey: string, status: string): KnownBlock[] {
  const value = JSON.stringify({ issueKey, status } satisfies TransitionValue);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `🔄 把 *${issueKey}* 的状态改成 *${status}*？` } },
    {
      type: 'actions',
      block_id: 'assistant_transition',
      elements: [
        {
          type: 'button',
          action_id: ASSISTANT_TRANSITION_ACTION,
          text: { type: 'plain_text', text: '✅ 确认' },
          style: 'primary',
          value,
          confirm: {
            title: { type: 'plain_text', text: '改状态？' },
            text: { type: 'mrkdwn', text: `会以你的身份把 *${issueKey}* 改成 *${status}*。` },
            confirm: { type: 'plain_text', text: '确认' },
            deny: { type: 'plain_text', text: '取消' },
          },
        },
      ],
    },
  ];
}

/** 轻提醒上的「🧠 分析」按钮 */
export const NOTICE_ANALYZE_ACTION = 'notice_analyze';

export interface NoticeView {
  issueKey: string;
  title: string;
  url: string;
  /** 类型 · 优先级 · 状态 · 经办人 */
  meta: string;
  lines: string[];
  /** 根消息上的"线程里共 N 条更新" */
  footer?: string;
}

/** 轻提醒：谁、在哪个任务、说了什么；按钮行和分析卡片同一个 block_id，点了以后一起换成"已决定" */
export function noticeBlocks(n: NoticeView, opts: { buttons: boolean }): KnownBlock[] {
  const value = JSON.stringify({ issueKey: n.issueKey } satisfies ActionValue);
  const blocks: KnownBlock[] = [{ type: 'section', text: { type: 'mrkdwn', text: clip(`${SHERLOCK.headsUp} 🔔 *<${n.url}|${n.issueKey}>* ${n.title}`) } }];
  if (n.meta) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: n.meta }] });
  if (n.lines.length) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(n.lines.join('\n')) } });
  if (n.footer) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: n.footer }] });
  if (opts.buttons) {
    blocks.push({
      type: 'actions',
      block_id: 'triage_decision',
      elements: [
        { type: 'button', action_id: NOTICE_ANALYZE_ACTION, text: { type: 'plain_text', text: '🧠 分析' }, style: 'primary', value },
        { type: 'button', action_id: ACTION_IDS.reply, text: { type: 'plain_text', text: '💬 回复' }, value },
        { type: 'button', action_id: ACTION_IDS.defer, text: { type: 'plain_text', text: '⏸ 暂缓' }, value },
      ],
    });
  }
  return blocks;
}

/** 旧卡片上还留着的「关闭」按钮 */
export const LEGACY_CLOSE_ACTION = 'triage_close';

export const REPLY_ACTIONS = {
  send: 'reply_send',
  edit: 'reply_edit',
  switch: 'reply_switch',
  chooseFix: 'reply_choose_fix',
  chooseNoFix: 'reply_choose_no_fix',
} as const;

export const REPLY_EDIT_VIEW = 'reply_edit_view';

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

export interface TriageCardOptions {
  /** 按钮上方的说明（例如没满足自动修复门槛的原因） */
  note?: string;
  /** 已满足门槛、正在自动修复：不显示按钮 */
  autoFixing?: boolean;
}

const contextLine = (text: string): KnownBlock => ({ type: 'context', elements: [{ type: 'mrkdwn', text: clip(text) }] });

export function triageBlocks(s: TriageSummary, opts: TriageCardOptions = {}): KnownBlock[] {
  const titleLink = s.issueUrl ? `<${s.issueUrl}|${s.issueKey}>` : s.issueKey;
  const value = JSON.stringify({ issueKey: s.issueKey } satisfies ActionValue);

  const blocks: KnownBlock[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`${SHERLOCK.analyze} *${titleLink}* ${s.title}`) },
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

  if (opts.autoFixing) {
    blocks.push(contextLine('🤖 符合自动修复条件，正在修复…'));
    return blocks;
  }
  if (opts.note) blocks.push(contextLine(`🤖 自动修复：${opts.note}`));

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
            text: `将在 worktree 里为 *${s.issueKey}* 新建 fix 分支改代码，检查通过后 push 并开 PR，再在 Jira 发一条带 PR 链接的评论（状态是待办时改到 In Progress）。`,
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
        action_id: ACTION_IDS.reply,
        text: { type: 'plain_text', text: '💬 回复' },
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

const formatAt = (iso: string) =>
  new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

/** 轻量 Markdown → Slack mrkdwn：`## X` → *X*，`- ` → • */
const toMrkdwn = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/^#{1,6}\s+(.*)$/, '*$1*').replace(/^\s*[-*]\s+/, '• '))
    .join('\n');

export function replyDraftBlocks(issueKey: string, d: ReplyDraftRecord): KnownBlock[] {
  const value = JSON.stringify({ issueKey } satisfies ActionValue);
  const other = d.kind === 'fix' ? 'no_fix' : 'fix';
  const blocks: KnownBlock[] = [
    { type: 'context', elements: [{ type: 'mrkdwn', text: `💬 *${issueKey}* 回复草稿（${REPLY_KIND_LABEL[d.kind]}）` }] },
    { type: 'section', text: { type: 'mrkdwn', text: clip(toMrkdwn(d.text)) } },
  ];

  if (d.sentAt) {
    const link = d.commentUrl ? ` · <${d.commentUrl}|查看评论>` : '';
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `✅ 已发送到 Jira${link} · ${formatAt(d.sentAt)}` }] });
    return blocks;
  }

  blocks.push({
    type: 'actions',
    block_id: 'reply_draft',
    elements: [
      {
        type: 'button',
        action_id: REPLY_ACTIONS.send,
        text: { type: 'plain_text', text: '📤 发送到 Jira' },
        style: 'primary',
        value,
        confirm: {
          title: { type: 'plain_text', text: '发送到 Jira？' },
          text: {
            type: 'mrkdwn',
            text:
              d.kind === 'fix'
                ? `会以你的身份在 *${issueKey}* 发这条评论，并把状态改成 *In Progress*。`
                : `会以你的身份在 *${issueKey}* 发这条评论，不改状态。`,
          },
          confirm: { type: 'plain_text', text: '发送' },
          deny: { type: 'plain_text', text: '取消' },
        },
      },
      { type: 'button', action_id: REPLY_ACTIONS.edit, text: { type: 'plain_text', text: '✏️ 编辑' }, value },
      ...(d.kind === 'custom'
        ? []
        : [
            {
              type: 'button' as const,
              action_id: REPLY_ACTIONS.switch,
              text: { type: 'plain_text' as const, text: `🔁 换成「${REPLY_KIND_LABEL[other]}」` },
              value,
            },
          ]),
    ],
  });
  return blocks;
}

/** AI 建议是「需要更多信息」时，先让你选模版 */
export function kindChooserBlocks(issueKey: string): KnownBlock[] {
  const value = JSON.stringify({ issueKey } satisfies ActionValue);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `AI 判断 *${issueKey}* 还需要更多信息。这次回复用哪种模版？` } },
    {
      type: 'actions',
      block_id: 'reply_kind',
      elements: [
        { type: 'button', action_id: REPLY_ACTIONS.chooseFix, text: { type: 'plain_text', text: '🛠 需要修复' }, value },
        { type: 'button', action_id: REPLY_ACTIONS.chooseNoFix, text: { type: 'plain_text', text: '🙅 不需要修复' }, value },
      ],
    },
  ];
}

/** Slack 输入框上限；更长的草稿预填会被截断，保存后发到 Jira 的就是截断版 */
const EDIT_MAX = 3000;

export interface EditViewMeta {
  issueKey: string;
  /** 打开编辑框时的草稿消息 ts，保存时用来判断草稿是否已过期 */
  ts: string;
}

export function replyEditView(issueKey: string, ts: string, text: string): ModalView {
  if (text.length > EDIT_MAX) throw new Error(`草稿太长（${text.length} 字），超过 Slack 编辑框上限 ${EDIT_MAX} 字，不能在这里编辑`);
  return {
    type: 'modal',
    callback_id: REPLY_EDIT_VIEW,
    private_metadata: JSON.stringify({ issueKey, ts } satisfies EditViewMeta),
    title: { type: 'plain_text', text: `编辑回复 ${issueKey}`.slice(0, 24) },
    submit: { type: 'plain_text', text: '保存' },
    close: { type: 'plain_text', text: '取消' },
    blocks: [
      {
        type: 'input',
        block_id: 'draft',
        label: { type: 'plain_text', text: '回复内容（## 开头是小标题，- 开头是列表）' },
        element: { type: 'plain_text_input', action_id: 'text', multiline: true, initial_value: text, max_length: EDIT_MAX },
      },
    ],
  };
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
    { type: 'section', text: { type: 'mrkdwn', text: clip(`${SHERLOCK.headsUp} 🔔 *<${n.url}|${n.issueKey}>* ${n.title}`) } },
    ...(meta ? [{ type: 'context' as const, elements: [{ type: 'mrkdwn' as const, text: meta }] }] : []),
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n')) } },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_AI 分析（原因 / 方案 / 影响 + 决定按钮）将在 M3 接入_' }],
    },
  ];
}
