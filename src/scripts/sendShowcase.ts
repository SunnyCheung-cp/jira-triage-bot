/**
 * 给团队演示用：在你的私信里发一组示例消息（假数据），覆盖现有的主要功能，方便截图。
 * 所有按钮的 action_id 都换成 demo_*，点了只会收到一句「这是演示卡片」，不会执行任何操作。
 * 机器人要在运行（负责接收按钮回调），然后 `npm run showcase`。
 */
import type { KnownBlock } from '@slack/types';
import { renderSummary } from '../autopilot/summary.js';
import { renderWeekly } from '../autopilot/weekly.js';
import { renderUsage, type UsageDay } from '../budget/usage.js';
import type { JiraIssue } from '../jira/types.js';
import type { QaCase } from '../qa/cases.js';
import { qaSummary } from '../qa/runner.js';
import { buildBoard } from '../release/board.js';
import { renderChecklist } from '../release/checklist.js';
import { buildTodo, nudgeText } from '../release/todo.js';
import { postInThread, sendBlocks, sendText } from '../slack/app.js';
import {
  decisionBlocks,
  deployCardBlocks,
  deployFailureBlocks,
  deployMarkStgBlocks,
  devlogCardBlocks,
  learnProposalBlocks,
  noticeBlocks,
  planCardBlocks,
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
const TOTAL = 19;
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

// 13. 修复前先给方案
await title('改动大时先给方案再修', '涉及多个仓库、改共享代码或有多种做法时，先列选项和影响范围，你选了才动手');
await sendBlocks(
  '修复方案',
  demo(
    planCardBlocks({
      issueKey: 'B2C-5107',
      title: 'CT - Paywall - countdown shows days in the last 24h',
      url: url('B2C-5107'),
      reasons: ['要改两个仓库共用的倒计时格式', '有两种做法'],
      options: [
        { title: '只改格式化函数', approach: 'Format the last 24h as "05h 20m" in formatCountdown.', files: ['pathfinder-web/src/components/paywall/countdown.ts', 'career-takes-web/src/utils/countdown.ts'], tradeoffs: '改动最小；两个仓库各改一处', recommended: true },
        { title: '抽成共享常量', approach: 'Move the countdown rules into constant/campaigns.ts.', files: ['pathfinder-web/src/constant/campaigns.ts', 'career-takes-web/src/constant/campaigns.ts'], tradeoffs: '以后好维护，但会碰到阶段判断，回归面更大', recommended: false },
      ],
    }),
  ),
);

// 14. 部署
await title('部署卡（私信 `部署`）', '看 release 分支有哪些提交还没上 dev / staging，一键打 tag → 等 CircleCI → 冒烟检查；失败时 AI 解释日志；生产环境永远手动');
await sendBlocks(
  '部署',
  demo(
    deployCardBlocks('demo', [
      { repo: 'pathfinder-web', branch: 'release/new-years-sale', dev: 0, staging: 3, keys: ['B2C-5030', 'B2C-5036', 'B2C-5040'], stagingTag: 'staging-ct-v2026-12-11' },
      { repo: 'career-takes-web', branch: 'release/new-years-sale', dev: 1, staging: 1, keys: ['B2C-4931'], stagingTag: 'staging-ct-v2026-12-10' },
    ]),
  ),
);
await sendBlocks(
  '部署失败',
  demo(
    deployFailureBlocks('demo', {
      env: 'staging',
      repo: 'career-takes-web',
      tag: 'staging-ct-v2026-12-15',
      reason: 'CircleCI build failed',
      url: 'https://app.circleci.com/pipelines/github/elmtree-askmo/career-takes-web',
      explanation: '`npm ci` 下载依赖时 npm registry 超时（ETIMEDOUT），是网络问题，不是代码问题。点「重试」重新跑一次即可。',
    }),
  ),
);
await sendBlocks(
  '标记 In STG',
  demo(
    deployMarkStgBlocks('demo', ['staging-ct-v2026-12-15'], [
      { key: 'B2C-5036', title: 'CT - Map job detail - Apply Now hidden on phone', status: 'QA', url: url('B2C-5036') },
      { key: 'B2C-5040', title: 'CT - Interview Prep card unreachable with no jobs', status: 'QA', url: url('B2C-5040') },
    ]),
  ),
);

// 15. QA 用例
const qaCase = (id: string, ticket: string, t: string, kind: 'page' | 'manual', result = ''): QaCase => ({
  id,
  ticket,
  title: t,
  steps: '',
  expected: '',
  stages: [2],
  devices: ['desktop', 'phone'],
  check: kind === 'manual' ? { kind: 'manual' } : { kind: 'page', path: '/pricing', texts: ['$19.99'] },
  result,
});
const qaCases = [
  qaCase('NYS-01', 'B2C-5009', 'Pricing shows $19.99 quarterly in stage 2', 'page'),
  qaCase('NYS-02', 'B2C-4934', 'Homepage hero switches to the New Year design', 'page'),
  qaCase('NYS-03', 'B2C-4933', 'Paywall countdown in the last 72h', 'page'),
  qaCase('NYS-04', 'B2C-4932', 'NYS2027 applied at checkout', 'manual'),
];
await title('STG 部署后自动跑 QA 用例（私信 `跑用例`）', '读 release 文档里的 QA 用例，用 Playwright 在 STG 上逐个跑（桌面 + 手机、按大促阶段），把结果和截图回填到文档');
await sendText(
  qaSummary(qaCases, {
    'NYS-01': '✅ staging-ct-v2026-12-15 2026-12-15',
    'NYS-02': '✅ staging-ct-v2026-12-15 2026-12-15',
    'NYS-03': '❌ staging-ct-v2026-12-15 phone: 没找到 "05h 20m"',
  }),
);

// 16. 上线检查
await title('上线检查（私信 `上线检查`，上线前 7 / 3 / 1 天自动发）', 'staging 是否最新、两个仓库的生产 env 是否一致、大促时间有没有改回正式值、子单是否都过了 QA、还有没有没合并的 PR');
await sendText(
  renderChecklist(
    { key: 'B2C-4971' },
    '2027-01-04',
    [
      { label: 'staging 是最新的 release 分支', state: 'ok' },
      { label: '两个仓库的生产 env 一致', state: 'ok', detail: 'VITE_NEW_YEAR_SALE_START_DATE / END_DATE / PROMO_CODE / PROMOTION_ID' },
      { label: '大促时间已改回正式值', state: 'bad', detail: 'staging 还是测试窗口 2026-12-10 18:30 → 2026-12-14 00:30' },
      { label: '子单都过了 QA', state: 'bad', detail: 'B2C-5036、B2C-5040 还在 QA' },
      { label: '没有未合并的 PR', state: 'ok' },
      { label: 'Brevo 邮件模板已切换', state: 'skip' },
    ],
    now,
  ),
);

// 17. 日报
await title('日报（私信 `日报`，工作日 18:00 自动起草）', '汇总当天的提交、PR、Jira 和机器人做的事，按你以前的日报写法起草；可以编辑、定时发到频道，或者只留给自己');
await sendBlocks(
  '日报草稿',
  demo(
    devlogCardBlocks({
      date: now.toISOString().slice(0, 10),
      status: 'draft',
      channelName: 'ct-devlog',
      text: [
        '*Done*',
        '• B2C-5030 Mobile sale paywall: close button shows immediately from payment history (PR #63 merged)',
        '• B2C-4931 Sale stage now follows the device clock in both repos',
        '*In progress*',
        '• B2C-5047 Digest sale templates: reviewed the BE branch, 3 points for Marco',
        '*Blockers*',
        '• None',
      ].join('\n'),
    }),
  ),
);

// 18. 预算 / 用量 / 模型
const today = now.toISOString().slice(0, 10);
const day = (d: number, usd: number, a: number, f: number, l: number): [string, UsageDay] => [
  new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10),
  { usd, byKind: { analysis: a, fix: f, draft: usd - a - f - l, light: l }, byModel: {}, calls: 0, inputTokens: Math.round(usd * 180_000), cacheReadTokens: Math.round(usd * 400_000), cacheWriteTokens: 0, outputTokens: Math.round(usd * 20_000) },
];
const usageDays = Object.fromEntries([day(6, 3.1, 2.2, 0.6, 0.1), day(5, 5.4, 2.9, 2.2, 0.1), day(4, 2.2, 1.9, 0, 0.1), day(3, 6.8, 3.1, 3.4, 0.2), day(2, 4.0, 3.2, 0.5, 0.1), day(1, 3.6, 2.4, 1.0, 0.1)]);
usageDays[today] = {
  usd: 2.46,
  byKind: { analysis: 1.62, fix: 0.6, draft: 0.12, light: 0.12 },
  byModel: {
    'claude-sonnet-5-5': { usd: 1.74, calls: 23, inputTokens: 1_900_000, outputTokens: 61_000 },
    'claude-opus-5-5': { usd: 0.6, calls: 6, inputTokens: 420_000, outputTokens: 18_000 },
    'claude-haiku-4-5-20251001-v1:0': { usd: 0.12, calls: 4, inputTokens: 96_000, outputTokens: 6_000 },
  },
  calls: 33,
  inputTokens: 610_000,
  cacheReadTokens: 1_800_000,
  cacheWriteTokens: 6_000,
  outputTokens: 85_000,
};
await title('预算、用量和模型（私信 `预算` / `用量` / `模型`）', '每天的 AI 预算到 80% / 100% 提醒，超了暂停分析和修复；按用途和模型看花费，可导出 CSV；三个用途的模型可以随时切换');
await sendText(renderUsage(usageDays, today, 10));
await sendText(
  [
    '*当前模型*',
    '• 分析：`global.anthropic.claude-sonnet-5-5`（.env 默认）',
    '• 修复：`global.anthropic.claude-opus-5-5`（.env 默认）',
    '• 轻量：`global.anthropic.claude-haiku-4-5-20251001-v1:0`（.env 默认）',
    '',
    '切换：`模型 分析 deepseek-chat` · `模型 修复 global.anthropic.claude-opus-5-5` · `模型 轻量 global.anthropic.claude-haiku-4-5-20251001-v1:0` · 恢复 .env 默认：`模型 重置`',
  ].join('\n'),
);

// 19. 命令一览
await title('私信命令一览', '上面所有功能都可以随时用私信命令触发；直接打字问问题，机器人也会用对话助手回答');
await sendText(
  [
    '*Jira*  `检查` · `检查 B2C-123` · `分析 B2C-123` · `扫一遍` · `监控 B2C-4971` · `监控` · `取消监控`',
    '*自动驾驶*  `暂停自动` · `恢复自动` · `总结` · `实时提醒 开|关`',
    '*Release*  `看板` · `待办` · `跟进` · `上线检查` · `上线日期 2027-01-04`',
    '*部署 / QA*  `部署` · `跑用例` · `跑用例 B2C-123`',
    '*报告*  `日报` · `复盘` · `汇总` · `学习`',
    '*成本*  `预算` · `用量` · `用量 导出` · `模型` · `模型 分析|修复|轻量 <ID>` · `模型 重置`',
  ].join('\n'),
);

console.log(`已发送 ${step} 组演示消息到你的私信。`);
process.exit(0);
