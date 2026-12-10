/**
 * 给团队演示用：在你的私信里发一组示例消息（假数据），覆盖现有的主要功能，方便截图。
 * 所有按钮的 action_id 都换成 demo_*，点了只会收到一句「这是演示卡片」，不会执行任何操作。
 * 机器人要在运行（负责接收按钮回调），然后 `npm run showcase`。
 */
import type { KnownBlock } from '@slack/types';
import { renderSummary } from '../autopilot/summary.js';
import { renderWeekly } from '../autopilot/weekly.js';
import type { JiraIssue } from '../jira/types.js';
import { buildBoard } from '../release/board.js';
import { buildTodo, nudgeText } from '../release/todo.js';
import { postInThread, sendBlocks, sendText } from '../slack/app.js';
import {
  decisionBlocks,
  learnProposalBlocks,
  noticeBlocks,
  replyDraftBlocks,
  slackDraftBlocks,
  ticketConfirmBlocks,
  todoNudgeBlocks,
  triageBlocks,
} from '../slack/blocks.js';
import type { AutopilotLogEntry, State } from '../store.js';

const BASE = 'https://askmo.atlassian.net/browse';
const url = (k: string) => `${BASE}/${k}`;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const jiraAgo = (minutes: number) => ago(minutes).replace('Z', '+0000');

const ME = { accountId: 'me', displayName: 'Sunny Zhang' };
const DORA = { accountId: 'dora', displayName: 'Dora Lo' };
const PRAKHAR = { accountId: 'prakhar', displayName: 'Prakhar Bahuguna' };
const ELVA = { accountId: 'elva', displayName: 'Elva Wang' };

/** 所有按钮换成演示用的 action_id（同一条消息里要唯一） */
function demo(blocks: KnownBlock[]): KnownBlock[] {
  let n = 0;
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const o = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)]));
      if (typeof o.action_id === 'string') o.action_id = `demo_${n++}`;
      return o;
    }
    return x;
  };
  return walk(blocks) as KnownBlock[];
}

let step = 0;
const TOTAL = 12;
const title = (name: string, what: string) => sendText(`*【演示 ${++step}/${TOTAL}】${name}*\n_${what}_`);

const issue = (key: string, summary: string, status: string, assignee = ME, comments: { by: typeof ME; minutes: number; mention?: typeof ME }[] = []): JiraIssue => ({
  id: key,
  key,
  fields: {
    summary,
    created: jiraAgo(60 * 24 * 7),
    updated: jiraAgo(30),
    status: { name: status, statusCategory: { key: ['IN PROD', 'Closed'].includes(status) ? 'done' : status === 'Backlog' ? 'new' : 'indeterminate' } },
    assignee,
    comment: {
      total: comments.length,
      comments: comments.map((c, i) => ({
        id: String(i),
        author: c.by,
        created: jiraAgo(c.minutes),
        updated: jiraAgo(c.minutes),
        body: { type: 'doc', content: [{ type: 'paragraph', content: [...(c.mention ? [{ type: 'mention', attrs: { id: c.mention.accountId, text: `@${c.mention.displayName}` } }] : []), { type: 'text', text: ' …' }] }] },
      })),
    },
  },
});

// 1. 轻提醒
await title('Jira 有变化 → 轻提醒', '谁、在哪张单、说了什么；同一张单的后续变化续在线程里，不刷屏');
await sendBlocks(
  '轻提醒',
  demo(
    noticeBlocks(
      {
        issueKey: 'B2C-5101',
        title: 'Web-STG-NYS-Stage 4 Mixpanel 缺少 promotion_id',
        url: url('B2C-5101'),
        meta: 'Bug · P1 · In Progress · 经办人 Sunny Zhang',
        lines: [
          `📣 @你 💬 Prakhar Bahuguna：stage 2 也缺这个属性，能一起看下吗？ <${url('B2C-5101')}|查看评论>`,
          '🔄 Dora Lo：状态：Backlog → In Progress',
        ],
      },
      { buttons: true },
    ),
  ),
);

// 2. 自动驾驶决策卡
await title('自动驾驶：需要你拍板时才问', '能直接回复 / 修复的自动做；涉及承诺时间、改需求、不修时，给出背景和选项，点一下就执行');
await sendBlocks(
  '决策卡',
  demo(
    decisionBlocks({
      issueKey: 'B2C-5102',
      title: 'ct-mobile paywall 全屏页的 X 要立即显示吗？',
      url: url('B2C-5102'),
      why: '回复里涉及「不修」的表态，先问你',
      plan: {
        kind: 'ask',
        confidence: '高',
        commitment: true,
        summary: 'Elva 问从 Payment History 打开时 X 能不能立即出现。代码里 sign_up 和 payment_history 共用 10 秒延迟，改动只有一行。',
        question: '要改成立即显示，还是保持 10 秒？',
        options: [
          { label: '🛠 修复：只改手机全屏页', action: 'fix' },
          { label: '📤 回复：保持 10 秒', action: 'reply', reply: '@Elva Wang The 10s delay is intentional for both sign_up and payment_history, so I would keep it as is for this release.' },
          { label: '⏸ 暂缓', action: 'defer' },
        ],
      },
    }),
  ),
);

// 3. AI 分析卡
await title('AI 分析：原因 / 方案 / 影响', '读 Jira + 读代码，给出根本原因（带文件:行号证据）、修复方案、影响范围和建议');
await sendBlocks(
  '分析卡',
  demo(
    triageBlocks(
      {
        issueKey: 'B2C-5102',
        title: 'ct-mobile paywall 全屏页的 X 要立即显示吗？',
        issueUrl: url('B2C-5102'),
        issueType: 'Bug',
        priority: 'P2',
        status: 'In Progress',
        trigger: '新评论',
        symptom: '从 Payment History 打开 paywall，上拉到全屏页后最长要等 10 秒才出现 X。',
        rootCause: '`PaywallModal.tsx:123` 里 sign_up 和 payment_history 共用 `needsCloseDelay`，全屏页的 X 跟着等 10 秒。\n_置信度：高_',
        fixPlan: '只在手机全屏页（MobileBottomSheet）对 payment_history 立即显示 X；桌面端和 sign_up 不变。',
        impact: 'sale 期间手机端 payment_history 入口；埋点 `trackPaywallClose` 不变。\n_涉及仓库：pathfinder-web_',
        recommendation: 'fix',
        recommendationReason: '改动一行，风险低，QA 明确要求。',
        effort: 'S',
        risk: '低',
        confidence: '高',
        affectedRepos: ['pathfinder-web'],
        openQuestions: [],
        meta: 'claude-sonnet-5-5 · 5 轮 / 9 次工具 · 43s',
      },
      {},
    ),
  ),
);

// 4. Jira 回复草稿
await title('Jira 回复草稿（英文，按团队的回复规范）', '以你的口吻写，@ 到具体的人；可以编辑，点「发送到 Jira」才发');
await sendBlocks(
  '回复草稿',
  demo(
    replyDraftBlocks('B2C-5102', {
      kind: 'fix',
      text: "@Elva Wang\n## Root Cause\nsign_up and payment_history share the same 10s close delay, so the X on the mobile full-screen sheet waits too.\n## Fix\nShow the X right away for payment_history on the mobile sheet only. Desktop and sign_up keep the 10s delay.\n## QA Notes\n- Open the paywall from Payment History on mobile and swipe up: X shows at once\n- sign_up still waits 10s",
      channel: '',
      ts: '',
    }),
  ),
);

// 5. 自动修复 → PR → 跟进
await title('自动修复 → 开 PR → 跟进到 STG', '在独立 worktree 里改代码、跑 typecheck + ESLint，通过后开 PR；之后按 review 意见改、合并后等 STG 部署成功再通知 QA');
const fixRoot = await sendText('🛠 *B2C-5102* 符合自动修复条件，正在修复…');
await postInThread(fixRoot, '✅ B2C-5102 已开 PR（分支 fix/B2C-5102-mobile-paywall-close）\n• pathfinder-web：https://github.com/elmtree-askmo/pathfinder-web/pull/64\n检查：pathfinder-web：typecheck 198 → 198，ESLint 通过');
await postInThread(fixRoot, '👀 PR 有 1 条新意见（dora-lo），正在处理…');
await postInThread(fixRoot, '✅ 已按意见修改并 push（a1b2c3d），PR 上的回复：\n>Renamed the flag to `closeImmediately` as suggested.');
await postInThread(fixRoot, '🔀 PR 已合并，等 staging tag 部署后通知 QA');
await postInThread(fixRoot, '🚀 已上 STG（staging-ct-v2026-12-11），在 Jira 通知了 QA，状态改为 In STG');

// 6. release 看板
await title('Release 看板', '一条消息原地更新：按工作流分组、你的任务在前、🔔 = 有新动静还没处理');
const children = [
  issue('B2C-5101', 'Stage 4 Mixpanel 缺少 promotion_id', 'In Progress'),
  issue('B2C-5102', 'ct-mobile paywall 全屏页的 X 立即显示', 'In STG'),
  issue('B2C-5103', 'Pricing 页倒计时在 Safari 显示 NaN', 'QA PASSED'),
  issue('B2C-5104', 'RMR 入口按钮文案', 'Backlog', DORA),
  issue('B2C-5105', 'Onboarding 埋点 CT_onboarding_step', 'In STG', PRAKHAR),
  issue('B2C-5106', 'Sale banner 在 iPad 横屏错位', 'Backlog'),
  issue('B2C-5107', 'Easy-Apply 列表空状态', 'IN PROD', ELVA),
];
const boardState = {
  myAccountId: 'me',
  issues: {
    'B2C-5101': { updated: 'u', summary: 's', unread: true, lastActivity: { by: 'Prakhar Bahuguna', action: '评论：stage 2 也缺这个属性', at: jiraAgo(12) } },
    'B2C-5102': { updated: 'u', summary: 's', fix: { status: 'pr_opened', repos: ['pathfinder-web'], prUrls: ['https://github.com/elmtree-askmo/pathfinder-web/pull/64'], at: ago(60) } },
  },
} as unknown as State;
await sendText(buildBoard({ release: { key: 'B2C-4971', title: 'Release - CT - New Year Sales 2027', url: url('B2C-4971') }, children, state: boardState, now, issueUrl: url }));

// 7. 我的待跟进
await title('我的待跟进（私信 `待办`，每天 9:30 也会附上）', '按「现在等谁」分组，回复过、在等别人的单不会漏');
const todoIssues = [
  issue('B2C-5101', 'Stage 4 Mixpanel 缺少 promotion_id', 'In Progress', ME, [{ by: PRAKHAR, minutes: 12 }]),
  issue('B2C-5106', 'Sale banner 在 iPad 横屏错位', 'Backlog', ME, [{ by: ME, minutes: 60 * 24 * 3, mention: DORA }]),
  issue('B2C-5108', 'Pricing 页 FAQ 折叠动画', 'Selected for Development', ME, [{ by: ME, minutes: 60 * 5, mention: ELVA }]),
  issue('B2C-5109', '促销结束后 banner 文案', 'Backlog'),
];
const todoState = {
  issues: {
    'B2C-5109': { updated: 'u', summary: 's', pendingDecision: { plan: { kind: 'ask', confidence: '中', commitment: true, summary: 's' }, channel: 'D', ts: '1' } },
  },
} as unknown as State;
const todo = buildTodo({ release: { key: 'B2C-4971' }, issues: todoIssues, state: todoState, myAccountId: 'me', now, issueUrl: url });
await sendText(todo.text);
const nudge = await sendBlocks('久等的任务', demo(todoNudgeBlocks(todo.stale)));
await postInThread(nudge, `✍️ 点「📤 追问」后起草的草稿（可编辑，点发送才发）：\n>${nudgeText(['Dora Lo'])}`);

// 8. 频道：有人 @ 你
await title('频道里有人 @ 你 → 私信草稿', '机器人先理解对方要什么、查好背景，起草一条回复；你点「发到线程」才发出去');
await sendBlocks(
  '频道草稿',
  demo(
    slackDraftBlocks({
      id: 'demo',
      channel: 'C1',
      channelName: 'b2c-tech-team',
      threadTs: '1',
      from: 'Prakhar Bahuguna',
      original: '@Sunny Should manually refresh the browser to see stage 2?',
      understanding: 'Prakhar 问要不要手动刷新才能看到 stage 2。代码里 sale 阶段切换时会自动刷新 pricing 和 paywall，但 RMR 页面不会。',
      text: 'No need on pricing and the paywall, they switch to stage 2 automatically. RMR still needs a refresh, I will add it there.',
    }),
  ),
);

// 9. 频道：同事 @ 机器人
await title('同事在频道里 @ 机器人', '只读：只能查 B2C 的 Jira 和 release 看板，不替你表态，看不到你的私信和代码');
await sendText(
  '>*Prakhar Bahuguna*：@sunny-sherlock B2C-5102 什么状态？\n>*sunny-sherlock*：B2C-5102 现在是 *In STG*，修复 PR #64 已合并，在 staging-ct-v2026-12-11 上。经办人 Sunny，等 QA 验证。',
);

// 10. 建单
await title('频道讨论 → 一键建单', '你在线程里 @ 机器人说「建单」，它读整个线程起草，私信你确认，点了才建，链接会发回频道');
await sendBlocks(
  '建单',
  demo(
    ticketConfirmBlocks({
      id: 'demo',
      issueType: 'Bug',
      summary: 'RMR page does not switch to sale stage 2 without a manual refresh',
      description: 'Context: #b2c-tech-team thread with Prakhar.\nSteps:\n- Open RMR before the stage 2 start time\n- Wait until stage 2 starts\nExpected: banner and prices switch to stage 2\nActual: a manual refresh is needed',
      parent: 'B2C-4971',
    }),
  ),
);

// 11. 学习
await title('从你的修改里学习回复写法', '记下 AI 草稿和你最终发出的版本，攒够 5 条后总结规律；你点了才写进回复规范');
await sendBlocks('学习', demo(learnProposalBlocks('demo', ['Do not open with "Hi team"; start with the @mention and the answer.', 'Keep QA notes to 2-3 bullets.', 'Say "STG" instead of "staging environment".'])));

// 12. 总结和周复盘
await title('每天 12:00 / 18:00 总结 + 每周五周复盘', '自动做了什么、哪些在等你；周复盘统计你怎么选的，给出放权建议');
const log: AutopilotLogEntry[] = [
  { at: ago(200), key: 'B2C-5101', title: 'Stage 4 Mixpanel 缺少 promotion_id', kind: 'reply', text: '回答了 Prakhar：stage 2 同样缺，一起修', url: url('B2C-5101') },
  { at: ago(150), key: 'B2C-5102', title: 'ct-mobile paywall 全屏页的 X', kind: 'fix', text: '只改手机全屏页的 X', url: 'https://github.com/elmtree-askmo/pathfinder-web/pull/64' },
  { at: ago(100), key: 'B2C-5109', title: '促销结束后 banner 文案', kind: 'ask', text: '结束后显示「已结束」还是直接隐藏？' },
  { at: ago(50), key: 'B2C-5105', title: 'Onboarding 埋点', kind: 'fyi', text: 'In STG：Prakhar 改了状态' },
];
await sendText(renderSummary(log, { since: ago(300), label: '18:00', issueUrl: url }));
const weeklyState = {
  issues: {},
  autopilotLog: [
    ...log,
    { at: ago(3000), key: 'B2C-5103', title: 't', kind: 'reply', text: '按你的选择回复：发这条' },
    { at: ago(4000), key: 'B2C-5104', title: 't', kind: 'ask', text: '要不要修？' },
    { at: ago(4100), key: 'B2C-5104', title: 't', kind: 'fyi', text: '你选择暂缓' },
    { at: ago(5000), key: 'B2C-5106', title: 't', kind: 'fyi', text: '🔁 QA 打回：状态：In STG → In Progress' },
  ],
  editLog: [
    { at: ago(500), kind: 'jira', ai: 'a', final: 'b', edited: true },
    { at: ago(600), kind: 'jira', ai: 'a', final: 'a', edited: false },
    { at: ago(700), kind: 'slack', ai: 'a', final: 'b', edited: true },
  ],
} as unknown as State;
await sendText(renderWeekly(weeklyState, now, { issueUrl: url }));

console.log(`已发送 ${step} 组演示消息到你的私信。`);
process.exit(0);
