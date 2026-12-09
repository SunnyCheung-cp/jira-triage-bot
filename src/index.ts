import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { config, fixBases, jiraEnabled, llmEnabled, modelPrices } from './config.js';
import { createBudget } from './budget/budget.js';
import { installCrashHandlers } from './crash.js';
import { createDigest } from './digest/digest.js';
import { realExec } from './fix/exec.js';
import { evaluateAutoFix, planAfterAnalysis } from './fix/gate.js';
import { createFixer, resetInterruptedFixes } from './fix/pipeline.js';
import { JiraClient } from './jira/client.js';
import type { IssueChangedEvent } from './jira/watcher.js';
import { JiraWatcher } from './jira/watcher.js';
import { effectiveScope } from './jira/scope.js';
import { ISSUE_KEY_RE, startWebhookServer } from './jira/webhook.js';
import { BedrockClient } from './llm/bedrock.js';
import { logger } from './logger.js';
import { createReplyDrafter } from './reply/draft.js';
import { createReplyFlow, type ReplyUi } from './reply/flow.js';
import {
  onCommand,
  onDecision,
  onReply,
  replyInThread,
  replyUiAt,
  sendChangeNotice,
  sendText,
  sendTriage,
  slackApp,
  type MessageRef,
} from './slack/app.js';
import { patchIssue, recordUsage, Store, type UsageKind } from './store.js';
import type { Usage } from './llm/types.js';
import type { Decision } from './types.js';
import { createAnalyzer } from './triage/analyze.js';

const dataDir = resolve(config.DATA_DIR);
const store = new Store(join(dataDir, 'state.json'));

// Node 全局 fetch 不读代理环境变量；Bedrock 请求按 https_proxy / http_proxy / no_proxy 走代理，没设时直连
const proxyAgent = new EnvHttpProxyAgent();
const proxiedFetch = ((input: string | URL, init?: RequestInit) =>
  undiciFetch(input, { ...(init as UndiciRequestInit), dispatcher: proxyAgent })) as unknown as typeof fetch;

let watcher: JiraWatcher | undefined;
let webhookServer: Server | undefined;

const llm = llmEnabled
  ? new BedrockClient({
      region: config.AWS_REGION!,
      apiKey: config.AWS_BEARER_TOKEN_BEDROCK!,
      fetchImpl: proxiedFetch,
    })
  : undefined;

const jira = jiraEnabled
  ? new JiraClient({ baseUrl: config.JIRA_BASE_URL!, email: config.JIRA_EMAIL!, apiToken: config.JIRA_API_TOKEN! })
  : undefined;

/** 轮询和汇总的范围：原始范围 + 当前监控的 release 子任务（`监控 KEY` 设置，存在 state.json） */
const scope = () => effectiveScope(config.JIRA_SCOPE_JQL, store.get().release?.key);

/** 每日美元预算：80% / 100% 私信提醒，超出后暂停分析和修复 */
const budget = createBudget({
  store,
  limitUsd: config.DAILY_BUDGET_USD,
  models: { analysis: config.ANALYSIS_MODEL, fix: config.FIX_MODEL, draft: config.ANALYSIS_MODEL },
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
      model: config.ANALYSIS_MODEL,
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
    ? createReplyDrafter({ llm, model: config.ANALYSIS_MODEL, onUsage: track('draft') })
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

const fixer = llm
  ? createFixer({
      store,
      llm,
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
    })
  : undefined;

/** 工作日 10:00 的待处理汇总；每分钟检查一次，Mac 睡眠错过后醒来补发 */
const digest = createDigest({
  store,
  jira,
  scopeJql: scope,
  send: async (text) => {
    await sendText(`${text}\n${budget.todayLine()}`);
  },
});

onCommand(/^(?:budget|预算)$/i, '`预算` 查看今天的 AI 花费', async () => budget.statusText());
let digestTimer: NodeJS.Timeout | undefined;

function startDigest(): void {
  const tick = () =>
    void digest.maybeSend().catch((err: unknown) => logger.error({ err }, '发送每日汇总失败，下一分钟重试'));
  tick();
  digestTimer = setInterval(tick, 60_000);
}

onCommand(/^(?:digest|汇总)$/i, '`汇总` 立即发一次待处理汇总', async () => {
  await digest.sendNow({ markSent: false });
  return '✅ 已发送汇总（不影响今天 10:00 的自动汇总）';
});

/** 有效变化 → （有 Bedrock 时）AI 分析 → 分诊卡片；分析失败时退回普通提醒 */
async function handleChange(e: IssueChangedEvent): Promise<void> {
  const notice = {
    issueKey: e.issue.key,
    title: e.issue.fields.summary,
    url: e.url,
    issueType: e.issue.fields.issuetype?.name,
    priority: e.issue.fields.priority?.name,
    status: e.issue.fields.status?.name,
    changes: e.changes,
  };

  let ref: MessageRef;
  const overBudget = analyze ? budget.blockedReason() : undefined;
  if (!analyze || overBudget) {
    ref = await sendChangeNotice(notice);
    if (overBudget) {
      await replyInThread(ref, `💰 ${overBudget}，这次没有做 AI 分析。明天可以私信 \`分析 ${e.issue.key}\`。`);
    }
  } else {
    ref = await sendText(`🔍 正在分析 <${e.url}|${e.issue.key}> ${e.issue.fields.summary}…`);
    try {
      const summary = await analyze(e);
      const gate = fixer
        ? await evaluateAutoFix({
            assignedToMe: e.issue.fields.assignee?.accountId === store.get().myAccountId,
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
      // 点「回复」/ 修复时要用分析结果；修复流程要在卡片线程里发进度，slack 也先存上
      patchIssue(store, e.issue, {
        triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) },
        slack: ref,
      });
      // handleChange 本身就在 watcher 的串行队列里，直接 await 即可
      if (plan.autoFix && fixer) await autoFix(e.issue.key);
    } catch (err) {
      logger.error({ err, key: e.issue.key }, 'AI 分析失败');
      await sendChangeNotice(notice, ref);
      await replyInThread(ref, `❌ AI 分析失败：${String(err).slice(0, 500)}\n可以私信发 \`分析 ${e.issue.key}\` 重试。`);
    }
  }

  patchIssue(store, e.issue, { slack: ref });
}

/** 自动修复出错只提醒，不能让 watcher 以为通知失败而重新分析 */
async function autoFix(key: string): Promise<void> {
  const overBudget = budget.blockedReason();
  if (overBudget) {
    await threadUi(key)
      .say(`💰 ${overBudget}，这次不自动修复。明天私信「分析 ${key}」出新卡片后可以点「修复」。`)
      .catch(() => undefined);
    return;
  }
  try {
    await fixer!.fix(key, threadUi(key));
  } catch (err) {
    logger.error({ err, key }, '自动修复出错');
    const text = `❌ ${key} 自动修复出错：${String(err).slice(0, 500)}`;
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
    await reply(`💰 ${overBudget}，修复先暂停。`);
    return;
  }
  recordDecision(issueKey, 'fix');
  const ui = replyUiAt(channel, threadTs);
  const queued = watcher.enqueueJob(issueKey, async () => {
    // 排队期间预算可能已经用完
    const blockedNow = budget.blockedReason();
    if (blockedNow) {
      await ui.say(`💰 ${blockedNow}，这次修复没有开始。`).catch(() => undefined);
      return;
    }
    fixThreads.set(issueKey, ui);
    try {
      await fixer.fix(issueKey, ui);
    } catch (err) {
      logger.error({ err, issueKey }, '修复出错');
      await ui.say(`❌ ${issueKey} 修复出错：${String(err).slice(0, 500)}`).catch(() => undefined);
    } finally {
      fixThreads.delete(issueKey);
    }
  });
  await reply(queued ? `🛠 已排队修复 *${issueKey}*，进度会发在这个线程里` : `⏳ ${issueKey} 已在队列中`);
});
onReply(replyFlow);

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
    notify: async (t) => {
      await sendText(t);
    },
    onChange: handleChange,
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
    const previous = store.get().release?.key;
    store.update((s) => {
      s.release = { key, setAt: new Date().toISOString() };
    });
    const added = await watcher!.baselineRelease(key);
    return [
      `👀 开始监控 <${jira.issueUrl(key)}|${key}> ${parent.fields.summary}`,
      `已记下 ${added} 个之前没跟踪的子任务，之后它们有新变化会提醒你（别人的任务只分析、不自动修）。`,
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
  onCommand(/^(?:unwatch|取消监控)$/i, '`取消监控` 只监控分配给你的任务', async () => {
    const r = store.get().release;
    if (!r) return '本来就没有监控 release。';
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
  const llmStatus = analyze ? `AI 分析：${config.ANALYSIS_MODEL.replace(/^.*anthropic\./, '')}` : 'AI 分析未启用';
  const fixStatus = fixer ? `自动修复：${config.AUTO_FIX ? '开' : '关（可手动点修复）'}` : '修复未启用';
  const interruptedNote = interrupted.length ? `\n⚠️ 上次修复被重启中断：${interrupted.join('、')}（私信「分析 KEY」出新卡片后再点「修复」，会先清理上次留下的 worktree）` : '';
  await sendText(
    `🟢 Sunny-Sherlock 已上线，开始查案 🔍\n${jiraStatus} · ${llmStatus} · ${fixStatus} · 每日汇总：工作日 10:00 · 每日预算：${config.DAILY_BUDGET_USD > 0 ? `$${config.DAILY_BUDGET_USD}` : '不限'}${interruptedNote}`,
  );
  startDigest();
}

const shutdown = async (signal: string) => {
  logger.info({ signal }, '正在关闭');
  watcher?.stop();
  if (digestTimer) clearInterval(digestTimer);
  webhookServer?.close();
  await slackApp.stop().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  logger.fatal({ err }, '启动失败');
  process.exit(1);
});
