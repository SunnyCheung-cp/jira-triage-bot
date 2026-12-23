import 'dotenv/config';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { bedrockEnabled, config, deepseekEnabled, fixBases, jiraEnabled, llmEnabled, modelPrices } from './config.js';
import { DeepSeekClient } from './llm/deepseek.js';
import { effectiveModel, findModel, modelChoiceError, MODELS, PROVIDER_ENV, providerOf, RoleClient, type ModelRole } from './llm/models.js';
import { createBudget } from './budget/budget.js';
import { installCrashHandlers } from './crash.js';
import { createDigest } from './digest/digest.js';
import { realExec } from './fix/exec.js';
import { evaluateAutoFix, planAfterAnalysis } from './fix/gate.js';
import { archiveFix, createFixer, resetInterruptedFixes } from './fix/pipeline.js';
import { JiraClient } from './jira/client.js';
import type { IssueChangedEvent } from './jira/watcher.js';
import { JiraWatcher } from './jira/watcher.js';
import { effectiveScope } from './jira/scope.js';
import { ISSUE_KEY_RE, startWebhookServer } from './jira/webhook.js';
import { startDashboard, type Dashboard } from './dashboard/server.js';
import { BedrockClient } from './llm/bedrock.js';
import { logger } from './logger.js';
import { createReplyDrafter } from './reply/draft.js';
import { isBounce, latestActivity, noticeLines, planNotice, routeChange, threadBackfill } from './notify/notice.js';
import { createReplyFlow, type ReplyUi } from './reply/flow.js';
import type { NoticeView } from './slack/blocks.js';
import { buildBoard, isFixedStage } from './release/board.js';
import { createAssistant } from './assistant/assistant.js';
import { createJudge } from './autopilot/judge.js';
import { appendLog, decideAction, repliesToday, resolveOption, type JudgeOption, type JudgePlan } from './autopilot/policy.js';
import { adfToText } from './jira/adf.js';
import { createSummaryJob, renderSummary } from './autopilot/summary.js';
import { sweepCandidates } from './autopilot/sweep.js';
import { isWeeklyDue, renderWeekly } from './autopilot/weekly.js';
import { isDueAt, shanghaiDate } from './digest/schedule.js';
import { devlogCardBlocks, fixConfirmBlocks, learnProposalBlocks, planCardBlocks, ticketConfirmBlocks, todoNudgeBlocks, transitionConfirmBlocks } from './slack/blocks.js';
import { buildBrief } from './fix/brief.js';
import { planReasons } from './fix/plan.js';
import { buildTodo, nudgeText, waitingOn } from './release/todo.js';
import { collectCommits, draftDevlog } from './devlog/devlog.js';
import { createDevlogFlow } from './devlog/flow.js';
import { DEPLOY_REPOS, deployStatus, type DeployRepo } from './deploy/deploy.js';
import { createDeployFlow } from './deploy/flow.js';
import { readEnvFile, runPrechecks } from './deploy/prechecks.js';
import { checklistReminderDue, renderChecklist, runChecklist } from './release/checklist.js';
import { deployEnv } from './deploy/run.js';
import { circleciLog, explainDeployFailure } from './deploy/circleci.js';
import { runE2e, summarizeE2e } from './deploy/e2e.js';
import { casesForComment, expandRuns, parseQaDoc, qaProgress, writeResults, type QaCase } from './qa/cases.js';
import { findQaDoc } from './qa/doc.js';
import { caseResults, qaSummary, runQa } from './qa/runner.js';
import { renderUsage, usageCsv } from './budget/usage.js';
import { appendLearnedRules, editsSince, MIN_EDITS_TO_LEARN, proposeRules, recordSend } from './learn/learn.js';
import type { AssistantAction } from './assistant/assistant.js';
import { textToAdf } from './jira/adf.js';
import {
  type MessageRef,
  onCommand,
  channelInfo,
  channelThread,
  displayName,
  onAssistantFix,
  onBotMentioned,
  onCreateTicket,
  onLearnProposal,
  onNudge,
  onPlan,
  onDevlog,
  onDeploy,
  findChannelId,
  postToChannel,
  scheduleToChannel,
  cancelScheduled,
  updateBlocks,
  sendBlocks,
  onOwnerMentioned,
  onSlackDraft,
  permalink,
  postInChannelThread,
  postSlackDraft,
  updateSlackDraft,
  onAssistantTransition,
  onAutopilotOption,
  onChat,
  onDecision,
  onNoticeAnalyze,
  onOwnerActivity,
  onReply,
  deleteMessage,
  postBlocksInThread,
  postDecision,
  postInThread,
  postNotice,
  replyInThread,
  replyUiAt,
  sendText,
  sendTriage,
  slackApp,
  updateNotice,
  updateText,
  setMessageRecorder,
} from './slack/app.js';
import { recordMessage, getRecentMessage, parseSlackLink } from './slack/recentMessages.js';
import { patchIssue, recordUsage, Store, type AutopilotLogEntry, type SlackDraft, type State, type TicketDraft, type UsageKind } from './store.js';
import { answersInThread, isTicketRequest, MAX_BOT_ANSWERS_PER_THREAD, neutralizeBroadcasts, stripMentions, threadKey } from './slack/channel.js';

/** 同事 @ 机器人每天最多回答这么多次（任何人都能 @，别让他们用光你的预算） */
const MAX_COLLEAGUE_ANSWERS_PER_DAY = 30;
import type { Usage } from './llm/types.js';
import type { Decision, FixOption, TriageSummary } from './types.js';
import { createAnalyzer } from './triage/analyze.js';
import { createFollowupFixer } from './followup/agent.js';
import { createFollowup, MAX_FOLLOWUP_ROUNDS, stagingComment } from './followup/followup.js';
import { findOwnerPr } from './followup/gh.js';
import { STAGING_TAG_PREFIX } from './fix/repos.js';

const dataDir = resolve(config.DATA_DIR);
const store = new Store(join(dataDir, 'state.json'));

// 设置消息记录器（用于撤回功能）
setMessageRecorder((ref, text) => recordMessage(store, ref, text));

// Node 全局 fetch 不读代理环境变量；Bedrock 请求按 https_proxy / http_proxy / no_proxy 走代理，没设时直连
const proxyAgent = new EnvHttpProxyAgent();
const proxiedFetch = ((input: string | URL, init?: RequestInit) =>
  undiciFetch(input, { ...(init as UndiciRequestInit), dispatcher: proxyAgent })) as unknown as typeof fetch;

let watcher: JiraWatcher | undefined;
let webhookServer: Server | undefined;
let dashboard: Dashboard | undefined;

const bedrock = bedrockEnabled
  ? new BedrockClient({
      region: config.AWS_REGION!,
      apiKey: config.AWS_BEARER_TOKEN_BEDROCK!,
      fetchImpl: proxiedFetch,
    })
  : undefined;
const deepseek = deepseekEnabled ? new DeepSeekClient({ apiKey: config.DEEPSEEK_API_KEY!, baseUrl: config.DEEPSEEK_BASE_URL }) : undefined;
const llmClients = { ...(bedrock ? { bedrock } : {}), ...(deepseek ? { deepseek } : {}) };

/** 每个用途当前用的模型：私信「模型」切换的优先，否则 .env */
const readyProviders = { bedrock: Boolean(bedrock), deepseek: Boolean(deepseek) };
/** 用户选的（私信切换的优先，否则 .env） */
const ENV_MODEL: Record<ModelRole, string> = { analysis: config.ANALYSIS_MODEL, fix: config.FIX_MODEL, light: config.LIGHT_MODEL };
const chosenModel = (role: ModelRole) => store.get().models?.[role] ?? ENV_MODEL[role];
/** 实际用的：分析 / 轻量模型的平台没配置时自动回退到 deepseek-chat */
const currentModel = (role: ModelRole) => effectiveModel(chosenModel(role), role, readyProviders);
/** 分析 / 回复 / 判断 / 对话用这个；修复用 fixLlm；摘要 / 归纳用 lightLlm。按当前模型路由到 Bedrock 或 DeepSeek */
const llm = llmEnabled ? new RoleClient(() => currentModel('analysis'), llmClients) : undefined;
const fixLlm = llmEnabled ? new RoleClient(() => currentModel('fix'), llmClients) : undefined;
const lightLlm = llmEnabled ? new RoleClient(() => currentModel('light'), llmClients) : undefined;

const jira = jiraEnabled
  ? new JiraClient({ baseUrl: config.JIRA_BASE_URL!, email: config.JIRA_EMAIL!, apiToken: config.JIRA_API_TOKEN! })
  : undefined;

/** 轮询和汇总的范围：原始范围 + 当前监控的 release 子任务（`监控 KEY` 设置，存在 state.json） */
const scope = () => effectiveScope(config.JIRA_SCOPE_JQL, store.get().release?.key);

/** 每日美元预算：80% / 100% 私信提醒，超出后暂停分析和修复 */
const budget = createBudget({
  store,
  limitUsd: config.DAILY_BUDGET_USD,
  models: { analysis: () => currentModel('analysis'), fix: () => currentModel('fix'), draft: () => currentModel('analysis'), light: () => currentModel('light') },
  overrides: modelPrices,
  notify: async (text) => {
    await sendText(text);
  },
});

/** 每次 Agent 跑完：记进汇总用量和当日花费 */
const track = (kind: UsageKind) => (u: Usage) => {
  recordUsage(store, kind, u);
  budget.record(kind, u);
};

const analyze = llm
  ? createAnalyzer({
      llm,
      model: () => currentModel('analysis'),
      workspaceDir: config.WORKSPACE_DIR,
      reportsDir: join(dataDir, 'reports'),
      displayBaseDir: process.cwd(),
      limits: {
        maxTurns: config.ANALYSIS_MAX_TURNS,
        maxInputTokens: config.ANALYSIS_MAX_INPUT_TOKENS,
        maxTokensPerTurn: 8_000,
      },
      onUsage: track('analysis'),
    })
  : undefined;

const replyFlow = createReplyFlow({
  store,
  jira,
  drafter: llm
    ? createReplyDrafter({
        llm,
        model: config.ANALYSIS_MODEL,
        onUsage: track('draft'),
        // 和 Claude Code 共用的回复规范；每次生成都重新读，改了文件立即生效
        skill: () => readFile(join(config.WORKSPACE_DIR, '.claude', 'skills', 'jira-reply', 'SKILL.md'), 'utf8'),
      })
    : undefined,
});

/** 手动点「修复」时用被点那张卡片的线程（store 里可能已经是更新的卡片） */
const fixThreads = new Map<string, ReplyUi>();

/** 任务卡片线程里的 UI（修复进度、修复后的 Jira 评论都发在这里） */
function threadUi(key: string): ReplyUi {
  const pinned = fixThreads.get(key);
  if (pinned) return pinned;
  const ref = store.get().issues[key]?.slack;
  if (!ref) throw new Error(`没有 ${key} 的 Slack 卡片记录`);
  return replyUiAt(ref.channel, ref.ts);
}

const fixer = fixLlm
  ? createFixer({
      store,
      llm: fixLlm,
      model: config.FIX_MODEL,
      workspaceDir: config.WORKSPACE_DIR,
      worktreesDir: join(dataDir, 'worktrees'),
      bases: fixBases,
      replyFlow,
      replyUi: threadUi,
      limits: {
        maxTurns: config.FIX_MAX_TURNS,
        maxInputTokens: config.FIX_MAX_INPUT_TOKENS,
        maxTokensPerTurn: 16_000,
      },
      onUsage: track('fix'),
      ...(llm && config.FIX_REVIEW
        ? { reviewer: { llm, model: currentModel('analysis'), checklist: () => readFile(join(config.WORKSPACE_DIR, '.claude', 'commands', 'review.md'), 'utf8'), onUsage: track('analysis') } }
        : {}),
      budgetBlocked: () => budget.blockedReason(),
    })
  : undefined;

/** 工作日 10:00 的待处理汇总；每分钟检查一次，Mac 睡眠错过后醒来补发 */
const digest = createDigest({
  store,
  jira,
  scopeJql: scope,
  send: async (text) => {
    const board = store.get().release ? '\n📋 发 `看板` 查看 release 进度' : '';
    const yesterday = shanghaiDate(new Date(Date.now() - 86_400_000));
    const y = store.get().usageDaily?.[yesterday];
    const yLine = y ? `\n_昨天花费 $${y.usd.toFixed(2)}（${y.calls} 次调用）· 私信「用量」看明细_` : '';
    await sendText(`${text}\n${budget.todayLine()}${yLine}${board}`);
  },
});

// 用量记录是后加的：今天在它之前的花费从预算记录里补上（只有金额，没有 token 明细）
store.update((s) => {
  const b = s.budget;
  if (b && !s.usageDaily?.[b.date]) {
    (s.usageDaily ??= {})[b.date] = { usd: b.usd, byKind: { ...b.byKind }, byModel: {}, calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  }
});
onCommand(/^(?:budget|预算)$/i, '`预算` 查看今天的 AI 花费', async () => budget.statusText());
onCommand(/^(?:usage|用量)$/i, '`用量` 今天的 token 和花费明细、最近 7 天、本月合计', async () =>
  renderUsage(store.get().usageDaily ?? {}, shanghaiDate(new Date()), config.DAILY_BUDGET_USD),
);
onCommand(/^(?:usage|用量)\s*(?:export|导出)$/i, '`用量 导出` 把每天的用量导出成 CSV', async () => {
  const file = join(dataDir, 'usage.csv');
  await writeFile(file, usageCsv(store.get().usageDaily ?? {}));
  return `📄 已导出到 \`${file}\`（最近 ${Object.keys(store.get().usageDaily ?? {}).length} 天，每天一行）`;
});
let digestTimer: NodeJS.Timeout | undefined;

function startDigest(): void {
  const tick = () => {
    void digest.maybeSend().catch((err: unknown) => logger.error({ err }, '发送每日汇总失败，下一分钟重试'));
    void summaryJob.maybeSend().catch((err: unknown) => logger.error({ err }, '发送自动驾驶总结失败，下一分钟重试'));
    // 工作日 9:30 自动扫一遍当前 release
    const ap = store.get().autopilot;
    if (store.get().release && judge && isDueAt(new Date(), 9, ap?.lastSweepDate, 30)) {
      store.update((s) => {
        (s.autopilot ??= {}).lastSweepDate = shanghaiDate(new Date());
      });
      queueSweep('每日 9:30 扫一遍');
    }
    // 上线前 7 / 3 / 1 天 10:00 发上线检查
    const rel = store.get().release;
    const slot = rel?.launchDate ? checklistReminderDue(rel.launchDate, new Date(), rel.checklistSent ?? []) : undefined;
    if (slot) {
      store.update((s) => {
        if (s.release) s.release.checklistSent = [...(s.release.checklistSent ?? []), slot];
      });
      void sendChecklist().catch((err: unknown) => logger.error({ err }, '发上线检查失败'));
    }
    // 工作日 18:00 起草日报（Mac 睡着错过的，醒来当天补上）
    if (llm && config.DEVLOG_CHANNEL && isDueAt(new Date(), 18, store.get().autopilot?.lastDevlogDate)) {
      const today = shanghaiDate(new Date());
      store.update((s) => {
        (s.autopilot ??= {}).lastDevlogDate = today;
      });
      void draftTodayDevlog(today, true)
        .then((note) => (note ? sendText(`📓 ${note}`) : undefined))
        .catch((err: unknown) => logger.error({ err }, '起草日报失败'));
    }
    // 每周五 18:00 周复盘（周末醒来补发）；第一次启动只记个起点，不马上发
    const lastWeekly = store.get().autopilot?.lastWeeklyAt;
    if (!lastWeekly) {
      store.update((s) => {
        (s.autopilot ??= {}).lastWeeklyAt = new Date().toISOString();
      });
    } else if (isWeeklyDue(new Date(), lastWeekly)) {
      store.update((s) => {
        (s.autopilot ??= {}).lastWeeklyAt = new Date().toISOString();
      });
      void sendWeekly(true).catch((err: unknown) => {
        logger.error({ err }, '发送周复盘失败，下一分钟重试');
        store.update((s) => {
          (s.autopilot ??= {}).lastWeeklyAt = lastWeekly;
        });
      });
    }
  };
  tick();
  digestTimer = setInterval(tick, 60_000);
}

// ---- 模型：列表在 src/llm/models.ts，说明在 docs/models.md ----
const ROLE_NAME: Record<ModelRole, string> = { analysis: '分析', fix: '修复', light: '轻量' };
const providerReady = (id: string) => {
  const p = providerOf(id);
  return p ? Boolean(llmClients[p as keyof typeof llmClients]) : false;
};

onCommand(/^(?:models?|模型)$/i, '`模型` 查看可选模型和当前设置', async () => {
  const lines = (Object.keys(ROLE_NAME) as ModelRole[]).map((r) => {
    const id = currentModel(r);
    const chosen = chosenModel(r);
    const from = chosen !== id ? `（选的是 \`${chosen}\`，平台没配置，自动改用这个）` : store.get().models?.[r] ? '（私信切换的）' : '（.env 默认）';
    return `• ${ROLE_NAME[r]}：\`${id}\` ${from}${providerReady(id) ? '' : ' ⚠️ 这个平台还没配置 Key'}`;
  });
  const list = MODELS.map(
    (m) => `• \`${m.id}\` — ${m.label}（${m.provider === 'bedrock' ? 'Bedrock' : 'DeepSeek'}${llmClients[m.provider] ? ' ✅' : ` ❌ 需要 ${PROVIDER_ENV[m.provider]}`}）推荐：${m.recommended.map((r) => ROLE_NAME[r]).join(' / ')} · ${m.note}`,
  );
  return [
    '*当前模型*',
    ...lines,
    '',
    '*可选模型*',
    ...list,
    '',
    '切换：`模型 分析 deepseek-chat` · `模型 修复 global.anthropic.claude-opus-5-5` · `模型 轻量 global.anthropic.claude-haiku-4-5-20251001-v1:0` · 恢复 .env 默认：`模型 重置`',
  ].join('\n');
});

onCommand(/^(?:models?|模型)\s+(.+)$/i, '`模型 分析|修复|轻量 <ID>` 切换模型；`模型 重置` 恢复 .env 默认', async (args) => {
  if (/^(重置|reset)$/i.test(args)) {
    store.update((s) => {
      delete s.models;
    });
    return `已恢复 .env 默认：分析 \`${currentModel('analysis')}\`，修复 \`${currentModel('fix')}\`，轻量 \`${currentModel('light')}\``;
  }
  const m = /^(分析|修复|轻量|analysis|fix|light)\s+(\S+)$/i.exec(args);
  if (!m) return '格式：`模型 分析 deepseek-chat`、`模型 修复 <ID>` 或 `模型 轻量 <ID>`；发 `模型` 看可选列表';
  const role: ModelRole = /^(修复|fix)$/i.test(m[1]!) ? 'fix' : /^(轻量|light)$/i.test(m[1]!) ? 'light' : 'analysis';
  const id = m[2]!;
  const err = modelChoiceError(id, readyProviders);
  if (err) return err;
  store.update((s) => {
    (s.models ??= {})[role] = id;
  });
  const info = findModel(id);
  const warn = !info
    ? '\n⚠️ 不在推荐列表里（docs/models.md），能不能用取决于你的账号'
    : !info.recommended.includes(role)
      ? `\n⚠️ 不推荐用于${ROLE_NAME[role]}`
      : '';
  return `✅ ${ROLE_NAME[role]}模型改为 \`${id}\`，立即生效${warn}`;
});

onCommand(/^(?:digest|汇总)$/i, '`汇总` 立即发一次待处理汇总', async () => {
  await digest.sendNow({ markSent: false });
  return '✅ 已发送汇总（不影响今天 10:00 的自动汇总）';
});

/** release 看板：原地更新私信里同一条消息；move 时删掉旧的、在最底部重发 */
/** 过了 QA：QA PASSED 及之后，或者已关闭 */
const passedQa = (i: { fields: { status?: { name: string; statusCategory?: { key: string } } } }) =>
  i.fields.status?.statusCategory?.key === 'done' || ['qa passed', 'in prod', 'closed'].includes((i.fields.status?.name ?? '').toLowerCase());

/** 看板文字（只读：助手、判断 Agent 也会调用，不能在这里写任何东西） */
async function boardText(): Promise<string | undefined> {
  return (await boardData())?.text;
}

async function boardData(): Promise<{ text: string; children: Awaited<ReturnType<JiraClient['search']>> } | undefined> {
  const release = store.get().release;
  if (!jira || !release) return undefined;
  const [parent, children] = await Promise.all([jira.getIssue(release.key), jira.search(`parent = ${release.key}`, 500)]);
  // 看板上加一行用例通过率
  const qa = await releaseQa().catch(() => undefined);
  const p = qa ? qaProgress(qa.cases, children.map((c) => c.key), qa.errors) : undefined;
  const qaLine = p
    ? `\n🧾 QA 用例：自动 ${p.autoPass} / ${p.auto} · 手动 ${p.manualPass} / ${p.manual}${p.failed.length ? ` · ❌ ${p.failed.join('、')}` : ''}${p.invalid.length ? ` · ${p.invalid.length} 条格式不对` : ''}${p.without.length ? ` · ${p.without.length} 张单没有用例` : ''}`
    : '';
  const text =
    buildBoard({
      release: { key: release.key, title: parent.fields.summary, url: jira.issueUrl(release.key) },
      children,
      state: store.get(),
      now: new Date(),
      issueUrl: (k) => jira!.issueUrl(k),
    }) + qaLine;
  return { text, children };
}

/** 看板刷新时顺便做的事：过了 QA 的子单回填手动用例；子单全部过了 QA 时发一次上线检查 */
async function afterBoardRefresh(children: { key: string; fields: { status?: { name: string; statusCategory?: { key: string } } } }[]): Promise<void> {
  const release = store.get().release;
  if (!release) return;
  await markManualPassed(children.filter(passedQa).map((c) => c.key)).catch((err: unknown) => logger.warn({ err }, '回填手动用例失败'));
  if (children.length && children.every(passedQa) && !release.checklistSent?.includes('qa')) {
    store.update((s) => {
      if (s.release) s.release.checklistSent = [...(s.release.checklistSent ?? []), 'qa'];
    });
    await sendText(`🎉 ${release.key} 的子单都过了 QA，跑一遍上线检查：`);
    await sendChecklist();
  }
}

async function refreshBoard(opts: { move?: boolean } = {}): Promise<string | undefined> {
  const release = store.get().release;
  const data = await boardData();
  if (!release || !data) return undefined;
  const text = data.text;
  void afterBoardRefresh(data.children).catch((err: unknown) => logger.warn({ err }, '看板刷新后的检查失败'));
  let ref = release.board;
  if (ref && opts.move) {
    await deleteMessage(ref).catch(() => undefined);
    ref = undefined;
  }
  if (ref) {
    try {
      await updateText(ref, text);
    } catch (err) {
      // 看板消息被删了：重新发一条
      logger.warn({ err }, '更新看板失败，重新发一条');
      ref = undefined;
    }
  }
  if (!ref) ref = await sendText(text);
  const board = ref;
  store.update((s) => {
    if (s.release?.key === release.key) s.release.board = board;
  });
  return text;
}

/** 换 release / 取消监控时，旧看板改成一行归档说明 */
async function archiveBoard(release: NonNullable<ReturnType<Store['get']>['release']>): Promise<void> {
  if (!release.board) return;
  await updateText(release.board, `📦 已归档：${release.key} 的看板（不再更新）`).catch(() => undefined);
}

/** 轻提醒的内容：谁、做了什么 / 说了什么 */
function noticeView(e: IssueChangedEvent, footer?: string): NoticeView {
  const f = e.issue.fields;
  const mine = f.assignee?.accountId === store.get().myAccountId;
  return {
    issueKey: e.issue.key,
    title: f.summary,
    url: e.url,
    meta: [f.issuetype?.name, f.priority?.name, f.status?.name, mine ? '你' : (f.assignee?.displayName ?? '未分配')]
      .filter(Boolean)
      .join(' · '),
    lines: noticeLines(e.changes, { issueUrl: e.url, assigneeName: f.assignee?.displayName, mine }),
    ...(footer ? { footer } : {}),
  };
}

/**
 * 发轻提醒：任务的第一条是新的根消息；之后的回复在它的线程里，并把根消息换成最新一条。
 * 返回这个任务提醒线程的根消息。
 */
async function sendNotice(e: IssueChangedEvent, opts: { buttons: boolean; extra?: string }): Promise<MessageRef> {
  const rec = store.get().issues[e.issue.key];
  const plan = planNotice(rec);
  const view = noticeView(e, plan.count > 1 ? `线程里共 ${plan.count} 条更新` : undefined);
  if (opts.extra) view.lines.push(opts.extra);
  let root: MessageRef;
  let count: number = plan.count;
  if (plan.mode === 'thread') {
    // 先换根消息：根消息被删了就重新开一条，线程消息总是发在活着的根下面
    root = plan.root;
    try {
      await updateNotice(root, view, { buttons: opts.buttons });
    } catch (err) {
      logger.warn({ err, key: e.issue.key }, '更新提醒根消息失败，重新发一条');
      root = await postNotice({ ...view, footer: undefined }, { buttons: opts.buttons });
      count = 1;
    }
    if (count > 1) {
      try {
        // 第二条提醒时把第一条补进线程，否则根消息被换掉后就看不到它了
        const first = threadBackfill(rec);
        if (first) await postNotice({ ...view, lines: first, footer: undefined }, { buttons: false, thread: root });
        await postNotice({ ...noticeView(e), lines: view.lines }, { buttons: false, thread: root });
      } catch (err) {
        logger.warn({ err, key: e.issue.key }, '提醒发到线程失败（根消息已更新）');
      }
    }
  } else {
    root = await postNotice(view, { buttons: opts.buttons });
  }
  const activity = latestActivity(e.changes);
  patchIssue(store, e.issue, {
    notice: { ...root, count, lines: view.lines },
    unread: true,
    ...(activity ? { lastActivity: activity } : {}),
  });
  return root;
}

// ---- 自动驾驶：每个变化先判断，能做的直接做，要表态的问你，定时总结 ----
const judge = llm
  ? createJudge({
      llm,
      model: config.ANALYSIS_MODEL,
      jira,
      store,
      workspaceDir: config.WORKSPACE_DIR,
      boardText: async () => (await boardText()) ?? '现在没有监控 release',
      replySkill: () => readFile(join(config.WORKSPACE_DIR, '.claude', 'skills', 'jira-reply', 'SKILL.md'), 'utf8'),
      onUsage: track('analysis'),
    })
  : undefined;

const autopilotOn = () => config.AUTOPILOT && !store.get().autopilot?.paused;
const issueTitle = (key: string) => store.get().issues[key]?.summary ?? key;
const log = (key: string, title: string, kind: AutopilotLogEntry['kind'], text: string, url?: string, ref?: string) =>
  appendLog(store, { at: new Date().toISOString(), key, title, kind, text, ...(url ? { url } : {}), ...(ref ? { ref } : {}) });

/**
 * 助手提议的动作：每个一条确认消息，发在 thread 里（评论 = 可编辑的回复草稿；修复 / 改状态 / 建单 = 确认按钮）。
 * 从频道起草的单记下 channelThread，建好后把链接发回那个线程。
 */
async function postActions(actions: AssistantAction[], thread: MessageRef, channelThread?: { channel: string; ts: string }): Promise<void> {
  const ui = replyUiAt(thread.channel, thread.ts);
  for (const a of actions) {
    if (a.type === 'create_issue') {
      const parent = a.parent?.toUpperCase() ?? store.get().release?.key;
      if (parent && !(ISSUE_KEY_RE.test(parent) && parent.startsWith(`${TICKET_PROJECT}-`))) {
        await replyInThread(thread, `⚠️ 忽略了一个父任务不对的建单：${a.parent}`);
        continue;
      }
      const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const draft: TicketDraft = { issueType: a.issueType, summary: a.summary, description: a.description, ...(parent ? { parent } : {}), ...(channelThread ? { channelThread } : {}), at: new Date().toISOString() };
      store.update((s) => {
        const all = (s.ticketDrafts ??= {});
        all[id] = draft;
        const ids = Object.keys(all);
        for (const old of ids.slice(0, Math.max(0, ids.length - 100))) delete all[old];
      });
      await postBlocksInThread(thread, `建单？${a.summary}`, ticketConfirmBlocks({ id, ...draft }));
      continue;
    }
    // 模型编的任务号不要进记录
    const key = a.issueKey.toUpperCase();
    if (!ISSUE_KEY_RE.test(key)) {
      await replyInThread(thread, `⚠️ 忽略了一个任务号不对的操作：${a.issueKey}`);
      continue;
    }
    if (a.type === 'comment') await replyFlow.createDraft(key, a.text, ui);
    else if (a.type === 'fix') await postBlocksInThread(thread, `修复 ${key}？`, fixConfirmBlocks(key, a.reason));
    else await postBlocksInThread(thread, `把 ${key} 改成 ${a.status}？`, transitionConfirmBlocks(key, a.status));
  }
}

// ---- 从你改过的草稿里学回复规范 ----
const SKILL_FILE = join(config.WORKSPACE_DIR, '.claude', 'skills', 'jira-reply', 'SKILL.md');

/** 攒够改过的草稿就让模型总结写法，发一张建议卡；返回给你看的一句话（发了卡片时为 undefined） */
async function proposeLearnedRules(): Promise<string | undefined> {
  if (!llm) return 'AI 未启用，学不了';
  const blocked = budget.blockedReason();
  if (blocked) return `:sherlock-offline: 💰 ${blocked}，这次没学`;
  const st = store.get();
  const edits = editsSince(st, st.learn?.lastProposalAt);
  if (edits.length < MIN_EDITS_TO_LEARN) return `改过的草稿还不够（${edits.length} / ${MIN_EDITS_TO_LEARN} 条），先不总结`;
  const skill = await readFile(SKILL_FILE, 'utf8').catch(() => '');
  const rules = await proposeRules({ llm: lightLlm ?? llm, model: currentModel('light'), edits, skill, onUsage: track('light') });
  const at = new Date().toISOString();
  store.update((s) => {
    s.learn = { ...s.learn, lastProposalAt: at };
  });
  if (!rules.length) return `看了 ${edits.length} 条你改过的草稿，没发现反复出现的改法`;
  const id = `l${Date.now().toString(36)}`;
  store.update((s) => {
    const all = ((s.learn ??= {}).proposals ??= {});
    all[id] = { rules, at };
    const ids = Object.keys(all);
    for (const old of ids.slice(0, Math.max(0, ids.length - 20))) delete all[old];
  });
  await sendBlocks(`🧑‍🎓 从你改过的草稿里学到 ${rules.length} 条写法`, learnProposalBlocks(id, rules));
  return undefined;
}

onLearnProposal(async (id, accept) => {
  const p = store.get().learn?.proposals?.[id];
  if (!p) return '这张建议卡已经过期了';
  if (p.doneAt) return '这张卡已经处理过了';
  const list = p.rules.map((r) => `• ${r}`).join('\n');
  if (accept) {
    // 只有文件不存在才从空白开始；其它读错误要报出来，不能用空内容把 skill 整个覆盖掉
    const current = await readFile(SKILL_FILE, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    await writeFile(SKILL_FILE, appendLearnedRules(current, p.rules));
  }
  store.update((s) => {
    const x = s.learn?.proposals?.[id];
    if (x) x.doneAt = new Date().toISOString();
  });
  log('#learn', '回复规范', 'fyi', accept ? `写进 skill：${p.rules.join('；').slice(0, 150)}` : '没采纳学到的写法');
  return accept ? `✅ 已写进 jira-reply skill，以后的草稿按它写：\n${list}` : `🙈 没写进去：\n${list}`;
});

/** 周复盘；scheduled 时顺便学一次回复规范（改过的草稿不够就不提） */
async function sendWeekly(scheduled: boolean): Promise<void> {
  await sendText(renderWeekly(store.get(), new Date(), { issueUrl: (k) => jira?.issueUrl(k) ?? k }));
  if (!scheduled) return;
  const note = await proposeLearnedRules().catch((err: unknown) => `学回复规范失败：${String(err).slice(0, 200)}`);
  if (note?.startsWith('学回复规范失败')) await sendText(`⚠️ ${note}`);
}

// ---- 日报：工作日 18:00 起草，你在私信卡片上决定怎么发到 DEVLOG_CHANNEL ----
const DEVLOG_DIR = join(config.WORKSPACE_DIR, 'devlog');

/** 收集今天的工作（只读）交给模型起草 */
async function draftDevlogText(date: string): Promise<string> {
  const repos = Object.keys(STAGING_TAG_PREFIX);
  const commits = await collectCommits(realExec, config.WORKSPACE_DIR, repos, date).catch(() => []);
  const prsRaw = await realExec('gh', ['search', 'prs', '--author=@me', `--updated=${date}`, '--json', 'repository,number,title,state,url', '--limit', '30'], { cwd: config.WORKSPACE_DIR, timeoutMs: 60_000 }).catch(() => undefined);
  const prs = prsRaw?.code === 0
    ? (JSON.parse(prsRaw.stdout) as { repository: { name: string }; number: number; title: string; state: string; url: string }[]).map((p) => ({ repo: p.repository.name, number: p.number, title: p.title, state: p.state, url: p.url }))
    : [];
  const issues = jira
    ? (await jira.search(`assignee = currentUser() AND updated >= "${date}" ORDER BY updated DESC`, 30).catch(() => [])).map((i) => ({ key: i.key, summary: i.fields.summary, status: i.fields.status?.name ?? '?' }))
    : [];
  const dayStart = Date.parse(`${date}T00:00:00+08:00`);
  const bot = (store.get().autopilotLog ?? []).filter((e) => Date.parse(e.at) >= dayStart).map((e) => `${e.key} ${e.title}：${e.text}`).slice(-40);
  const files = (await readdir(DEVLOG_DIR).catch(() => [] as string[])).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f) && f < `${date}.md`).sort().slice(-2);
  const examples = await Promise.all(files.map((f) => readFile(join(DEVLOG_DIR, f), 'utf8').catch(() => '')));
  return draftDevlog({ llm: lightLlm ?? llm!, model: currentModel('light'), day: { date, commits, prs, issues, bot }, examples, onUsage: track('light') });
}

const devlogFlow = createDevlogFlow({
  store,
  channelName: config.DEVLOG_CHANNEL,
  now: () => new Date(),
  draft: draftDevlogText,
  files: {
    read: (date) => readFile(join(DEVLOG_DIR, `${date}.md`), 'utf8').catch(() => undefined),
    write: async (date, text) => {
      await mkdir(DEVLOG_DIR, { recursive: true });
      await writeFile(join(DEVLOG_DIR, `${date}.md`), text);
    },
  },
  ui: {
    card: (text, blocks) => sendBlocks(text, blocks),
    update: (ref, text, blocks) => updateBlocks(ref, text, blocks),
    replaced: (ref) => updateText(ref, '📓 这份日报草稿已被新的替换'),
  },
  slack: { findChannel: findChannelId, post: postToChannel, schedule: scheduleToChannel, cancel: cancelScheduled, permalink },
  log: (key, title, kind, text, url) => log(key, title, kind, text, url),
});

/** 起草今天的日报（检查 AI、频道和预算） */
async function draftTodayDevlog(date: string, auto: boolean): Promise<string | undefined> {
  if (!llm) return 'AI 未启用，起草不了日报';
  if (!config.DEVLOG_CHANNEL) return '没有配置 DEVLOG_CHANNEL';
  const blocked = budget.blockedReason();
  if (blocked) return `:sherlock-offline: 💰 ${blocked}，没起草日报`;
  return devlogFlow.draft(date, { auto });
}

onDevlog({
  text: (date) => devlogFlow.editText(date),
  save: (date, text) => devlogFlow.save(date, text),
  act: (date, action) => devlogFlow.act(date, action),
});

// ---- 部署：dev / staging 打 tag（你点了按钮才打）；生产环境永远手动 ----
const fetchText = async (url: string) => {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  return { status: r.status, text: await r.text() };
};
const fetchJson = async (url: string, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${r.status} ${url.replace(/\?.*$/, '')}`);
  return r.json() as Promise<unknown>;
};

/** 能部署的仓库：认识 GitHub 地址、配了 release 分支（FIX_BASE_<REPO>） */
const deployRepos = (): DeployRepo[] =>
  Object.entries(DEPLOY_REPOS).flatMap(([repo, c]) => {
    const slug = repoSlugs.get(repo);
    const branch = fixBases[repo];
    return slug && branch ? [{ repo, slug, branch, ...c }] : [];
  });

const deployFlow = createDeployFlow({
  store,
  repos: deployRepos,
  status: (r) => deployStatus(realExec, r, config.WORKSPACE_DIR),
  precheck: (env, targets, prev) => runPrechecks({ exec: realExec, gh: realExec, workspaceDir: config.WORKSPACE_DIR, worktreesDir: join(dataDir, 'worktrees') }, env, targets, prev),
  deployEnv: (env, targets, say) =>
    deployEnv(
      { gh: realExec, cwd: config.WORKSPACE_DIR, fetchText, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date(), say, ciLog: (u) => circleciLog(fetchJson, config.CIRCLECI_TOKEN, u) },
      env,
      targets,
      shanghaiDate(new Date()),
    ),
  ...(llm
    ? {
        explain: async (f) =>
          budget.blockedReason() ? undefined : explainDeployFailure({ llm: lightLlm ?? llm, model: currentModel('light'), repo: f.repo, env: f.env, reason: f.reason, log: f.log ?? '', onUsage: track('light') }),
      }
    : {}),
  myAccountId: () => store.get().myAccountId,
  ...(existsSync(join(config.WORKSPACE_DIR, 'career-e2e-testing'))
    ? {
        afterStaging: async (thread: MessageRef, tags: string[]) => {
          if (config.E2E_AFTER_STAGING) {
            try {
              await replyInThread(thread, '🧪 跑一遍 STG 的 onboarding 埋点检查（大约 2 分钟）…');
              const r = await runE2e(realExec, join(config.WORKSPACE_DIR, 'career-e2e-testing'));
              await replyInThread(thread, r ? summarizeE2e(r) : '⚠️ E2E 跑不起来（career-e2e-testing 没装好？在那个目录跑 `npm run install:all`）');
            } catch (err) {
              await replyInThread(thread, `⚠️ E2E 没跑成：${String(err).slice(0, 200)}`).catch(() => undefined);
            }
          }
          // release 文档里的自动用例：整个 release 的回归（和 E2E 开关无关）
          try {
            const qa = await runReleaseQa({ tag: tags.join(' ') || 'staging' });
            if (qa) await replyInThread(thread, qa);
          } catch (err) {
            await replyInThread(thread, `⚠️ QA 用例没跑成：${String(err).slice(0, 200)}`).catch(() => undefined);
          }
        },
      }
    : {}),
  ui: {
    card: (text, blocks) => sendBlocks(text, blocks),
    block: (thread, text, blocks) => postBlocksInThread(thread, text, blocks),
    say: (thread, text) => replyInThread(thread, text),
  },
  ...(jira ? { jira } : {}),
  log: (key, title, kind, text, url) => log(key, title, kind, text, url),
  date: () => shanghaiDate(new Date()),
});
onDeploy((id, action) => deployFlow.act(id, action));
// 上次进程退出时还在跑的部署：改成等你决定（发重试 / 停止卡）
void deployFlow.resetInterrupted().catch((err: unknown) => logger.warn({ err }, '重置中断的部署失败'));

onCommand(/^(?:deploy|部署)$/i, '`部署` 看 release 分支有没有没部署的提交，发部署卡（dev / staging；生产环境永远手动）', async () => {
  if (!deployRepos().length) return '还不能部署：要配好 FIX_BASE_<REPO>（release 分支），并且能读到仓库的 GitHub 地址';
  return (await deployFlow.ask(true)) ?? '';
});

// ---- release 文档里的 QA 用例：staging 部署后自动跑、回填结果；手动用例在子单过 QA 时填 ----
const E2E_DIR = join(config.WORKSPACE_DIR, 'career-e2e-testing');
let qaRunning = false;
const mmdd = () => shanghaiDate(new Date()).slice(5);

/** 这个 release 的用例文件和用例（release 文档，或它链接的 docs/qa-cases/*.md；没有文档返回 undefined） */
async function releaseQa(): Promise<{ path: string; cases: QaCase[]; errors: string[] } | undefined> {
  const release = store.get().release;
  if (!release) return undefined;
  const doc = await findQaDoc(config.WORKSPACE_DIR, release.key);
  if (!doc) return undefined;
  const parsed = parseQaDoc(doc.md);
  return { path: doc.path, cases: parsed.cases, errors: parsed.errors };
}

/** 所有对 release 文档的回填排成一队：读 → 改 → 写不会被另一次回填插进来 */
let qaWrites: Promise<unknown> = Promise.resolve();

/** 回填 Result：写之前重新读一遍文件，只改这些 ID 那几格；先写临时文件再改名（不会写一半） */
function saveQaResults(path: string, results: Record<string, string>): Promise<string[]> {
  if (!Object.keys(results).length) return Promise.resolve([]);
  const job = qaWrites.then(async () => {
    const fresh = await readFile(path, 'utf8');
    const w = writeResults(fresh, results);
    if (w.md !== fresh) {
      const tmp = `${path}.bot-${process.pid}.tmp`;
      await writeFile(tmp, w.md);
      await rename(tmp, path);
    }
    return w.missing;
  });
  qaWrites = job.catch(() => undefined);
  return job;
}

/** 跑自动用例（全部或某张单的），回填并返回一段摘要；没有文档 / 没有自动用例时返回说明 */
async function runReleaseQa(o: { ticket?: string; tag: string }): Promise<string | undefined> {
  const release = store.get().release;
  if (!release) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
  if (!existsSync(E2E_DIR)) return '⚠️ 没有 career-e2e-testing，跑不了自动用例';
  const qa = await releaseQa();
  if (!qa) return `🧾 没找到 ${release.key} 的 release 文档（docs/releases/，开头写 \`Release: ${release.key}\`）。先在 Claude Code 里跑 \`/release ${release.key}\``;
  const cases = o.ticket ? qa.cases.filter((c) => c.ticket === o.ticket) : qa.cases;
  const runs = cases.flatMap(expandRuns);
  const notes = qa.errors.length ? `\n⚠️ 这些用例格式不对，没跑：${qa.errors.join('；')}` : '';
  if (!runs.length) return `🧾 ${o.ticket ?? release.key} 没有自动用例${notes}`;
  if (qaRunning) return '⏳ 已经在跑用例了';
  qaRunning = true;
  try {
    const out = await runQa(realExec, E2E_DIR, runs, join(dataDir, 'qa', shanghaiDate(new Date())));
    if (!out) return '⚠️ 自动用例跑不起来（career-e2e-testing 没装好？在那个目录跑 `npm run install:all`）';
    // 超时：只回填跑完了的用例（一条用例的组合没跑全就不填）
    const finished = out.timedOut ? cases.filter((c) => expandRuns(c).length === out.results.filter((x) => x.caseId === c.id).length) : cases;
    const results = caseResults(finished, out.results, o.tag, mmdd());
    const missing = await saveQaResults(qa.path, results);
    const shots = out.results.filter((x) => !x.ok && x.shot).map((x) => x.shot);
    const timedOut = out.timedOut ? `\n⏱ 超时了：跑完 ${out.results.length} / ${runs.length} 个组合，没跑完的用例这次没回填` : '';
    return `${qaSummary(cases, results)}${timedOut}${shots.length ? `\n_失败截图：${shots.slice(0, 5).map((p) => `\`${p}\``).join(' ')}_` : ''}${missing.length ? `\n⚠️ 文档里找不到 ${missing.join('、')}（跑的时候被改了），这几条没回填` : ''}${notes}`;
  } finally {
    qaRunning = false;
  }
}

/** 子单过了 QA：它还没有结果的手动用例填 ✅ QA */
async function markManualPassed(passedKeys: string[]): Promise<void> {
  const qa = await releaseQa();
  if (!qa) return;
  const results = Object.fromEntries(qa.cases.filter((c) => c.check.kind === 'manual' && !c.result && passedKeys.includes(c.ticket)).map((c) => [c.id, `✅ QA ${mmdd()}`]));
  await saveQaResults(qa.path, results);
}

onCommand(/^(?:qa|跑用例)(?:\s+(\S+))?$/i, '`跑用例` / `跑用例 B2C-123` 在 STG 上跑 release 文档里的自动 QA 用例，回填结果', async (raw) => {
  const ticket = raw ? raw.toUpperCase() : undefined;
  if (ticket && !ISSUE_KEY_RE.test(ticket)) return `任务号格式不对：${raw}`;
  await sendText(`🧾 开始跑${ticket ? ` ${ticket} 的` : ''}自动用例…`);
  return (await runReleaseQa({ ...(ticket ? { ticket } : {}), tag: '手动跑' })) ?? '';
});

// ---- 上线检查：能自动核对的都核对；生产部署永远手动 ----
async function sendChecklist(): Promise<string | undefined> {
  const release = store.get().release;
  if (!release) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
  const items = await runChecklist({
    status: async () => Promise.all(deployRepos().map((r) => deployStatus(realExec, r, config.WORKSPACE_DIR))),
    readEnv: (env, repo) => readEnvFile(realExec, env, repo, config.WORKSPACE_DIR),
    children: async () => (jira ? jira.search(`parent = ${release.key}`, 500) : Promise.reject(new Error('Jira 未启用'))),
    openPrs: async () =>
      Promise.all(
        deployRepos().map(async (r) => {
          const out = await realExec('gh', ['pr', 'list', '--repo', r.slug, '--base', r.branch, '--state', 'open', '--json', 'number,title,url'], { cwd: config.WORKSPACE_DIR, timeoutMs: 60_000 });
          if (out.code !== 0) throw new Error(out.stderr);
          return { repo: r.repo, prs: JSON.parse(out.stdout) as { number: number; title: string; url: string }[] };
        }),
      ),
    state: () => store.get(),
    qa: async () => {
      const qa = await releaseQa();
      if (!qa) return undefined;
      if (!jira) throw new Error('Jira 未启用');
      // 查 Jira 出错直接抛：上线检查里显示「没检查」，不是「没有文档」
      const children = await jira.search(`parent = ${release.key}`, 500);
      return qaProgress(qa.cases, children.map((c) => c.key), qa.errors);
    },
  });
  await sendText(renderChecklist(release, release.launchDate, items, new Date()));
  return undefined;
}

onCommand(/^(?:checklist|上线检查)$/i, '`上线检查` 上线前检查：staging 最新、两个仓库的生产 env、大促时间改回来没有、子单都过了 QA、没合并的 PR', async () => (await sendChecklist()) ?? '');
onCommand(/^(?:launch|上线日期)\s+(\d{4}-\d{2}-\d{2})$/, '`上线日期 2027-01-04` 设定当前 release 的上线日期（上线前 7 / 3 / 1 天 10:00 发上线检查）', async (date) => {
  if (!store.get().release) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
  store.update((s) => {
    if (s.release) Object.assign(s.release, { launchDate: date, checklistSent: [] });
  });
  return `📅 ${store.get().release!.key} 上线日期设为 ${date}，上线前 7 / 3 / 1 天的 10:00 会发上线检查`;
});

onCommand(/^(?:devlog|日报)$/i, '`日报` 立即起草今天的日报（工作日 18:00 也会自动起草）', async () => (await draftTodayDevlog(shanghaiDate(new Date()), false)) ?? '');

onCommand(/^(?:review|复盘|周报)$/i, '`复盘` 立即发一份最近 7 天的周复盘', async () => {
  await sendWeekly(false);
  return '';
});

onCommand(/^(?:learn|学习)$/i, '`学习` 从你改过的草稿里总结写法，提议写进回复规范', async () => (await proposeLearnedRules()) ?? '');

/** 助手建单只建在这个项目里 */
const TICKET_PROJECT = 'B2C';

/** 正在建的单（两次很快的点击只建一次） */
const creatingTickets = new Set<string>();

onCreateTicket(async (id) => {
  const d = store.get().ticketDrafts?.[id];
  if (!d) return '这张建单卡已经过期了';
  if (d.createdKey) return `已经建过了：<${jira?.issueUrl(d.createdKey)}|${d.createdKey}>`;
  if (!jira) return 'Jira 未启用';
  if (creatingTickets.has(id)) return '⏳ 正在建，请稍等';
  creatingTickets.add(id);
  let key: string;
  try {
    key = await createTicket(d);
  } finally {
    creatingTickets.delete(id);
  }
  store.update((s) => {
    if (s.ticketDrafts?.[id]) s.ticketDrafts[id]!.createdKey = key;
  });
  const url = jira.issueUrl(key);
  log(key, d.summary, 'fyi', `按你的确认建了单（${d.issueType}${d.parent ? `，挂在 ${d.parent} 下` : ''}）`, url);
  if (d.channelThread) {
    await postInChannelThread(d.channelThread.channel, d.channelThread.ts, `🎫 Created <${url}|${key}>: ${neutralizeBroadcasts(d.summary, { users: true })}`).catch((err: unknown) =>
      logger.warn({ err }, '建单链接发回频道失败'),
    );
  }
  return `✅ 已建 <${url}|${key}> ${d.summary}`;
});

const createTicket = (d: TicketDraft) =>
  jira!.createIssue({ project: TICKET_PROJECT, issueType: d.issueType, summary: d.summary, description: textToAdf(d.description), ...(d.parent ? { parent: d.parent } : {}) });


/** 修复相关的进度发在这个任务卡片的线程里；没有卡片就发一条新消息 */
async function sayFix(key: string, text: string): Promise<void> {
  try {
    await threadUi(key).say(text);
  } catch {
    await sendText(`*${key}*：${text}`);
  }
}

const quoteLines = (t: string) => `>${t.slice(0, 1500).replace(/\n/g, '\n>')}`;

// ---- 跟进机器人开的 PR：review 意见 → 改 / 回复；合并 → staging tag 部署成功 → 通知 QA ----
const followupFixer =
  fixLlm && config.PR_FOLLOWUP
    ? createFollowupFixer({
        llm: fixLlm,
        model: config.FIX_MODEL,
        workspaceDir: config.WORKSPACE_DIR,
        worktreesDir: join(dataDir, 'worktrees'),
        limits: { maxTurns: config.FIX_MAX_TURNS, maxInputTokens: config.FIX_MAX_INPUT_TOKENS, maxTokensPerTurn: 16_000 },
        exec: realExec,
        gh: realExec,
        onUsage: track('fix'),
      })
    : undefined;

const followup =
  followupFixer && jira
    ? createFollowup({
        store,
        gh: realExec,
        workspaceDir: config.WORKSPACE_DIR,
        stagingPrefix: (repo) => STAGING_TAG_PREFIX[repo],
        async onFeedback(key, pr, items) {
          // 你自己开的 PR：机器人不往你的分支推代码，只转告你
          if (store.get().issues[key]?.fix?.adopted) {
            const lines = items.map((i) => `• *${i.by}*${i.where ? ` \`${i.where}\`` : ''}：${i.body.slice(0, 300)}`);
            await sayFix(key, `👀 你的 PR 有 ${items.length} 条新意见 ${pr.url}\n${lines.join('\n')}`);
            log(key, issueTitle(key), 'ask', `你的 PR 有 ${items.length} 条新意见`, pr.url);
            return;
          }
          const blocked = budget.blockedReason();
          if (blocked) {
            // 没处理就不算看过：预算恢复后下次跟进再处理
            store.update((s) => {
              const f = s.issues[key]?.fix?.followup;
              if (f) f.seen = f.seen.filter((id) => !items.some((i) => i.id === id));
            });
            return;
          }
          await sayFix(key, `👀 PR 有 ${items.length} 条新意见（${[...new Set(items.map((i) => i.by))].join('、')}），正在处理… ${pr.url}`);
          const r = await followupFixer.respond({ key, pr, items, triage: store.get().issues[key]?.triage });
          if ('error' in r) {
            await sayFix(key, `❌ 处理 PR 意见没做成：${r.error}`);
            log(key, issueTitle(key), 'failed', `PR 意见没处理成：${r.error.slice(0, 150)}`, pr.url);
            return;
          }
          await sayFix(key, `${r.changed ? `:sherlock-done: ✅ 已按意见修改并 push（${r.sha}）` : '💬 只回答，没改代码'}，PR 上的回复：\n${quoteLines(r.reply)}`);
          // 记成知会：周复盘里的「开 PR / 自动回复」只算 Jira 上的
          log(key, issueTitle(key), 'fyi', r.changed ? `按 PR 意见改了代码（${r.sha}）` : '回答了 PR 上的问题', pr.url);
        },
        async onChecksFailed(key, url, names) {
          await sayFix(key, `⚠️ PR 检查失败：${names.join('、')} ${url}`);
          log(key, issueTitle(key), 'failed', `PR 检查失败：${names.join('、')}`, url);
        },
        async onMerged(key, url) {
          await sayFix(key, `🔀 PR 已合并，等 staging tag 部署后通知 QA ${url}`);
          log(key, issueTitle(key), 'fyi', 'PR 已合并，等上 STG', url);
        },
        async onClosed(key, url) {
          await sayFix(key, `🚫 PR 没合并就被关了，不再跟进 ${url}`);
          log(key, issueTitle(key), 'fyi', 'PR 被关掉（没合并）', url);
        },
        async onStagingFailed(key, tag) {
          await sayFix(key, `⚠️ ${tag} 部署失败（CircleCI），修好重新打 tag 后我再通知 QA`);
          log(key, issueTitle(key), 'failed', `${tag} 部署失败`);
        },
        async onRoundCap(key, url, items) {
          await sayFix(key, `✋ PR 已经自动处理了 ${MAX_FOLLOWUP_ROUNDS} 轮意见，新的 ${items.length} 条（${[...new Set(items.map((i) => i.by))].join('、')}）交给你 ${url}`);
          log(key, issueTitle(key), 'ask', `PR 意见超过 ${MAX_FOLLOWUP_ROUNDS} 轮，等你处理`, url);
        },
        async onStaging(key, deploys) {
          const title = issueTitle(key);
          const tags = deploys.map((d) => d.tag).join('、');
          const followupOf = () => store.get().issues[key]?.fix?.followup;
          try {
            // 已经过了 STG（比如机器人停着的时候 QA 已经验完）：不再让 QA 验证，只告诉你
            const status = (await jira!.getIssue(key)).fields.status?.name ?? '';
            if (isFixedStage(status) && !followupOf()?.stgCommentUrl) {
              await sayFix(key, `🚀 已上 STG（${tags}），Jira 已经是 ${status}，没再通知 QA`);
              log(key, title, 'fyi', `已上 STG（${tags}），Jira 已是 ${status}`);
              return;
            }
            if (!(autopilotOn() && key.startsWith('B2C-'))) {
              // 自动驾驶暂停 / 不是 B2C：起草好，你点发送
              const ref = store.get().issues[key]?.slack ?? (await sendText(`🚀 *${key}* 已上 STG（${tags}）`));
              await replyFlow.createDraft(key, stagingComment(deploys, store.get().issues[key]?.fix?.qaNotes, await commentCases(key)), replyUiAt(ref.channel, ref.ts));
              log(key, title, 'ask', `已上 STG（${tags}），通知 QA 的评论等你发`);
              return;
            }
            // 评论只发一次：改状态失败重试时跳过
            let commentUrl = followupOf()?.stgCommentUrl;
            if (!commentUrl) {
              ({ commentUrl } = await replyFlow.autoSend(key, stagingComment(deploys, store.get().issues[key]?.fix?.qaNotes, await commentCases(key))));
              store.update((s) => {
                const f = s.issues[key]?.fix?.followup;
                if (f) f.stgCommentUrl = commentUrl;
              });
            }
            const moved = isFixedStage(status) ? 'already' : await jira!.transitionTo(key, 'In STG');
            const note = moved === 'moved' ? '，状态改为 In STG' : moved === 'unavailable' ? '（工作流里没有到 In STG 的转换，状态没改）' : '';
            await sayFix(key, `🚀 已上 STG（${tags}），在 Jira 通知了 QA${note} <${commentUrl}|查看评论>`);
            log(key, title, 'reply', `已上 STG（${tags}），通知 QA 验证${note}`, commentUrl);
          } catch (err) {
            await sayFix(key, `⚠️ 已上 STG（${tags}），但通知 QA 没做成：${String(err).slice(0, 200)}。下次跟进会再试`).catch(() => undefined);
            throw err;
          }
        },
      })
    : undefined;
/** 「请验证」评论里附上 release 文档里这张单的 QA 用例 */
async function commentCases(key: string): Promise<string> {
  const qa = await releaseQa().catch(() => undefined);
  return qa ? casesForComment(qa.cases.filter((c) => c.ticket === key)) : '';
}

/** 发过交接简报、你自己修的单：找你开的 fix/<KEY>-* PR，接回跟进（合并 / 上 STG 通知 QA） */
async function adoptOwnerPrs(): Promise<void> {
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  for (const [key, rec] of Object.entries(store.get().issues)) {
    if (!rec.brief || rec.brief.at < monthAgo) continue;
    if (rec.fix && rec.fix.status !== 'failed') continue;
    const repos = rec.triage?.affectedRepos ?? [];
    const found: { repo: string; url: string; branch: string }[] = [];
    for (const repo of repos) {
      const slug = repoSlugs.get(repo);
      if (!slug) continue;
      const exclude = [...(rec.fixHistory ?? []).map((f) => f.branch), rec.fix?.branch].filter((b): b is string => !!b);
      const pr = await findOwnerPr(realExec, slug, key, config.WORKSPACE_DIR, { since: rec.brief.at, exclude }).catch((err: unknown) => {
        logger.warn({ err, key, repo }, '找你的 PR 失败');
        return undefined;
      });
      if (pr) found.push({ repo, ...pr });
    }
    if (!found.length) continue;
    store.update((s) => {
      const r = s.issues[key];
      if (r) r.fix = { status: 'pr_opened', repos: found.map((f) => f.repo), prUrls: found.map((f) => f.url), branch: found[0]!.branch, adopted: true, at: new Date().toISOString() };
    });
    await sayFix(key, `🔗 找到你开的 PR，接着跟进合并和上 STG：${found.map((f) => f.url).join(' ')}`);
    log(key, issueTitle(key), 'fyi', '接回你开的 PR', found[0]!.url);
  }
}
const runFollowup = async () => {
  await adoptOwnerPrs().catch((err: unknown) => logger.warn({ err }, '接回你的 PR 出错'));
  await followup?.check();
};

let lastFollowupAt = 0;
const FOLLOWUP_EVERY_MS = 10 * 60_000;

/** 规则不让自动做时，给决策卡补上默认选项 */
function askOptions(plan: JudgePlan, wanted: JudgePlan['kind']): JudgeOption[] {
  if (plan.options?.length) return plan.options;
  if (wanted === 'reply' && plan.reply) return [{ label: '📤 发这条回复', action: 'reply', reply: plan.reply }, { label: '⏸ 暂缓', action: 'defer' }];
  if (wanted === 'fix') return [{ label: '🛠 修复', action: 'fix' }, { label: '⏸ 暂缓', action: 'defer' }];
  return [{ label: '⏸ 暂缓', action: 'defer' }];
}

async function askOwner(e: IssueChangedEvent, plan: JudgePlan, why?: string, wanted: JudgePlan['kind'] = plan.kind): Promise<void> {
  const card = { ...plan, options: askOptions(plan, wanted) };
  const old = store.get().issues[e.issue.key]?.pendingDecision;
  if (old && !old.doneAt) await updateText({ channel: old.channel, ts: old.ts }, `❓ ${e.issue.key}：这张卡已被新的卡片替换`).catch(() => undefined);
  const ref = await postDecision({ issueKey: e.issue.key, title: e.issue.fields.summary, url: e.url, plan: card, ...(why ? { why } : {}) });
  patchIssue(store, e.issue, { pendingDecision: { plan: card, ...ref }, slack: ref, unread: true });
  log(e.issue.key, e.issue.fields.summary, 'ask', card.question ?? plan.summary);
}

/** 自动修复：分析 → 门槛 → 修；门槛不过就问你 */
async function autopilotFix(e: IssueChangedEvent, plan: JudgePlan): Promise<void> {
  if (!analyze || !fixer) return askOwner(e, plan, '修复功能没启用', 'fix');
  const summary = await analyze(e);
  const myAccountId = store.get().myAccountId ?? '';
  const gate = await evaluateAutoFix({
    assignedToMe: e.issue.fields.assignee?.accountId === myAccountId,
    triage: summary,
    autoFix: true,
    fix: store.get().issues[e.issue.key]?.fix,
    bases: fixBases,
    workspaceDir: config.WORKSPACE_DIR,
    exec: realExec,
  });
  patchIssue(store, e.issue, { triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) } });
  // 不是你的单 / 已经有修复记录：先说清楚为什么不修，不出方案卡
  const existing = store.get().issues[e.issue.key]?.fix;
  if (e.issue.fields.assignee?.accountId !== myAccountId || existing?.status === 'running' || existing?.status === 'pr_opened') {
    return askOwner(e, plan, gate.ok ? undefined : `想修但不满足自动修复条件：${gate.reason}`, 'fix');
  }
  // 有多种修法 / 有风险：先发方案卡，你选了再修
  const reasons = planReasons(summary);
  if (reasons.length) return postPlan(e.issue.key, summary, reasons);
  // 不满足自动修复门槛：问你要不要修（选了修复走手动流程，不受门槛限制）
  if (!gate.ok) return askOwner(e, plan, `想修但不满足自动修复条件：${gate.reason}`, 'fix');
  const ref = await sendTriage(summary, undefined, { autoFixing: true });
  patchIssue(store, e.issue, { slack: ref });
  await autoFix(e.issue.key);
  await afterFix(e.issue.key, ref, plan.summary);
}

/** QA 打回：旧修复归档（可以重修），并且不等总结、马上提醒你 */
async function onBounce(e: IssueChangedEvent, notify: boolean): Promise<void> {
  if (!isBounce(e.changes)) return;
  const status = e.changes.find((c) => c.kind === 'field' && c.field === 'status');
  log(e.issue.key, e.issue.fields.summary, 'fyi', `🔁 QA 打回：${status?.detail ?? ''}`);
  store.update((s) => {
    const rec = s.issues[e.issue.key];
    if (rec) s.issues[e.issue.key] = archiveFix(rec);
  });
  if (notify) await sendNotice(e, { buttons: true }).catch((err: unknown) => logger.warn({ err }, '打回提醒发送失败'));
}

async function autopilotHandle(e: IssueChangedEvent): Promise<void> {
  const key = e.issue.key;
  const title = e.issue.fields.summary;
  const realtime = !!store.get().autopilot?.realtime;
  // 发提醒失败不能让这次轮询中断
  if (realtime) await sendNotice(e, { buttons: true }).catch((err: unknown) => logger.warn({ err }, '实时提醒发送失败'));
  await onBounce(e, !realtime);
  // 已经到 STG（或之后）= 修好了：只是状态 / 字段变化就记一笔，不调模型、不问你；有人评论（比如 QA 说还有问题）照常判断
  const stage = e.issue.fields.status?.name ?? '';
  if (isFixedStage(stage) && !e.changes.some((c) => c.kind === 'comment')) {
    log(key, title, 'fyi', `${stage}：${e.changes.map((c) => c.detail).join('；').slice(0, 150)}`);
    return;
  }
  const overBudget = budget.blockedReason();
  if (overBudget) {
    log(key, title, 'fyi', `${overBudget}，这次变化没处理：${e.changes.map((c) => c.detail).join('；').slice(0, 200)}`);
    return;
  }
  let plan: JudgePlan;
  try {
    plan = await judge!(e);
  } catch (err) {
    logger.error({ err, key }, '自动驾驶判断失败');
    log(key, title, 'failed', `判断失败：${String(err).slice(0, 150)}`);
    // 判断失败也不能把变化吞掉：发一条轻提醒
    if (!store.get().autopilot?.realtime) await sendNotice(e, { buttons: true }).catch((err2: unknown) => logger.warn({ err: err2 }, '提醒发送失败'));
    return;
  }
  const activity = latestActivity(e.changes);
  if (activity) patchIssue(store, e.issue, { lastActivity: activity });
  const f = e.issue.fields;
  const newIds = new Set(e.changes.map((c) => c.commentId).filter(Boolean));
  const knownText = [
    f.summary,
    adfToText(f.description),
    ...(f.comment?.comments ?? []).filter((c) => !newIds.has(c.id)).map((c) => adfToText(c.body)),
  ].join('\n');
  const decided = decideAction(plan, {
    enabled: autopilotOn(),
    repliesToday: repliesToday(store.get(), key, new Date()),
    project: key.split('-')[0] ?? '',
    otherComment: e.changes.some((c) => c.kind === 'comment'),
    mine: f.assignee?.accountId === store.get().myAccountId,
    mentionedMe: e.changes.some((c) => c.mentionsMe),
    knownText,
  });
  // 判断之后的执行出错不能抛回轮询：否则这次变化下次会被重新判断，甚至重复发评论
  try {
    if (decided.action === 'reply') {
      const { commentUrl } = await replyFlow.autoSend(key, plan.reply!);
      log(key, title, 'reply', plan.summary, commentUrl);
    } else if (decided.action === 'fix') {
      await autopilotFix(e, plan);
    } else if (decided.action === 'ask') {
      await askOwner(e, plan, decided.why, plan.kind);
    } else {
      log(key, title, 'fyi', plan.summary);
    }
  } catch (err) {
    logger.error({ err, key, action: decided.action }, '自动驾驶执行失败');
    log(key, title, 'failed', `${decided.action} 没做成：${String(err).slice(0, 150)}`);
    await sendNotice(e, { buttons: true, extra: `⚠️ 自动处理没做成（${decided.action}）：${String(err).slice(0, 200)}` }).catch(() => undefined);
  }
}

/** 当前 release 的「我的待跟进」；没监控 release / 没有 Jira 时返回 undefined */
async function todoReport(): Promise<ReturnType<typeof buildTodo> | undefined> {
  const release = store.get().release;
  if (!release || !jira) return undefined;
  const myAccountId = store.get().myAccountId ?? '';
  const children = await jira.search(`parent = ${release.key}`, 500);
  // 分组要看最后一条评论：只给我的、没关闭的取详情
  const mine = children.filter((i) => i.fields.assignee?.accountId === myAccountId && i.fields.status?.statusCategory?.key !== 'done' && !isFixedStage(i.fields.status?.name ?? ''));
  const issues = [];
  for (const i of mine) issues.push(await jira.getIssue(i.key));
  return buildTodo({ release, issues, state: store.get(), myAccountId, now: new Date(), issueUrl: (k) => jira!.issueUrl(k) });
}

/** 发待跟进列表；久等的任务另发一张带「📤 追问」按钮的卡 */
async function sendTodo(opts: { listOnly?: boolean; staleOnly?: boolean } = {}): Promise<string | undefined> {
  const todo = await todoReport();
  if (!todo) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
  if (!opts.staleOnly) await sendText(todo.text);
  if (!opts.listOnly && todo.stale.length) await sendBlocks(`⏰ 等别人回复超过 2 天的任务（${todo.stale.length}）`, todoNudgeBlocks(todo.stale));
  return undefined;
}

onCommand(/^(?:todo|待办|待跟进)$/i, '`待办` 当前 release 里你的待跟进：等你决定 / 等别人回复 / 修复中 / 暂缓 / 等你处理', async () => (await sendTodo()) ?? '');

onNudge(async (issueKey, thread) => {
  if (!jira) return 'Jira 未启用';
  const who = waitingOn(await jira.getIssue(issueKey), store.get().myAccountId ?? '');
  if (!who) return '这个任务已经有人回复了，不用追问';
  await replyFlow.createDraft(issueKey, nudgeText(who), replyUiAt(thread.channel, thread.ts));
  return `✍️ 追问草稿在线程里，改好点「发送到 Jira」`;
});

/**
 * 扫一遍当前 release：分配给你、没关闭、还没处理过的子任务逐个交给自动驾驶（能修的修，要拿主意的问你），
 * 完了发一份小结。放进 watcher 的串行队列，不和轮询、修复同时跑。
 */
function queueSweep(why: string): string {
  const release = store.get().release;
  if (!release) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
  if (!watcher || !jira || !judge) return '自动驾驶没启用（需要 Jira 和模型配置）';
  const queued = watcher.enqueueJob('sweep', async () => {
    const started = new Date().toISOString();
    const children = await jira!.search(`parent = ${release.key}`, 500);
    const picks = sweepCandidates(store.get(), children);
    if (!picks.length) {
      await sendText(`🧹 ${why}：${release.key} 下没有需要我主动处理的子任务，下面是你的待跟进`);
      await sendTodo();
      return;
    }
    await sendText(`🧹 ${why}：开始处理 ${release.key} 下 ${picks.length} 个你的子任务…`);
    let done = 0;
    for (const c of picks) {
      if (budget.blockedReason()) break;
      try {
        const issue = await jira!.getIssue(c.key);
        await autopilotHandle({
          issue,
          url: jira!.issueUrl(c.key),
          changes: [{ kind: 'sweep', at: new Date().toISOString(), by: '机器人', detail: `扫一遍：${issue.fields.status?.name ?? '?'}，还没处理` }],
          source: 'poll',
        });
        // 记下处理时的 updated（处理本身可能发了评论，取处理之后的值），没再变就不重复扫
        const after = await jira!.getIssue(c.key).catch(() => issue);
        patchIssue(store, after, { sweptUpdated: after.fields.updated });
        done++;
      } catch (err) {
        logger.error({ err, key: c.key }, '扫一遍处理失败');
        log(c.key, c.fields.summary, 'failed', `扫一遍没做成：${String(err).slice(0, 150)}`);
      }
    }
    const left = picks.length - done;
    const summary = renderSummary(store.get().autopilotLog ?? [], {
      since: started,
      label: `🧹 ${release.key} 扫一遍`,
      issueUrl: (k) => jira!.issueUrl(k),
    });
    await sendText(left ? `${summary}\n\n:sherlock-offline: 💰 ${budget.blockedReason() ?? ''} 还有 ${left} 个没处理，明天继续` : summary);
    await sendTodo().catch((err: unknown) => logger.warn({ err }, '发待跟进失败'));
  });
  return queued ? `🧹 已排队扫一遍 ${release.key}，处理完发小结` : '⏳ 已经在扫了';
}

/** 有效变化：自动驾驶开着就交给它；否则新分配给你的 / 手动要求的跑 AI 分析，其余只发轻提醒 */
async function handleChange(e: IssueChangedEvent): Promise<void> {
  if (judge && e.source !== 'manual') return autopilotHandle(e);
  await onBounce(e, false);
  const myAccountId = store.get().myAccountId ?? '';
  if (routeChange(e, myAccountId) === 'notice') {
    await sendNotice(e, { buttons: true });
    return;
  }

  const overBudget = analyze ? budget.blockedReason() : undefined;
  if (!analyze || overBudget) {
    const why = overBudget ? `:sherlock-offline: 💰 ${overBudget}，这次没有做 AI 分析。` : 'AI 分析未启用（.env 里没有模型配置）。';
    if (e.thread) await replyInThread(e.thread, why);
    else await sendNotice(e, { buttons: true, extra: why });
    return;
  }

  // 点提醒上的「🧠 分析」：结果发在那个线程里；否则发一条新的根消息
  const thread = e.thread;
  const ref = thread
    ? await postInThread(thread, `🔍 正在分析 ${e.issue.key}…`)
    : await sendText(`🔍 正在分析 <${e.url}|${e.issue.key}> ${e.issue.fields.summary}…`);
  /** 修复进度、自动评论都发在这个线程里 */
  const threadRoot = thread ?? ref;
  try {
    const summary = await analyze(e);
    const gate = fixer
      ? await evaluateAutoFix({
          assignedToMe: e.issue.fields.assignee?.accountId === myAccountId,
          triage: summary,
          autoFix: config.AUTO_FIX,
          fix: store.get().issues[e.issue.key]?.fix,
          bases: fixBases,
          workspaceDir: config.WORKSPACE_DIR,
          exec: realExec,
        })
      : undefined;
    // 这次分析本身可能刚好把预算用完：那就不显示"正在修复"，保留按钮
    const plan = planAfterAnalysis(gate, budget.blockedReason());
    await sendTriage(summary, ref, plan.card);
    const activity = latestActivity(e.changes);
    const rec = store.get().issues[e.issue.key];
    patchIssue(store, e.issue, {
      triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) },
      slack: threadRoot,
      // 你自己点的分析不算"新动静"
      ...(e.source !== 'manual' ? { unread: true, ...(activity ? { lastActivity: activity } : {}) } : {}),
      // 自动分析出的卡片也当作这个任务的提醒线程，之后的变化续在这里
      ...(!thread && !rec?.notice ? { notice: { ...threadRoot, count: 1, lines: [`🧠 ${summary.symptom.slice(0, 200)}`] } } : {}),
    });
    // handleChange 本身就在 watcher 的串行队列里，直接 await 即可
    if (plan.autoFix && fixer) {
      const reasons = planReasons(summary);
      if (reasons.length) await postPlan(e.issue.key, summary, reasons, threadRoot);
      else {
        await autoFix(e.issue.key);
        await afterFix(e.issue.key, threadRoot, '自动修复');
      }
    }
  } catch (err) {
    logger.error({ err, key: e.issue.key }, 'AI 分析失败');
    await updateNotice(ref, noticeView(e), { buttons: !thread });
    await replyInThread(threadRoot, `❌ AI 分析失败：${String(err).slice(0, 500)}\n可以再点「🧠 分析」或私信 \`分析 ${e.issue.key}\` 重试。`);
    patchIssue(store, e.issue, {
      slack: threadRoot,
      unread: true,
      ...(!thread ? { notice: { ...threadRoot, count: 1, lines: noticeView(e).lines } } : {}),
    });
  }
}

/** 自动修复出错只提醒，不能让 watcher 以为通知失败而重新分析 */
async function autoFix(key: string): Promise<void> {
  const overBudget = budget.blockedReason();
  if (overBudget) {
    await threadUi(key)
      .say(`:sherlock-offline: 💰 ${overBudget}，这次不自动修复。明天私信「分析 ${key}」出新卡片后可以点「修复」。`)
      .catch(() => undefined);
    return;
  }
  try {
    await fixer!.fix(key, threadUi(key));
  } catch (err) {
    logger.error({ err, key }, '自动修复出错');
    const text = `:sherlock-oops: ❌ ${key} 自动修复出错：${String(err).slice(0, 500)}`;
    try {
      await threadUi(key).say(text);
    } catch {
      await sendText(text).catch(() => undefined);
    }
  }
}

function recordDecision(key: string, decision: Exclude<Decision, 'reply'>): void {
  store.update((s) => {
    const rec = s.issues[key];
    if (rec) rec.decision = decision;
  });
}

onDecision('defer', async ({ issueKey, reply }) => {
  recordDecision(issueKey, 'defer');
  await reply(`⏸ 已暂缓 *${issueKey}*。之后有新的有效更新会重新分析并提醒你。`);
});
onDecision('fix', async ({ issueKey, channel, threadTs, reply }) => {
  if (!fixer) {
    await reply('自动修复未启用（.env 里没有 Bedrock 配置）');
    return;
  }
  if (!watcher) {
    await reply('Jira 监控未启用，没法修复（.env 里的 Jira 配置还没填全）');
    return;
  }
  const overBudget = budget.blockedReason();
  if (overBudget) {
    await reply(`:sherlock-offline: 💰 ${overBudget}，修复先暂停。`);
    return;
  }
  recordDecision(issueKey, 'fix');
  const ui = replyUiAt(channel, threadTs);
  const queued = watcher.enqueueJob(issueKey, async () => {
    // 排队期间预算可能已经用完
    const blockedNow = budget.blockedReason();
    if (blockedNow) {
      await ui.say(`:sherlock-offline: 💰 ${blockedNow}，这次修复没有开始。`).catch(() => undefined);
      return;
    }
    fixThreads.set(issueKey, ui);
    try {
      const thread = { channel, ts: threadTs };
      const triage = store.get().issues[issueKey]?.triage;
      const plan = chosenPlan(issueKey);
      const reasons = triage && !plan ? planReasons(triage) : [];
      // 有风险 / 有多种修法：先选方案
      if (triage && reasons.length) {
        await postPlan(issueKey, triage, reasons, thread);
        return;
      }
      await fixer.fix(issueKey, ui, plan ? { plan } : {});
      await afterFix(issueKey, thread, '你点了修复');
    } catch (err) {
      logger.error({ err, issueKey }, '修复出错');
      await ui.say(`:sherlock-oops: ❌ ${issueKey} 修复出错：${String(err).slice(0, 500)}`).catch(() => undefined);
    } finally {
      fixThreads.delete(issueKey);
    }
  });
  await reply(queued ? `🛠 已排队修复 *${issueKey}*，进度会发在这个线程里` : `⏳ ${issueKey} 已在队列中`);
});
onReply(replyFlow);

// ---- 方案卡 / 交接简报 ----
/** 仓库目录名 → GitHub owner/repo（从 origin 地址读，简报里的代码链接用） */
const repoSlugs = new Map<string, string>();
async function loadRepoSlugs(): Promise<void> {
  for (const repo of Object.keys(STAGING_TAG_PREFIX)) {
    const dir = join(config.WORKSPACE_DIR, repo);
    const r = await realExec('git', ['-C', dir, 'remote', 'get-url', 'origin'], { cwd: config.WORKSPACE_DIR, timeoutMs: 10_000 }).catch(() => undefined);
    const m = r?.code === 0 ? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(r.stdout) : null;
    if (m) repoSlugs.set(repo, m[1]!);
  }
}
void loadRepoSlugs();
const BRIEFS_DIR = join(dataDir, 'briefs');

/** 你自己修：把分析结果整理成交接简报，存到 data/briefs/<KEY>.md 并发在线程里 */
async function sendBrief(key: string, thread: MessageRef, note?: string): Promise<string> {
  const t = store.get().issues[key]?.triage;
  if (!t) return `还没有 ${key} 的分析结果，先发「分析 ${key}」`;
  const path = join(BRIEFS_DIR, `${key}.md`);
  const b = buildBrief(t, { repoSlug: (r) => repoSlugs.get(r), base: (r) => fixBases[r] ?? 'main', briefPath: path });
  await mkdir(BRIEFS_DIR, { recursive: true });
  await writeFile(path, b.markdown);
  await postInThread(thread, note ? `${note}\n\n${b.slack}` : b.slack);
  store.update((s) => {
    const r = s.issues[key];
    if (r) r.brief = { at: new Date().toISOString(), path };
  });
  log(key, issueTitle(key), 'fyi', '你自己修：准备了交接简报');
  return '交接简报发在线程里';
}

/** 修之前的方案卡：发在 thread 里（没有就发在私信根部），记下来等你选 */
async function postPlan(key: string, triage: TriageSummary, reasons: string[], thread?: MessageRef): Promise<void> {
  const options: FixOption[] = triage.fixOptions?.length ? triage.fixOptions : [{ title: '按分析的方案', approach: triage.fixPlan, files: [], tradeoffs: '', recommended: true }];
  const card = { issueKey: key, title: triage.title, url: triage.issueUrl ?? jira?.issueUrl(key) ?? key, reasons, options };
  const text = `🧭 ${key} 修之前先选方案`;
  // 还没回的旧方案卡 / 决策卡：标成已被替换，免得点了旧的
  const old = store.get().issues[key];
  if (old?.plan && !old.plan.doneAt) await updateText({ channel: old.plan.channel, ts: old.plan.ts }, `🧭 ${key}：这张方案卡已被新的替换`).catch(() => undefined);
  if (old?.pendingDecision && !old.pendingDecision.doneAt) {
    await updateText({ channel: old.pendingDecision.channel, ts: old.pendingDecision.ts }, `❓ ${key}：这张卡已被方案卡替换`).catch(() => undefined);
  }
  const ref = thread ? await postBlocksInThread(thread, text, planCardBlocks(card)) : await sendBlocks(text, planCardBlocks(card));
  store.update((s) => {
    const r = s.issues[key];
    if (!r) return;
    r.plan = { options, channel: ref.channel, ts: ref.ts };
    r.unread = true;
    if (r.pendingDecision && !r.pendingDecision.doneAt) r.pendingDecision.doneAt = new Date().toISOString();
  });
  log(key, triage.title, 'ask', `修之前先选方案（${reasons.join('、')}）`);
}

/** 修复跑完：记一笔；AI 审查没通过时附上交接简报和「重新修」按钮 */
async function afterFix(key: string, thread: MessageRef, why: string): Promise<void> {
  const fix = store.get().issues[key]?.fix;
  if (fix?.status === 'pr_opened') {
    log(key, issueTitle(key), 'fix', why, fix.prUrls?.[0]);
    return;
  }
  log(key, issueTitle(key), 'failed', `修复没完成：${fix?.error ?? '见线程'}`);
  if (fix?.error?.startsWith('AI 审查')) {
    // 重修会先清掉这个 worktree：不让你在里面改，自己修就照简报在主仓库新开分支
    const where = fix.worktree ? `改到一半的代码在 \`${fix.worktree}\`，只供参考，点「重新修」时会清掉；要自己修就照下面的简报新开 \`fix/${key}-…\` 分支。` : '';
    await sendBrief(key, thread, `🔍 AI 审查没通过，这次没开 PR。${where}`).catch((err: unknown) => logger.warn({ err, key }, '发交接简报失败'));
    await postBlocksInThread(thread, `重新修 ${key}？`, fixConfirmBlocks(key, '按审查意见重新修')).catch(() => undefined);
  }
}

/** 方案卡还有效（是这张卡、还没选过）；只检查不标记 */
function peekPlan(key: string, card: MessageRef): { options: FixOption[] } | string {
  const p = store.get().issues[key]?.plan;
  if (!p || p.ts !== card.ts) return '这张方案卡已经过期了';
  if (p.doneAt) return '这张卡已经选过了';
  return p;
}

/** 真的开始做了才把方案卡标成已选（没做成时卡片还能再点） */
function markPlan(key: string, chosen?: number): void {
  store.update((s) => {
    const r = s.issues[key];
    if (r?.plan) Object.assign(r.plan, { doneAt: new Date().toISOString(), ...(chosen !== undefined ? { chosen } : {}) });
  });
}

/** 上次在方案卡上选的方案（重修 / 点「修复」时沿用，不再问一遍） */
function chosenPlan(key: string): FixOption | undefined {
  const p = store.get().issues[key]?.plan;
  return p?.doneAt && p.chosen !== undefined ? p.options[p.chosen] : undefined;
}

const again = (text: string) => ({ text, again: true as const });

onPlan({
  async choose(key, index, card, thread) {
    const p = peekPlan(key, card);
    if (typeof p === 'string') return p;
    const option = p.options[index];
    if (!option) return '没有这个方案';
    const result = queueManualFix(key, thread, (t) => replyInThread(thread, t), `按方案「${option.title}」修`, { plan: option });
    if (!result.startsWith('已排队')) return again(`⚠️ ${result}`);
    markPlan(key, index);
    // 开始做了：还在待办的单改到 In Progress
    await jira?.transitionTo(key, 'In Progress', { onlyFromCategory: 'new' }).catch((err: unknown) => logger.warn({ err, key }, '改 In Progress 失败'));
    return result;
  },
  async self(key, card, thread) {
    const p = peekPlan(key, card);
    if (typeof p === 'string') return p;
    const result = await sendBrief(key, thread);
    markPlan(key);
    log(key, issueTitle(key), 'fyi', '你选择自己修');
    return result;
  },
  async feedback(key, text, card, thread) {
    const p = peekPlan(key, card);
    if (typeof p === 'string') return p;
    if (!watcher || !analyze || !jira) return again('分析功能没启用');
    const blocked = budget.blockedReason();
    if (blocked) return again(`:sherlock-offline: 💰 ${blocked}，没法重新出方案`);
    const queued = watcher.enqueueJob(key, async () => {
      try {
        const issue = await jira!.getIssue(key);
        const summary = await analyze!({
          issue,
          url: jira!.issueUrl(key),
          changes: [{ kind: 'manual', at: new Date().toISOString(), by: 'Sunny', detail: `Sunny 对上一版方案的意见（按这个重新出方案）：${text}` }],
          source: 'manual',
        });
        patchIssue(store, issue, { triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) } });
        await postPlan(key, summary, planReasons(summary).length ? planReasons(summary) : ['按你的意见重新出的方案'], thread);
      } catch (err) {
        await replyInThread(thread, `❌ 重新出方案失败：${String(err).slice(0, 300)}`);
      }
    });
    if (!queued) return again('已在队列中，稍后再试');
    markPlan(key);
    return '已排队重新出方案，新方案卡发在线程里';
  },
});

/**
 * 你明确要求的修复（决策卡选了修复 / 助手提议后点了「🛠 修复」）：先分析，再走修复流程，不受自动门槛限制。
 * 进度发在 thread 里；返回给按钮显示的结果。
 */
function queueManualFix(issueKey: string, thread: MessageRef, reply: (t: string) => Promise<void>, why: string, opts: { plan?: FixOption } = {}): string {
  // 重修 / 再点修复：沿用上次在方案卡上选的方案
  const plan = opts.plan ?? chosenPlan(issueKey);
  if (plan) opts = { plan };
  if (!watcher || !analyze || !fixer || !jira) return '修复功能没启用';
  const blocked = budget.blockedReason();
  if (blocked) return blocked;
  const ui = replyUiAt(thread.channel, thread.ts);
  const queued = watcher.enqueueJob(issueKey, async () => {
    // 排队期间预算可能已经用完
    const blockedNow = budget.blockedReason();
    if (blockedNow) return reply(`:sherlock-offline: 💰 ${blockedNow}，这次修复没有开始。`);
    fixThreads.set(issueKey, ui);
    const title = issueTitle(issueKey);
    try {
      const issue = await jira!.getIssue(issueKey);
      const e: IssueChangedEvent = {
        issue,
        url: jira!.issueUrl(issueKey),
        changes: [{ kind: 'manual', at: new Date().toISOString(), detail: why }],
        source: 'manual',
      };
      // 从方案卡选了方案：用那次的分析结果，不重新分析
      if (!opts.plan || !store.get().issues[issueKey]?.triage) {
        const summary = await analyze!(e);
        patchIssue(store, issue, { triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) }, slack: thread });
        const reasons = planReasons(summary);
        if (!opts.plan && reasons.length) {
          await postPlan(issueKey, summary, reasons, thread);
          return;
        }
      }
      await fixer!.fix(issueKey, ui, opts.plan ? { plan: opts.plan } : {});
      await afterFix(issueKey, thread, why);
    } catch (err) {
      await reply(`:sherlock-oops: ❌ 修复出错：${String(err).slice(0, 300)}`);
    } finally {
      fixThreads.delete(issueKey);
    }
  });
  return queued ? '已排队修复，进度发在这个线程里' : '已在队列中';
}

onAssistantFix(async ({ issueKey, thread, reply }) => queueManualFix(issueKey, thread, reply, '你让助手修复'));

// 决策卡上的选项
onAutopilotOption(async ({ issueKey, index, thread, reply }) => {
  const pending = store.get().issues[issueKey]?.pendingDecision;
  const resolved = resolveOption(pending, thread.ts, index);
  if (resolved.error) return resolved.error;
  store.update((s) => {
    if (s.issues[issueKey]?.pendingDecision) s.issues[issueKey]!.pendingDecision!.doneAt = new Date().toISOString();
  });
  const title = issueTitle(issueKey);
  if (resolved.self) {
    log(issueKey, title, 'fyi', '你选择自己处理');
    if (!store.get().issues[issueKey]?.triage) return `好的，交给你（还没有分析结果，发「分析 ${issueKey}」后可以出交接简报）`;
    return `好的，交给你。${await sendBrief(issueKey, thread)}`;
  }
  const opt = resolved.option!;
  if (opt.action === 'reply') {
    const { commentUrl } = await replyFlow.autoSend(issueKey, opt.reply!);
    log(issueKey, title, 'reply', `按你的选择回复：${opt.label}`, commentUrl);
    return `已发到 Jira <${commentUrl}|查看评论>`;
  }
  if (opt.action === 'fix') return queueManualFix(issueKey, thread, reply, `按你的选择修复：${opt.label}`);
  if (opt.action === 'defer') {
    recordDecision(issueKey, 'defer');
    log(issueKey, title, 'fyi', '你选择暂缓');
    return '已暂缓';
  }
  log(issueKey, title, 'fyi', `你选了：${opt.label}`);
  return '好的';
});

const summaryJob = createSummaryJob({
  store,
  send: async (text) => {
    await sendText(text);
    // 12:00 / 18:00 总结后：等别人回复超过 2 天的单，附「📤 追问」按钮
    await sendTodo({ staleOnly: true }).catch((err: unknown) => logger.warn({ err }, '发久等的待跟进失败'));
    // release 分支上有没部署的提交：问一次要不要部署（同一组分支头只问一次）
    if (deployRepos().length) await deployFlow.ask(false).catch((err: unknown) => logger.warn({ err }, '检查部署状态失败'));
  },
  issueUrl: (k) => jira?.issueUrl(k) ?? k,
  isOpen: (e) => {
    // 频道草稿：还没发、没忽略就算在等你
    if (e.ref) {
      const d = store.get().slackDrafts?.[e.ref];
      return Boolean(d && !d.sentAt && !d.ignoredAt);
    }
    const rec = store.get().issues[e.key];
    const p = rec?.pendingDecision;
    // 方案卡也算在等你
    return Boolean((p && !p.doneAt) || (rec?.plan && !rec.plan.doneAt));
  },
});

onCommand(/^(?:follow\s*up|跟进)$/i, '`跟进` 立即检查机器人开的 PR（review 意见、合并、上 STG）', async () => {
  if (!followup || !watcher) return 'PR 跟进没启用（需要修复模型，且 PR_FOLLOWUP 没关）';
  lastFollowupAt = Date.now();
  return watcher.enqueueJob('followup', runFollowup) ? '🔍 已排队检查 PR，有进展会发在各任务的线程里' : '⏳ 已经在检查了';
});
onCommand(/^(?:sweep|扫一遍)$/i, '`扫一遍` 主动处理当前 release 里你的、还没处理过的子任务', async () => queueSweep('你让我扫一遍'));

onCommand(/^(?:summary|总结)$/i, '`总结` 立即发一次自动驾驶总结', async () => {
  await summaryJob.sendNow();
  return '';
});
onCommand(/^(?:pause|暂停自动)$/i, '`暂停自动` 只判断、不自动回复 / 修复（都改成问你）', async () => {
  store.update((s) => {
    (s.autopilot ??= {}).paused = true;
  });
  return '⏸ 已暂停自动处理：之后的回复和修复都会先问你。发 `恢复自动` 恢复。';
});
onCommand(/^(?:resume|恢复自动)$/i, '`恢复自动` 恢复自动回复 / 修复', async () => {
  store.update((s) => {
    (s.autopilot ??= {}).paused = false;
  });
  return '▶️ 已恢复自动处理。';
});
onCommand(/^(?:实时提醒|realtime)\s*(开|关|on|off)$/i, '`实时提醒 开|关` 每个变化是否也即时发轻提醒（默认关，进总结）', async (v) => {
  const on = v === '开' || v.toLowerCase() === 'on';
  store.update((s) => {
    (s.autopilot ??= {}).realtime = on;
  });
  return on ? '🔔 已开启实时提醒' : '🔕 已关闭实时提醒，变化会进 12:00 / 18:00 总结';
});

// ---- 删除消息：撤回最近的 / 回复删除 / 链接删除 ----
onCommand(/^(?:撤回|recall|delete)$/i, '`撤回` 删除我最近发送的一条消息', async () => {
  const ref = getRecentMessage(store);
  if (!ref) return '没有找到最近的消息';
  await deleteMessage(ref);
  return '✅ 已删除';
});

onCommand(/^(?:delete|删除)\s+<?(https?:\/\/[^>|\s]+)/i, '`delete <链接>` 删除指定链接的消息', async (url) => {
  const ref = parseSlackLink(url);
  if (!ref) return '❌ 无法解析 Slack 消息链接';
  try {
    await deleteMessage(ref);
    return '✅ 已删除';
  } catch (err) {
    return `❌ 删除失败：${String(err).slice(0, 200)}`;
  }
});

// ---- 对话助手：私信里不是指令的话都交给它；只读，写 Jira 只能提议、你点确认 ----
const readSkill = () => readFile(join(config.WORKSPACE_DIR, '.claude', 'skills', 'jira-reply', 'SKILL.md'), 'utf8');
const assistant = llm
  ? createAssistant({
      llm,
      model: config.ANALYSIS_MODEL,
      jira,
      store,
      workspaceDir: config.WORKSPACE_DIR,
      boardText: async () => (await boardText()) ?? '现在没有监控 release',
      replySkill: readSkill,
      onUsage: track('analysis'),
    })
  : undefined;

if (assistant) {
  onChat(async ({ text, channel, threadTs, history, issueKeys }) => {
    const thread = { channel, ts: threadTs };

    // 检测"删除这条"：如果在线程中回复某条消息说"删除"，删除被回复的消息
    if (/^(删除|delete)\s*(这条|this)?$/i.test(text.trim()) && history.length > 0) {
      const lastMsg = history[history.length - 1];
      if (lastMsg?.role === 'assistant' && lastMsg.ts) {
        try {
          await deleteMessage({ channel, ts: lastMsg.ts });
          await replyInThread(thread, '✅ 已删除');
          return;
        } catch (err) {
          await replyInThread(thread, `❌ 删除失败：${String(err).slice(0, 200)}`);
          return;
        }
      }
    }

    const overBudget = budget.blockedReason();
    if (overBudget) {
      await replyInThread(thread, `:sherlock-offline: 💰 ${overBudget}，助手先休息一下。指令照常能用（发 \`帮助\`）。`);
      return;
    }
    const placeholder = await postInThread(thread, '🤔 想一下…');
    // 在频道草稿卡的线程里说话：是要改这条草稿，改好直接更新到卡片上
    const draft = Object.values(store.get().slackDrafts ?? {}).find((d) => d.card?.channel === channel && d.card.ts === threadTs);
    if (draft && !draft.sentAt && !draft.ignoredAt) {
      let r: Awaited<ReturnType<typeof assistant.ask>>;
      try {
        r = await assistant.ask({
          question: `#${draft.channelName} 里 ${draft.from} 的原消息：${draft.original}\n\n当前草稿：${draft.text || '（还没有）'}\n\nSunny 的要求：${text}`,
          history,
          issueKeys,
          mode: 'redraft',
        });
      } catch (err) {
        await updateText(placeholder, `❌ 助手出错：${String(err).slice(0, 500)}`);
        return;
      }
      if (!r.slackReply) {
        await updateText(placeholder, r.answer);
        return;
      }
      store.update((s) => {
        const d = s.slackDrafts?.[draft.id];
        if (d && !d.sentAt) Object.assign(d, { text: r.slackReply!, aiText: r.slackReply! });
      });
      await updateSlackDraft(store.get().slackDrafts![draft.id]!);
      await updateText(placeholder, `${r.answer}\n✅ 已更新上面的草稿卡，点卡片上的「📤 发到线程」发出去（也可以再点「✏️ 编辑」改）。`);
      return;
    }
    let result: Awaited<ReturnType<typeof assistant.ask>>;
    try {
      result = await assistant.ask({ question: text, history, issueKeys });
    } catch (err) {
      await updateText(placeholder, `❌ 助手出错：${String(err).slice(0, 500)}`);
      return;
    }
    const { answer, actions } = result;
    await updateText(placeholder, answer);
    await postActions(actions, thread);
  });
}

// ---- 频道：别人 @ 你 → 私信草稿；别人 @ 机器人 → 线程里回答 ----
/** 已经回答过的 @ 机器人消息（channel:ts），挡住 Slack 重发的同一事件 */
const answeredMentions = new Set<string>();
if (assistant) {
  onOwnerMentioned(async (m) => {
    const id = threadKey(m.channel, m.ts);
    // 同一个事件重发 / 重启后重放：不重复发卡片
    if (store.get().slackDrafts?.[id]) return;
    // 先占位再 await，防止同时到达的重复事件都越过上面的检查
    store.update((s) => {
      (s.slackDrafts ??= {})[id] = { id, channel: m.channel, channelName: '', threadTs: m.threadTs, from: m.user, original: '', understanding: '', text: '' };
    });
    const [from, info, link, history] = await Promise.all([
      displayName(m.user),
      channelInfo(m.channel),
      permalink(m.channel, m.ts),
      m.threadTs !== m.ts ? channelThread(m.channel, m.threadTs, m.ts) : Promise.resolve([]),
    ]);
    const text = stripMentions(m.text);
    const draft: SlackDraft = { id, channel: m.channel, channelName: info.name, threadTs: m.threadTs, from, original: text, understanding: '', text: '', ...(link ? { permalink: link } : {}) };
    store.update((s) => {
      (s.slackDrafts ??= {})[id] = draft;
    });
    let actions: Awaited<ReturnType<typeof assistant.ask>>['actions'] = [];
    const blocked = budget.blockedReason();
    if (blocked) {
      draft.understanding = `（${blocked}，没有生成草稿，可以点「编辑」自己写）`;
    } else {
      try {
        const keys = [...new Set([...history.map((h) => h.text), text].join('\n').match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [])];
        const r = await assistant.ask({ question: `${from} 在 #${info.name} 说（@ 了 Sunny）：${text}`, history, issueKeys: keys, mode: 'draft' });
        draft.understanding = r.answer;
        draft.text = r.slackReply ?? '';
        if (draft.text) draft.aiText = draft.text;
        actions = r.actions;
      } catch (err) {
        logger.error({ err, id }, '起草频道回复失败');
        draft.understanding = `（AI 没能生成草稿：${String(err).slice(0, 120)}。可以点「编辑」自己写）`;
      }
    }
    // AI 出错或预算用完也要让你知道有人 @ 你：照样发卡片
    const card = await postSlackDraft(draft).catch((err: unknown) => {
      // 卡片没发出去：撤掉占位，Slack 重发这个事件时还能再试
      store.update((s) => {
        delete s.slackDrafts?.[id];
      });
      throw err;
    });
    store.update((s) => {
      (s.slackDrafts ??= {})[id] = { ...draft, card };
      const ids = Object.keys(s.slackDrafts);
      for (const old of ids.slice(0, Math.max(0, ids.length - 200))) delete s.slackDrafts[old];
    });
    log(`#${info.name}`, `${from} @ 了你`, 'ask', (draft.understanding || text).slice(0, 120), link, id);
    // 需要动手的（修复 / Jira 评论 / 改状态）照常附确认按钮，发在草稿卡的线程里
    await postActions(actions, card, { channel: m.channel, ts: m.threadTs });
  });

  /** Sunny 在频道里 @ 机器人说「建单」：读线程起草，私信里出确认卡，点了才建 */
  async function draftTicket(m: { channel: string; ts: string; threadTs: string; text: string }): Promise<void> {
    const blocked = budget.blockedReason();
    if (blocked) {
      await sendText(`:sherlock-offline: 💰 ${blocked}，没法起草单`);
      return;
    }
    const [info, link, history] = await Promise.all([
      channelInfo(m.channel),
      permalink(m.channel, m.ts),
      m.threadTs !== m.ts ? channelThread(m.channel, m.threadTs, m.ts) : Promise.resolve([]),
    ]);
    const where = link ? `<${link}|#${info.name}>` : `#${info.name}`;
    const root = await sendText(`🎫 正在根据 ${where} 的讨论起草 Jira 单…`);
    const question = stripMentions(m.text);
    const keys = [...new Set([...history.map((h) => h.text), question].join('\n').match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [])];
    let r: Awaited<ReturnType<NonNullable<typeof assistant>["ask"]>>;
    try {
      r = await assistant!.ask({ question, history, issueKeys: keys, mode: 'ticket' });
    } catch (err) {
      await updateText(root, `❌ 起草单失败：${String(err).slice(0, 300)}`);
      return;
    }
    await updateText(root, `🎫 ${where}：${r.answer}`);
    await postActions(r.actions.filter((a) => a.type === 'create_issue'), root, { channel: m.channel, ts: m.threadTs });
  }

  onBotMentioned(async (m) => {
    const key = threadKey(m.channel, m.threadTs);
    const mention = threadKey(m.channel, m.ts);
    // 同一个事件重发：只回答一次
    if (answeredMentions.has(mention)) return;
    answeredMentions.add(mention);
    if (answeredMentions.size > 500) answeredMentions.delete(answeredMentions.values().next().value!);

    // 检测删除命令：撤回 / delete / 删除（Sunny 或同事都可以用）
    const cleanText = stripMentions(m.text);
    if (/^(撤回|recall|delete|删除)/i.test(cleanText.trim())) {
      // 在频道里删除：删除 bot 在这个线程里最近发的一条消息
      const ref = getRecentMessage(store);
      if (ref) {
        try {
          await deleteMessage(ref);
          await postInChannelThread(m.channel, m.threadTs, '✅ 已删除');
        } catch (err) {
          await postInChannelThread(m.channel, m.threadTs, `❌ 删除失败：${String(err).slice(0, 200)}`);
        }
      } else {
        await postInChannelThread(m.channel, m.threadTs, '没有找到最近的消息');
      }
      return;
    }

    // 只有 Sunny 能让机器人建单；不占同事的回答次数
    if (m.user === config.SLACK_OWNER_USER_ID && isTicketRequest(cleanText)) return draftTicket(m);
    const info = await channelInfo(m.channel);
    // 和别的公司共享的频道（Slack Connect）不回答，也不占当天的次数
    if (info.extShared) {
      logger.info({ channel: m.channel }, '共享频道（或查不到频道信息），不回答');
      return;
    }
    const today = shanghaiDate(new Date());
    const st = store.get();
    const daily = st.colleagueDaily?.date === today ? st.colleagueDaily.count : 0;
    if (answersInThread(st, m.channel, m.threadTs) >= MAX_BOT_ANSWERS_PER_THREAD || daily >= MAX_COLLEAGUE_ANSWERS_PER_DAY) return;
    // 检查和记数之间没有 await：并发的两个 @ 不会都越过上限
    store.update((s) => {
      (s.botAnswers ??= {})[key] = (s.botAnswers[key] ?? 0) + 1;
      s.colleagueDaily = { date: today, count: daily + 1 };
      // 线程计数只留一周
      const weekAgo = Date.now() / 1000 - 7 * 24 * 3600;
      for (const k of Object.keys(s.botAnswers)) if (Number(k.split(':')[1]) < weekAgo) delete s.botAnswers[k];
    });
    if (budget.blockedReason()) {
      await postInChannelThread(m.channel, m.threadTs, '我现在没法查，请直接问 Sunny。');
      return;
    }
    const placeholder = await postInChannelThread(m.channel, m.threadTs, '🤔 查一下…');
    const history = await channelThread(m.channel, m.threadTs, m.ts);
    const question = stripMentions(m.text);
    const keys = [...new Set([...history.map((h) => h.text), question].join('\n').match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [])];
    let answer: string;
    try {
      answer = (await assistant.ask({ question, history: history.filter((h) => h.text !== '🤔 查一下…'), issueKeys: keys, mode: 'colleague' })).answer;
    } catch (err) {
      logger.error({ err }, '回答频道提问失败');
      answer = '抱歉，这个我暂时查不到，请直接问 Sunny。';
    }
    // 不让回答里的 @channel / @here / @某人 真的提醒到别人
    await updateText(placeholder, neutralizeBroadcasts(answer, { users: true })).catch((err: unknown) => logger.warn({ err }, '更新频道回答失败'));
  });
}

onSlackDraft({
  text: (id) => {
    const d = store.get().slackDrafts?.[id];
    // 已经发出 / 忽略的不再编辑
    return d && !d.sentAt && !d.ignoredAt ? d.text : undefined;
  },
  async send(id) {
    const d = store.get().slackDrafts?.[id];
    if (!d) return '这条草稿找不到了';
    if (d.sentAt) return '已经发过了';
    if (!d.text.trim()) return '草稿是空的，先点「编辑」写好';
    // 先记下已发送，防止连点发两次
    store.update((s) => {
      if (s.slackDrafts?.[id]) s.slackDrafts[id]!.sentAt = new Date().toISOString();
    });
    try {
      await postInChannelThread(d.channel, d.threadTs, neutralizeBroadcasts(d.text));
    } catch (err) {
      store.update((s) => {
        if (s.slackDrafts?.[id]) delete s.slackDrafts[id]!.sentAt;
      });
      throw err;
    }
    await updateSlackDraft(store.get().slackDrafts![id]!);
    recordSend(store, 'slack', d.aiText, d.text);
    log(`#${d.channelName}`, `回复了 ${d.from}`, 'reply', d.text.slice(0, 120), d.permalink);
    return '';
  },
  async ignore(id) {
    store.update((s) => {
      if (s.slackDrafts?.[id]) s.slackDrafts[id]!.ignoredAt = new Date().toISOString();
    });
    const d = store.get().slackDrafts?.[id];
    if (d) await updateSlackDraft(d);
  },
  async saveEdit(id, text) {
    store.update((s) => {
      if (s.slackDrafts?.[id] && !s.slackDrafts[id]!.sentAt) s.slackDrafts[id]!.text = text;
    });
    const d = store.get().slackDrafts?.[id];
    if (d) await updateSlackDraft(d);
  },
});

onAssistantTransition(async ({ issueKey, status }) => {
  if (!jira) return 'Jira 未启用';
  const r = await jira.transitionTo(issueKey, status);
  return r === 'moved'
    ? `✅ 已把 *${issueKey}* 改成 *${status}*`
    : r === 'already'
      ? `*${issueKey}* 已经是 *${status}* 了`
      : `⚠️ *${issueKey}* 的工作流里没有到 *${status}* 的转换，没改`;
});

// 提醒上的「🧠 分析」：结果发在这条提醒的线程里
onNoticeAnalyze(async ({ issueKey, thread, reply }) => {
  if (!watcher) return reply('Jira 监控未启用');
  const queued = watcher.forceIssue(issueKey, thread);
  await reply(queued ? `🧠 已排队分析 *${issueKey}*，结果发在这里` : `⏳ ${issueKey} 已在队列中`);
});

// 你点了某个任务的按钮，或在它的提醒 / 卡片线程里说话 → 清掉看板上的 🔔
onOwnerActivity(({ issueKey, threadTs }) => {
  store.update((s) => {
    for (const [key, rec] of Object.entries(s.issues)) {
      const hit = key === issueKey || (threadTs && (rec.notice?.ts === threadTs || rec.slack?.ts === threadTs));
      if (hit && rec.unread) rec.unread = false;
    }
  });
});

function setupJira(): string {
  if (!jira) {
    logger.warn('JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN 未填全，Jira 监控未启用');
    return 'Jira 监控未启用（.env 里的 Jira 配置还没填全）';
  }

  watcher = new JiraWatcher({
    jira,
    store,
    scopeJql: scope,
    ignoreOwn: config.IGNORE_OWN_CHANGES,
    ...(config.JIRA_MENTION_JQL.trim() ? { mentionJql: config.JIRA_MENTION_JQL } : {}),
    // 范围外的任务里有人 @ 你：只提醒这一次（不带按钮，任务不加入监控）
    onMention: async (e) => {
      await postNotice(noticeView(e), { buttons: false });
    },
    notify: async (t) => {
      await sendText(t);
    },
    onChange: handleChange,
    // 每次轮询扫到任务就刷新一次看板（包括你自己改的状态）
    onPolled: async (keys) => {
      if (keys.length && store.get().release) await refreshBoard();
      // PR 跟进最多 10 分钟一次，放进同一个串行队列（会改代码、发评论）
      if (followup && Date.now() - lastFollowupAt >= FOLLOWUP_EVERY_MS) {
        lastFollowupAt = Date.now();
        watcher?.enqueueJob('followup', runFollowup);
      }
    },
  });

  // webhook 模式下轮询改为每 30 分钟兜底一次（Mac 睡眠期间漏掉的推送靠它补）
  const interval = config.TRIGGER_MODE === 'webhook' ? 30 : config.POLL_INTERVAL_MINUTES;
  watcher.start(interval);

  if (config.TRIGGER_MODE === 'webhook') {
    webhookServer = startWebhookServer({
      port: config.PORT,
      secret: config.JIRA_WEBHOOK_SECRET!,
      onIssue: (key) => watcher?.triggerIssue(key, 'webhook'),
    });
  }

  const parseKey = (raw: string) => {
    const k = raw.toUpperCase();
    if (!ISSUE_KEY_RE.test(k)) throw new Error(`任务号格式不对：${raw}`);
    return k;
  };

  onCommand(/^(?:check|检查)$/i, '`检查` 立即检查一次 Jira 更新', async () =>
    watcher?.triggerPoll('manual') ? '🔍 已开始检查，有更新会单独发给你' : '⏳ 已经在检查中了',
  );
  onCommand(/^(?:check|检查)\s+(\S+)$/i, '`检查 B2C-123` 检查指定任务有没有新变化', async (raw) => {
    const k = parseKey(raw);
    return watcher?.triggerIssue(k, 'manual') ? `🔍 正在检查 ${k}` : `⏳ ${k} 已在队列中`;
  });
  onCommand(/^(?:analy[sz]e|分析)\s+(\S+)$/i, '`分析 B2C-123` 不管有没有变化，强制分析一次', async (raw) => {
    const k = parseKey(raw);
    if (!analyze) return 'AI 分析未启用（.env 里没有 Bedrock 配置）';
    return watcher?.forceIssue(k) ? `🧠 已排队分析 ${k}，完成后发卡片给你` : `⏳ ${k} 已在队列中`;
  });

  onCommand(/^(?:watch|监控)\s+(\S+)$/i, '`监控 B2C-4971` 监控这个 release 主任务下的所有子任务', async (raw) => {
    const key = parseKey(raw);
    const parent = await jira.getIssue(key);
    const old = store.get().release;
    const previous = old?.key;
    if (old && old.key !== key) await archiveBoard(old);
    store.update((s) => {
      s.release = { key, setAt: new Date().toISOString(), ...(old?.key === key && old.board ? { board: old.board } : {}) };
    });
    const added = await watcher!.baselineRelease(key);
    await refreshBoard({ move: true });
    // 新 release：先把你名下还没处理的子任务主动过一遍
    if (judge) queueSweep(`开始监控 ${key}`);
    return [
      `👀 开始监控 <${jira.issueUrl(key)}|${key}> ${parent.fields.summary}`,
      `已记下 ${added} 个之前没跟踪的子任务，之后它们有新变化会提醒你（别人的任务只分析、不自动修）。看板在上面这条消息，私信 \`看板\` 可以把它挪到最底部。`,
      previous && previous !== key ? `不再监控上一个 release ${previous}。` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });
  onCommand(/^(?:watch|监控)$/i, '`监控` 查看当前监控的 release', async () => {
    const r = store.get().release;
    return r
      ? `👀 正在监控 <${jira.issueUrl(r.key)}|${r.key}>（${new Date(r.setAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} 设置）。发 \`取消监控\` 停止。`
      : '现在只监控分配给你的任务。发 `监控 B2C-xxxx` 监控一个 release 主任务下的所有子任务。';
  });
  onCommand(/^(?:board|看板)$/i, '`看板` 刷新 release 看板并挪到最底部', async () => {
    if (!store.get().release) return '还没有监控 release。发 `监控 B2C-xxxx` 开始。';
    await refreshBoard({ move: true });
    return '';
  });
  onCommand(/^(?:unwatch|取消监控)$/i, '`取消监控` 只监控分配给你的任务', async () => {
    const r = store.get().release;
    if (!r) return '本来就没有监控 release。';
    await archiveBoard(r);
    store.update((s) => {
      delete s.release;
    });
    return `已取消监控 ${r.key}，之后只监控分配给你的任务。`;
  });

  const release = store.get().release?.key;
  const mode = config.TRIGGER_MODE === 'webhook' ? 'Jira：webhook 推送 + 每 30 分钟兜底轮询' : `Jira：每 ${interval} 分钟轮询`;
  return release ? `${mode}（另监控 release ${release}）` : mode;
}

async function main(): Promise<void> {
  installCrashHandlers({
    notify: async (text) => {
      await sendText(text);
    },
    exit: (code) => process.exit(code),
    log: (err) => logger.fatal({ err }, '未捕获的错误，即将退出'),
  });
  // 上次进程退出时还在跑的修复：改成失败，重修时照常清理留下的 worktree
  const interrupted = resetInterruptedFixes(store);
  if (interrupted.length) logger.warn({ interrupted }, '上次修复被进程重启中断');
  await slackApp.start();
  logger.info('Slack Socket Mode 已连接');
  const jiraStatus = setupJira();
  const llmStatus = analyze
    ? `模型：分析 ${currentModel('analysis').replace(/^.*anthropic\./, '')} / 修复 ${currentModel('fix').replace(/^.*anthropic\./, '')}${
        (['analysis', 'fix', 'light'] as ModelRole[]).some((r) => !providerReady(currentModel(r))) ? '（⚠️ 有模型的平台没配置 Key，发「模型」查看）' : ''
      }`
    : 'AI 未启用';
  const fixStatus = fixer
    ? `修复：${judge && config.AUTOPILOT ? '自动驾驶判断后自动修' : config.AUTO_FIX ? '自动' : '手动点修复'}`
    : '修复未启用';
  const interruptedNote = interrupted.length ? `\n⚠️ 上次修复被重启中断：${interrupted.join('、')}（私信「分析 KEY」出新卡片后再点「修复」，会先清理上次留下的 worktree）` : '';
  await sendText(
    `🟢 Sunny-Sherlock 已上线，开始查案 🔍\n${jiraStatus} · ${llmStatus} · ${fixStatus} · 自动驾驶：${judge ? (autopilotOn() ? '开' : '已暂停') : '未启用'}（12:00 / 18:00 总结）· 每日汇总：工作日 10:00 · 每日预算：${config.DAILY_BUDGET_USD > 0 ? `$${config.DAILY_BUDGET_USD}` : '不限'}${interruptedNote}`,
  );
  startDigest();
  if (config.DASHBOARD) dashboard = await startDashboard({ port: config.DASHBOARD_PORT, dbFile: join(dataDir, 'dashboard.db') });
}

const shutdown = async (signal: string) => {
  logger.info({ signal }, '正在关闭');
  watcher?.stop();
  if (digestTimer) clearInterval(digestTimer);
  webhookServer?.close();
  await dashboard?.close().catch(() => undefined);
  await slackApp.stop().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  logger.fatal({ err }, '启动失败');
  process.exit(1);
});
