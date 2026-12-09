import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { config, fixBases, jiraEnabled, llmEnabled } from './config.js';
import { createDigest } from './digest/digest.js';
import { realExec } from './fix/exec.js';
import { evaluateAutoFix } from './fix/gate.js';
import { createFixer, resetInterruptedFixes } from './fix/pipeline.js';
import { JiraClient } from './jira/client.js';
import type { IssueChangedEvent } from './jira/watcher.js';
import { JiraWatcher } from './jira/watcher.js';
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
import { patchIssue, recordUsage, Store } from './store.js';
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
      onUsage: (u) => recordUsage(store, 'analysis', u),
    })
  : undefined;

const replyFlow = createReplyFlow({
  store,
  jira,
  drafter: llm
    ? createReplyDrafter({ llm, model: config.ANALYSIS_MODEL, onUsage: (u) => recordUsage(store, 'draft', u) })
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
      onUsage: (u) => recordUsage(store, 'fix', u),
    })
  : undefined;

/** 工作日 10:00 的待处理汇总；每分钟检查一次，Mac 睡眠错过后醒来补发 */
const digest = createDigest({
  store,
  jira,
  scopeJql: config.JIRA_SCOPE_JQL,
  send: async (text) => {
    await sendText(text);
  },
});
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
  if (!analyze) {
    ref = await sendChangeNotice(notice);
  } else {
    ref = await sendText(`🔍 正在分析 <${e.url}|${e.issue.key}> ${e.issue.fields.summary}…`);
    try {
      const summary = await analyze(e);
      const gate = fixer
        ? await evaluateAutoFix({
            triage: summary,
            autoFix: config.AUTO_FIX,
            fix: store.get().issues[e.issue.key]?.fix,
            bases: fixBases,
            workspaceDir: config.WORKSPACE_DIR,
            exec: realExec,
          })
        : undefined;
      await sendTriage(summary, ref, gate?.ok ? { autoFixing: true } : { note: gate?.reason });
      // 点「回复」/ 修复时要用分析结果；修复流程要在卡片线程里发进度，slack 也先存上
      patchIssue(store, e.issue, {
        triage: { ...summary, ...(summary.reportPath ? { reportFile: resolve(summary.reportPath) } : {}) },
        slack: ref,
      });
      // handleChange 本身就在 watcher 的串行队列里，直接 await 即可
      if (gate?.ok && fixer) await autoFix(e.issue.key);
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
  recordDecision(issueKey, 'fix');
  const ui = replyUiAt(channel, threadTs);
  const queued = watcher.enqueueJob(issueKey, async () => {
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
    scopeJql: config.JIRA_SCOPE_JQL,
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

  return config.TRIGGER_MODE === 'webhook' ? 'Jira：webhook 推送 + 每 30 分钟兜底轮询' : `Jira：每 ${interval} 分钟轮询`;
}

async function main(): Promise<void> {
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
    `🟢 Sunny-Sherlock 已上线，开始查案 🔍\n${jiraStatus} · ${llmStatus} · ${fixStatus} · 每日汇总：工作日 10:00${interruptedNote}`,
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
