import { App, LogLevel, type BlockAction, type ButtonAction, type webApi } from '@slack/bolt';
import type { KnownBlock } from '@slack/types';
import type { SlackDraft } from '../store.js';
import { mentionsUser, routeMessage, type IncomingMessage } from './channel.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { DECISION_LABEL, type Decision, type TriageSummary } from '../types.js';
import type { ReplyFlow, ReplyUi } from '../reply/flow.js';
import {
  ACTION_IDS,
  changeNoticeBlocks,
  ASSISTANT_FIX_ACTION,
  SLACK_DRAFT_ACTIONS,
  SLACK_DRAFT_EDIT_VIEW,
  slackDraftBlocks,
  slackDraftEditView,
  ASSISTANT_TRANSITION_ACTION,
  CREATE_TICKET_ACTION,
  LEARN_ACTIONS,
  NUDGE_ACTION,
  PLAN_ACTIONS,
  DEVLOG_ACTIONS,
  DEPLOY_ACTIONS,
  DEVLOG_EDIT_VIEW,
  devlogEditView,
  PLAN_FEEDBACK_VIEW,
  planFeedbackView,
  AUTOPILOT_OPTION_ACTION,
  decisionBlocks,
  type DecisionCard,
  type OptionValue,
  NOTICE_ANALYZE_ACTION,
  type TransitionValue,
  noticeBlocks,
  type NoticeView,
  fallbackText,
  kindChooserBlocks,
  LEGACY_CLOSE_ACTION,
  REPLY_ACTIONS,
  REPLY_EDIT_VIEW,
  replyDraftBlocks,
  replyEditView,
  triageBlocks,
  type EditViewMeta,
  withDecisionMade,
  type ActionValue,
  type ChangeNotice,
  type TriageCardOptions,
} from './blocks.js';

export const slackApp = new App({
  token: config.SLACK_BOT_TOKEN,
  appToken: config.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: config.LOG_LEVEL === 'debug' || config.LOG_LEVEL === 'trace' ? LogLevel.DEBUG : LogLevel.INFO,
});

export interface DecisionContext {
  issueKey: string;
  channel: string;
  /** 原卡片消息 ts，后续进度都回复在这个线程里 */
  threadTs: string;
  /** 在线程里发一条消息 */
  reply: (text: string, blocks?: KnownBlock[]) => Promise<void>;
}

export type DecisionHandler = (ctx: DecisionContext) => Promise<void>;

/** 默认处理器；「修复」由 index.ts 用 onDecision('fix', …) 注册 */
const handlers: Partial<Record<Decision, DecisionHandler>> = {
  defer: async ({ reply, issueKey }) =>
    reply(`⏸ 已暂缓 *${issueKey}*。任务之后有新的有效更新时会重新分析并提醒你。`),
  reply: async ({ reply, issueKey }) => reply(`💬 回复功能还没接上（${issueKey}）`),
};

export function onDecision(decision: Decision, handler: DecisionHandler): void {
  handlers[decision] = handler;
}

let dmChannelId: string | undefined;

/** 打开（或复用）机器人和我之间的私信频道 */
async function ownerDm(): Promise<string> {
  if (dmChannelId) return dmChannelId;
  const res = await slackApp.client.conversations.open({ users: config.SLACK_OWNER_USER_ID });
  const id = res.channel?.id;
  if (!id) throw new Error('无法打开与 owner 的私信频道');
  dmChannelId = id;
  return id;
}

export interface MessageRef {
  channel: string;
  ts: string;
}

/** 消息发送后的记录回调（由 index.ts 设置） */
let messageRecorder: ((ref: MessageRef, text: string) => void) | undefined;
export function setMessageRecorder(fn: (ref: MessageRef, text: string) => void): void {
  messageRecorder = fn;
}

export async function sendText(text: string): Promise<MessageRef> {
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, text, unfurl_links: false });
  if (!res.ts) throw new Error('发送私信失败：没有返回 ts');
  const ref = { channel, ts: res.ts };
  messageRecorder?.(ref, text);
  return ref;
}

export async function deleteMessage(ref: MessageRef): Promise<void> {
  await slackApp.client.chat.delete(ref);
}

export async function updateText(ref: MessageRef, text: string): Promise<void> {
  await slackApp.client.chat.update({ ...ref, text, blocks: [] });
}

export async function replyInThread(ref: MessageRef, text: string): Promise<void> {
  const res = await slackApp.client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text, unfurl_links: false });
  if (res.ts) messageRecorder?.({ channel: ref.channel, ts: res.ts }, text);
}

/** 在某条消息的线程里发一句话，返回这条新消息的位置（用来放"分析中…"占位） */
export async function postInThread(ref: MessageRef, text: string): Promise<MessageRef> {
  const res = await slackApp.client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text, unfurl_links: false });
  if (!res.ts) throw new Error('发送线程消息失败：没有返回 ts');
  const newRef = { channel: ref.channel, ts: res.ts };
  messageRecorder?.(newRef, text);
  return newRef;
}

/** 原地更新一条带按钮的消息 */
export async function updateBlocks(ref: MessageRef, text: string, blocks: KnownBlock[]): Promise<void> {
  await slackApp.client.chat.update({ channel: ref.channel, ts: ref.ts, text, blocks });
}

/** 私信根部发一条带按钮的消息 */
export async function sendBlocks(text: string, blocks: KnownBlock[]): Promise<MessageRef> {
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, text, blocks, unfurl_links: false });
  if (!res.ts) throw new Error('发送消息失败：没有返回 ts');
  const ref = { channel, ts: res.ts };
  messageRecorder?.(ref, text);
  return ref;
}

/** 私信根部发一张自动驾驶决策卡 */
export async function postDecision(card: DecisionCard): Promise<MessageRef> {
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({
    channel,
    text: `❓ ${card.issueKey} ${card.plan.question ?? card.title}`.slice(0, 300),
    blocks: decisionBlocks(card),
    unfurl_links: false,
  });
  if (!res.ts) throw new Error('发送决策卡失败：没有返回 ts');
  return { channel, ts: res.ts };
}

/** 在线程里发一条带按钮的消息（例如助手提议改状态的确认） */
export async function postBlocksInThread(ref: MessageRef, text: string, blocks: KnownBlock[]): Promise<MessageRef> {
  const res = await slackApp.client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text, blocks, unfurl_links: false });
  if (!res.ts) throw new Error('发送线程消息失败：没有返回 ts');
  return { channel: ref.channel, ts: res.ts };
}

const noticePayload = (view: NoticeView, buttons: boolean) => ({
  text: `🔔 ${view.issueKey} ${view.title}：${view.lines[0] ?? ''}`.slice(0, 300),
  blocks: noticeBlocks(view, { buttons }),
});

/** 发轻提醒：没传 thread 时是私信里的新根消息，传了就发在那个线程里 */
export async function postNotice(view: NoticeView, opts: { buttons: boolean; thread?: MessageRef }): Promise<MessageRef> {
  const channel = opts.thread?.channel ?? (await ownerDm());
  const res = await slackApp.client.chat.postMessage({
    channel,
    ...(opts.thread ? { thread_ts: opts.thread.ts } : {}),
    ...noticePayload(view, opts.buttons),
    unfurl_links: false,
  });
  if (!res.ts) throw new Error('发送提醒失败：没有返回 ts');
  return { channel, ts: res.ts };
}

/** 把某条消息改成这条提醒（根消息换成最新一条 / 分析失败时替换占位） */
export async function updateNotice(ref: MessageRef, view: NoticeView, opts: { buttons: boolean }): Promise<void> {
  await slackApp.client.chat.update({ ...ref, ...noticePayload(view, opts.buttons) });
}

/** 发送更新提醒；传 ref 时改写那条消息（例如替换"分析中…"占位） */
export async function sendChangeNotice(n: ChangeNotice, ref?: MessageRef): Promise<MessageRef> {
  const payload = { text: `🔔 ${n.issueKey} 有更新：${n.title}`, blocks: changeNoticeBlocks(n) };
  if (ref) {
    await slackApp.client.chat.update({ ...ref, ...payload });
    return ref;
  }
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, ...payload, unfurl_links: false });
  if (!res.ts) throw new Error('发送更新提醒失败：没有返回 ts');
  return { channel, ts: res.ts };
}

/** 发送分诊卡片；传 ref 时把那条消息（"分析中…"）替换成卡片 */
export async function sendTriage(summary: TriageSummary, ref?: MessageRef, opts?: TriageCardOptions): Promise<MessageRef> {
  const payload = { text: fallbackText(summary), blocks: triageBlocks(summary, opts) };
  if (ref) {
    await slackApp.client.chat.update({ ...ref, ...payload });
    return ref;
  }
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, ...payload, unfurl_links: false });
  if (!res.ts) throw new Error('发送分诊卡片失败：没有返回 ts');
  return { channel, ts: res.ts };
}

export interface OwnerActivity {
  /** 点了某个任务的按钮 */
  issueKey?: string;
  /** 在某个线程里发了消息（线程根消息的 ts） */
  threadTs?: string;
}

let activityHandler: ((a: OwnerActivity) => void) | undefined;
/** 你点了按钮或在线程里说话：用来清掉看板上的 🔔 */
export function onOwnerActivity(fn: (a: OwnerActivity) => void): void {
  activityHandler = fn;
}
const activity = (a: OwnerActivity) => {
  try {
    activityHandler?.(a);
  } catch (err) {
    logger.warn({ err }, '记录操作失败');
  }
};

interface ButtonContext {
  issueKey: string;
  userId: string;
  channel: string;
  /** 被点的那条消息 */
  ts: string;
  /** 被点消息所在的线程（卡片本身就是线程根） */
  threadTs: string;
  original: KnownBlock[];
}

type ButtonArgs = { body: BlockAction<ButtonAction>; action: ButtonAction; client: webApi.WebClient };

/** 按钮回调的公共检查：只认 owner，解析 value 里的任务号 */
async function checkButton({ body, action, client }: ButtonArgs, label: string): Promise<ButtonContext | undefined> {
  const userId = body.user.id;
  const channel = body.channel?.id;
  const ts = body.message?.ts;
  if (!channel || !ts) {
    logger.warn({ label }, '按钮回调缺少 channel 或 message ts');
    return undefined;
  }

  if (userId !== config.SLACK_OWNER_USER_ID) {
    await client.chat.postEphemeral({ channel, user: userId, text: '只有这个机器人的主人可以做决定。' });
    logger.warn({ userId, label }, '非 owner 点击了按钮，已拒绝');
    return undefined;
  }

  let issueKey: string;
  try {
    issueKey = (JSON.parse(action.value ?? '{}') as ActionValue).issueKey;
    if (!issueKey) throw new Error('empty');
  } catch {
    logger.error({ value: action.value }, '按钮 value 解析失败');
    return undefined;
  }

  const threadTs = (body.message?.thread_ts as string | undefined) ?? ts;
  activity({ issueKey });
  return { issueKey, userId, channel, ts, threadTs, original: (body.message?.blocks ?? []) as KnownBlock[] };
}

function registerDecisionAction(decision: Decision): void {
  slackApp.action<BlockAction<ButtonAction>>(ACTION_IDS[decision], async ({ ack, body, action, client }) => {
    await ack();
    const ctx = await checkButton({ body, action, client }, decision);
    if (!ctx) return;
    const { issueKey, channel, ts, userId } = ctx;

    logger.info({ issueKey, decision }, '收到决定');

    // 先把按钮换成"已决定"，防止重复点击；「回复」不锁卡片，之后还能点修复 / 暂缓
    if (decision !== 'reply') {
      await client.chat.update({
        channel,
        ts,
        text: `${issueKey}：${DECISION_LABEL[decision]}`,
        blocks: withDecisionMade(ctx.original, decision, userId),
      });
    }

    const reply: DecisionContext['reply'] = async (text, blocks) => {
      await client.chat.postMessage({ channel, thread_ts: ts, text, ...(blocks ? { blocks } : {}) });
    };

    try {
      const handler = handlers[decision];
      if (!handler) await reply(`「${DECISION_LABEL[decision]}」还没接上（${issueKey}）`);
      else await handler({ issueKey, channel, threadTs: ts, reply });
    } catch (err) {
      logger.error({ err, issueKey, decision }, '处理决定时出错');
      await reply(`❌ 处理 *${issueKey}* 的「${DECISION_LABEL[decision]}」时出错：${String(err)}`);
    }
  });
}

(Object.keys(ACTION_IDS) as Decision[]).forEach(registerDecisionAction);

export interface NoticeAnalyzeContext {
  issueKey: string;
  /** 分析结果发在这个线程里 */
  thread: MessageRef;
  reply: (text: string) => Promise<void>;
}
let noticeAnalyzeHandler: ((ctx: NoticeAnalyzeContext) => Promise<void>) | undefined;
export function onNoticeAnalyze(fn: (ctx: NoticeAnalyzeContext) => Promise<void>): void {
  noticeAnalyzeHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>(NOTICE_ANALYZE_ACTION, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'analyze');
  if (!ctx) return;
  const thread = { channel: ctx.channel, ts: ctx.threadTs };
  const reply = async (text: string) => {
    await client.chat.postMessage({ channel: ctx.channel, thread_ts: ctx.threadTs, text });
  };
  try {
    if (!noticeAnalyzeHandler) return await reply('AI 分析未启用');
    await noticeAnalyzeHandler({ issueKey: ctx.issueKey, thread, reply });
  } catch (err) {
    logger.error({ err, issueKey: ctx.issueKey }, '处理分析按钮出错');
    await reply(`❌ ${ctx.issueKey} 分析出错：${String(err).slice(0, 500)}`);
  }
});

slackApp.action<BlockAction<ButtonAction>>(LEGACY_CLOSE_ACTION, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'close');
  if (!ctx) return;
  await client.chat.postMessage({
    channel: ctx.channel,
    thread_ts: ctx.threadTs,
    text: '「关闭」已经去掉了，用「回复」写不修复的理由',
  });
});

// ---- 回复草稿 ----
function replyUi(client: webApi.WebClient, channel: string, threadTs: string): ReplyUi {
  const post = async (text: string, blocks?: KnownBlock[]) => {
    const res = await client.chat.postMessage({ channel, thread_ts: threadTs, text, ...(blocks ? { blocks } : {}) });
    if (!res.ts) throw new Error('发送消息失败：没有返回 ts');
    return { channel, ts: res.ts };
  };
  return {
    post: (text) => post(text),
    showDraft: async (ref, d, issueKey) => {
      await client.chat.update({ ...ref, text: `${issueKey} 回复草稿`, blocks: replyDraftBlocks(issueKey, d) });
    },
    retire: async (ref) => {
      await client.chat.update({
        ...ref,
        text: '旧草稿',
        blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: '_这条草稿已被新草稿替换_' }] }],
      });
    },
    askKind: async (issueKey) => {
      await post(`${issueKey} 回复用哪种模版？`, kindChooserBlocks(issueKey));
    },
    say: async (text) => {
      await post(text);
    },
  };
}

/** 某张卡片线程里的 UI（修复流程、修复后的 Jira 评论用）；它的 say 也满足 FixUi */
export function replyUiAt(channel: string, threadTs: string): ReplyUi {
  return replyUi(slackApp.client, channel, threadTs);
}

/** 注册回复草稿相关的按钮和编辑对话框 */
export function onReply(flow: ReplyFlow): void {
  onDecision('reply', async ({ issueKey, channel, threadTs }) => {
    await flow.start(issueKey, replyUi(slackApp.client, channel, threadTs));
  });

  const button = (actionId: string, run: (ctx: ButtonContext, ui: ReplyUi, args: ButtonArgs) => Promise<void>) => {
    slackApp.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
      await ack();
      const ctx = await checkButton({ body, action, client }, actionId);
      if (!ctx) return;
      const ui = replyUi(client, ctx.channel, ctx.threadTs);
      try {
        await run(ctx, ui, { body, action, client });
      } catch (err) {
        logger.error({ err, issueKey: ctx.issueKey, actionId }, '处理回复操作时出错');
        await ui.say(`❌ ${ctx.issueKey} 回复操作出错：${String(err).slice(0, 500)}`);
      }
    });
  };

  button(REPLY_ACTIONS.send, async (ctx, ui) => ui.say(await flow.send(ctx.issueKey, ui, ctx.ts)));
  button(REPLY_ACTIONS.switch, async (ctx, ui) => flow.switchKind(ctx.issueKey, ui, ctx.ts));

  const choose = (kind: 'fix' | 'no_fix') => async (ctx: ButtonContext, ui: ReplyUi, { client }: ButtonArgs) => {
    await client.chat.update({
      channel: ctx.channel,
      ts: ctx.ts,
      text: `${ctx.issueKey}：已选择模版`,
      blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `✅ 已选择「${kind === 'fix' ? '需要修复' : '不需要修复'}」` }] }],
    });
    await flow.generate(ctx.issueKey, kind, ui);
  };
  button(REPLY_ACTIONS.chooseFix, choose('fix'));
  button(REPLY_ACTIONS.chooseNoFix, choose('no_fix'));

  button(REPLY_ACTIONS.edit, async (ctx, ui, { body, client }) => {
    const text = flow.draftText(ctx.issueKey);
    if (text === undefined) {
      await ui.say(`没有 ${ctx.issueKey} 的回复草稿，请重新点「回复」`);
      return;
    }
    await client.views.open({ trigger_id: body.trigger_id, view: replyEditView(ctx.issueKey, ctx.ts, text) });
  });

  slackApp.view(REPLY_EDIT_VIEW, async ({ ack, body, view, client }) => {
    if (body.user.id !== config.SLACK_OWNER_USER_ID) {
      await ack({ response_action: 'errors', errors: { draft: '只有这个机器人的主人可以修改。' } });
      return;
    }
    const { issueKey, ts } = JSON.parse(view.private_metadata) as EditViewMeta;
    const text = view.state.values.draft?.text?.value ?? '';
    const channel = await ownerDm();
    try {
      // saveEdit 只用 showDraft / retire 改草稿消息本身，用不到线程
      await flow.saveEdit(issueKey, text, replyUi(client, channel, ts), ts);
      await ack();
    } catch (err) {
      await ack({ response_action: 'errors', errors: { draft: err instanceof Error ? err.message : String(err) } });
    }
  });
}

// ---- 私信指令（只响应 owner）----
type CommandHandler = (args: string) => Promise<string>;
const commands: { pattern: RegExp; handler: CommandHandler; usage: string }[] = [];

/** 注册一个私信指令；handler 返回要回复的文字，usage 显示在帮助里 */
export function onCommand(pattern: RegExp, usage: string, handler: CommandHandler): void {
  commands.push({ pattern, handler, usage });
}

onCommand(/^ping$/i, '`ping` 测试是否在线', async () => 'pong 🏓 机器人在线');

export interface ChatMessage {
  text: string;
  channel: string;
  /** 回答发在这个线程里（私信根部的新问题：就是这条消息自己） */
  threadTs: string;
  /** 线程里之前的消息（不含这一条），最多 20 条 */
  history: { role: 'user' | 'assistant'; text: string; ts?: string }[];
  /** 线程里提到过的任务号 */
  issueKeys: string[];
}
let chatHandler: ((m: ChatMessage) => Promise<void>) | undefined;
/** 不是指令的私信 → 交给对话助手 */
export function onChat(fn: (m: ChatMessage) => Promise<void>): void {
  chatHandler = fn;
}

const ISSUE_KEY_IN_TEXT = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/** 线程里最近 20 条消息转成纯文本对话（机器人发的算助手） */
async function threadHistory(channel: string, threadTs: string, currentTs: string): Promise<ChatMessage['history']> {
  const res = await slackApp.client.conversations.replies({ channel, ts: threadTs, limit: 50 });
  return (res.messages ?? [])
    .filter((m) => m.ts !== currentTs && m.text)
    .slice(-20)
    .map((m) => ({ role: m.bot_id ? ('assistant' as const) : ('user' as const), text: m.text ?? '', ts: m.ts }));
}

onCommand(/^(?:help|帮助)$/i, '`帮助` 列出所有指令', async () =>
  `可用指令：\n${commands.map((c) => `• ${c.usage}`).join('\n')}\n\n其他任何话都会交给助手回答（在线程里回复就是接着聊）。`,
);

export interface ChannelMessage {
  channel: string;
  /** 原消息 ts */
  ts: string;
  /** 回复发在这个线程里 */
  threadTs: string;
  user: string;
  text: string;
}
let ownerMentionHandler: ((m: ChannelMessage) => Promise<void>) | undefined;
/** 频道里有别人的消息 @ 了你 */
export function onOwnerMentioned(fn: (m: ChannelMessage) => Promise<void>): void {
  ownerMentionHandler = fn;
}
let botMentionHandler: ((m: ChannelMessage) => Promise<void>) | undefined;
/** 频道里有人 @ 了机器人 */
export function onBotMentioned(fn: (m: ChannelMessage) => Promise<void>): void {
  botMentionHandler = fn;
}

slackApp.event('app_mention', async ({ event }) => {
  if (!event.user || !event.text || 'bot_id' in event) return;
  logger.info({ channel: event.channel, user: event.user }, '收到频道里 @ 机器人');
  const m: ChannelMessage = { channel: event.channel, ts: event.ts, threadTs: event.thread_ts ?? event.ts, user: event.user, text: event.text };
  try {
    await botMentionHandler?.(m);
  } catch (err) {
    logger.error({ err }, '回答频道提问出错');
  }
});

/** 频道里的普通消息：只关心别人 @ 了你（@ 机器人的走 app_mention）；调用前已经过 routeMessage */
async function handleChannelMessage(message: Record<string, unknown>): Promise<void> {
  const user = message.user as string;
  const text = message.text as string | undefined;
  if (!text || !mentionsUser(text, config.SLACK_OWNER_USER_ID)) return;
  const ts = message.ts as string;
  const m: ChannelMessage = { channel: message.channel as string, ts, threadTs: (message.thread_ts as string | undefined) ?? ts, user, text };
  try {
    await ownerMentionHandler?.(m);
  } catch (err) {
    logger.error({ err }, '处理频道里 @ 你的消息出错');
  }
}

/** 名字 / 频道名查不到时退回 Slack 的 <@U…> / 频道 id */
export async function displayName(userId: string): Promise<string> {
  try {
    const r = await slackApp.client.users.info({ user: userId });
    return r.user?.profile?.real_name || r.user?.real_name || r.user?.name || `<@${userId}>`;
  } catch {
    return `<@${userId}>`;
  }
}
/** 频道名，以及是不是和别的公司共享的频道（Slack Connect） */
export async function channelInfo(channel: string): Promise<{ name: string; extShared: boolean }> {
  try {
    const c = (await slackApp.client.conversations.info({ channel })).channel;
    return { name: c?.name ?? channel, extShared: Boolean(c?.is_ext_shared || c?.is_shared) };
  } catch {
    // 查不到就当共享频道处理：宁可不回答
    return { name: channel, extShared: true };
  }
}
export async function permalink(channel: string, ts: string): Promise<string | undefined> {
  try {
    return (await slackApp.client.chat.getPermalink({ channel, message_ts: ts })).permalink;
  } catch {
    return undefined;
  }
}
/** 频道线程里最近的消息（纯文本），给助手做上下文 */
export async function channelThread(channel: string, threadTs: string, exceptTs: string): Promise<{ role: 'user' | 'assistant'; text: string }[]> {
  try {
    const res = await slackApp.client.conversations.replies({ channel, ts: threadTs, limit: 50 });
    return (res.messages ?? [])
      .filter((m) => m.ts !== exceptTs && m.text)
      .slice(-20)
      .map((m) => ({ role: m.bot_id ? ('assistant' as const) : ('user' as const), text: `${m.user ? `<@${m.user}>` : ''} ${m.text}` }));
  } catch {
    return [];
  }
}
export async function postInChannelThread(channel: string, threadTs: string, text: string): Promise<MessageRef> {
  const res = await slackApp.client.chat.postMessage({ channel, thread_ts: threadTs, text, unfurl_links: false });
  if (!res.ts) throw new Error('发到频道失败：没有返回 ts');
  return { channel, ts: res.ts };
}
/** 私信里发一张频道草稿卡 */
export async function postSlackDraft(d: SlackDraft): Promise<MessageRef> {
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, text: `📣 ${d.from} @ 了你：${d.original.slice(0, 150)}`, blocks: slackDraftBlocks(d), unfurl_links: false });
  if (!res.ts) throw new Error('发送草稿卡失败：没有返回 ts');
  return { channel, ts: res.ts };
}
export async function updateSlackDraft(d: SlackDraft): Promise<void> {
  if (!d.card) return;
  await slackApp.client.chat.update({ ...d.card, text: `📣 ${d.from} @ 了你`, blocks: slackDraftBlocks(d) });
}

export interface SlackDraftHandlers {
  /** 发出草稿；返回结果文字 */
  send(id: string): Promise<string>;
  ignore(id: string): Promise<void>;
  text(id: string): string | undefined;
  saveEdit(id: string, text: string): Promise<void>;
}
let draftHandlers: SlackDraftHandlers | undefined;
export function onSlackDraft(h: SlackDraftHandlers): void {
  draftHandlers = h;
}

const draftButton = (actionId: string, run: (id: string, args: { trigger_id: string; channel: string; ts: string }) => Promise<void>) =>
  slackApp.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
    await ack();
    if (body.user.id !== config.SLACK_OWNER_USER_ID) return;
    const id = (JSON.parse(action.value ?? '{}') as { id?: string }).id;
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!id || !channel || !ts || !draftHandlers) return;
    try {
      await run(id, { trigger_id: body.trigger_id, channel, ts });
    } catch (err) {
      logger.error({ err, id }, '处理频道草稿按钮出错');
      await client.chat.postMessage({ channel, thread_ts: ts, text: `❌ ${String(err).slice(0, 300)}` });
    }
  });
draftButton(SLACK_DRAFT_ACTIONS.send, async (id, { channel, ts }) => {
  const result = await draftHandlers!.send(id);
  if (result) await slackApp.client.chat.postMessage({ channel, thread_ts: ts, text: result });
});
draftButton(SLACK_DRAFT_ACTIONS.ignore, async (id) => draftHandlers!.ignore(id));
draftButton(SLACK_DRAFT_ACTIONS.edit, async (id, { trigger_id }) => {
  const text = draftHandlers!.text(id);
  if (text === undefined) return;
  await slackApp.client.views.open({ trigger_id, view: slackDraftEditView(id, text) });
});
draftButton(SLACK_DRAFT_ACTIONS.delete, async (id, { channel, ts }) => {
  await deleteMessage({ channel, ts });
});
slackApp.view(SLACK_DRAFT_EDIT_VIEW, async ({ ack, body, view }) => {
  if (body.user.id !== config.SLACK_OWNER_USER_ID) return ack();
  const text = view.state.values.draft?.text?.value ?? '';
  if (!text.trim()) return ack({ response_action: 'errors', errors: { draft: '内容不能为空' } });
  await ack();
  await draftHandlers?.saveEdit(view.private_metadata, text).catch((err: unknown) => logger.error({ err }, '保存频道草稿失败'));
});

slackApp.message(async ({ message, say }) => {
  // 频道里的消息只用来发现"别人 @ 了你"；指令和对话只在你和机器人的私信里；拿不准的忽略
  const route = routeMessage(message as unknown as IncomingMessage, config.SLACK_OWNER_USER_ID);
  if (route === 'channel') {
    await handleChannelMessage(message as unknown as Record<string, unknown>);
    return;
  }
  if (route !== 'dm' || !('user' in message)) return;
  if (!('text' in message) || !message.text) return;
  const threadTs = 'thread_ts' in message ? (message.thread_ts as string | undefined) : undefined;
  if (threadTs) activity({ threadTs });
  const text = message.text.trim();
  for (const { pattern, handler } of commands) {
    const m = pattern.exec(text);
    if (!m) continue;
    try {
      const out = await handler(m[1]?.trim() ?? '');
      // 指令自己已经发了消息（例如看板）时返回空字符串
      if (out) await say(out);
    } catch (err) {
      logger.error({ err, text }, '处理私信指令出错');
      await say(`❌ 出错了：${String(err)}`);
    }
    return;
  }

  const channel = message.channel;
  const replyTs = threadTs ?? message.ts;
  if (!chatHandler) {
    await say(`没看懂这条指令（对话助手没启用）。可用指令：\n${commands.map((c) => `• ${c.usage}`).join('\n')}`);
    return;
  }
  try {
    const history = threadTs ? await threadHistory(channel, threadTs, message.ts).catch(() => []) : [];
    const keys = [...new Set([...history.map((h) => h.text), text].join('\n').match(ISSUE_KEY_IN_TEXT) ?? [])];
    await chatHandler({ text, channel, threadTs: replyTs, history, issueKeys: keys });
  } catch (err) {
    logger.error({ err, text }, '对话助手出错');
    await slackApp.client.chat.postMessage({ channel, thread_ts: replyTs, text: `❌ 助手出错：${String(err).slice(0, 500)}` });
  }
});

export interface OptionContext {
  issueKey: string;
  /** 选项序号；-1 = 我自己处理 */
  index: number;
  /** 被点的决策卡（线程根） */
  thread: MessageRef;
  reply: (text: string) => Promise<void>;
}
let optionHandler: ((ctx: OptionContext) => Promise<string>) | undefined;
/** 决策卡上的选项：返回要显示在卡片上的结果 */
export function onAutopilotOption(fn: (ctx: OptionContext) => Promise<string>): void {
  optionHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>({ action_id: new RegExp(`^${AUTOPILOT_OPTION_ACTION}_`) }, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'autopilot');
  if (!ctx) return;
  const index = Number((JSON.parse(action.value ?? '{}') as OptionValue).index);
  const label = action.text?.text ?? '';
  // 先把按钮换成"你选了"，防止重复点击
  await client.chat.update({
    channel: ctx.channel,
    ts: ctx.ts,
    text: `${ctx.issueKey}：${label}`,
    blocks: [
      ...ctx.original.filter((b) => !(b.type === 'actions' && b.block_id === 'triage_decision')),
      { type: 'context', elements: [{ type: 'mrkdwn', text: `⏳ 你选了「${label}」，处理中…` }] },
    ],
  });
  const thread = { channel: ctx.channel, ts: ctx.threadTs };
  const reply = async (text: string) => {
    await client.chat.postMessage({ channel: ctx.channel, thread_ts: ctx.threadTs, text });
  };
  let result: string;
  try {
    result = optionHandler ? await optionHandler({ issueKey: ctx.issueKey, index, thread, reply }) : '自动驾驶未启用';
  } catch (err) {
    logger.error({ err, issueKey: ctx.issueKey }, '处理决策选项出错');
    result = `❌ 出错了：${String(err).slice(0, 300)}`;
  }
  await client.chat.update({
    channel: ctx.channel,
    ts: ctx.ts,
    text: `${ctx.issueKey}：${label}`,
    blocks: [
      ...ctx.original.filter((b) => !(b.type === 'actions' && b.block_id === 'triage_decision')),
      { type: 'context', elements: [{ type: 'mrkdwn', text: `✅ 你选了「${label}」 · ${result}` }] },
    ],
  });
});

export interface AssistantFixContext {
  issueKey: string;
  thread: MessageRef;
  reply: (text: string) => Promise<void>;
}
let fixHandler: ((ctx: AssistantFixContext) => Promise<string>) | undefined;
/** 助手提议的修复：你点了「🛠 修复」才开始；返回显示在按钮位置的结果 */
export function onAssistantFix(fn: (ctx: AssistantFixContext) => Promise<string>): void {
  fixHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>(ASSISTANT_FIX_ACTION, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'assistant_fix');
  if (!ctx) return;
  // 先去掉按钮，防止重复点击
  await client.chat.update({
    channel: ctx.channel,
    ts: ctx.ts,
    text: `修复 ${ctx.issueKey}`,
    blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `⏳ 正在排队修复 *${ctx.issueKey}*…` }] }],
  });
  const thread = { channel: ctx.channel, ts: ctx.threadTs };
  const reply = async (text: string) => {
    await client.chat.postMessage({ channel: ctx.channel, thread_ts: ctx.threadTs, text });
  };
  let result: string;
  try {
    result = fixHandler ? await fixHandler({ issueKey: ctx.issueKey, thread, reply }) : '修复功能没启用';
  } catch (err) {
    result = `❌ ${String(err).slice(0, 300)}`;
  }
  await client.chat.update({ channel: ctx.channel, ts: ctx.ts, text: result, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `🛠 *${ctx.issueKey}*：${result}` } }] });
});

let transitionHandler: ((v: TransitionValue) => Promise<string>) | undefined;
/** 助手提议的改状态：你点了确认才执行 */
export function onAssistantTransition(fn: (v: TransitionValue) => Promise<string>): void {
  transitionHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>(ASSISTANT_TRANSITION_ACTION, async ({ ack, body, action, client }) => {
  await ack();
  const channel = body.channel?.id;
  const ts = body.message?.ts;
  if (!channel || !ts) return;
  if (body.user.id !== config.SLACK_OWNER_USER_ID) {
    await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以做决定。' });
    return;
  }
  let v: TransitionValue;
  try {
    v = JSON.parse(action.value ?? '{}') as TransitionValue;
    if (!v.issueKey || !v.status) throw new Error('empty');
  } catch {
    logger.error({ value: action.value }, '改状态按钮 value 解析失败');
    return;
  }
  activity({ issueKey: v.issueKey });
  // 先把按钮去掉，防止重复点击
  await client.chat.update({
    channel,
    ts,
    text: `${v.issueKey} → ${v.status}`,
    blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `⏳ 正在把 *${v.issueKey}* 改成 *${v.status}*…` }] }],
  });
  let result: string;
  try {
    result = transitionHandler ? await transitionHandler(v) : 'Jira 未启用';
  } catch (err) {
    result = `❌ 改状态失败：${String(err).slice(0, 300)}`;
  }
  await client.chat.update({ channel, ts, text: result, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: result } }] });
});


// ---- 助手起草的 Jira 单：「🎫 建单」 ----
let ticketHandler: ((id: string) => Promise<string>) | undefined;

export function onCreateTicket(fn: (id: string) => Promise<string>): void {
  ticketHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>(CREATE_TICKET_ACTION, async ({ ack, body, action, client }) => {
  await ack();
  const channel = body.channel?.id;
  const ts = body.message?.ts;
  if (!channel || !ts) return;
  if (body.user.id !== config.SLACK_OWNER_USER_ID) {
    await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以做决定。' });
    return;
  }
  let id: string;
  try {
    id = (JSON.parse(action.value ?? '{}') as { id?: string }).id ?? '';
    if (!id) throw new Error('empty');
  } catch {
    logger.error({ value: action.value }, '建单按钮 value 解析失败');
    return;
  }
  // 先把按钮去掉，防止重复点击
  await client.chat.update({ channel, ts, text: '⏳ 正在建单…', blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: '⏳ 正在建单…' }] }] });
  let result: string;
  try {
    result = ticketHandler ? await ticketHandler(id) : 'Jira 未启用';
  } catch (err) {
    result = `❌ 建单失败：${String(err).slice(0, 300)}`;
  }
  await client.chat.update({ channel, ts, text: result, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: result } }] });
});

// ---- 学到的回复规则：「✅ 写进 skill」/「🙈 不要」 ----
let learnHandler: ((id: string, accept: boolean) => Promise<string>) | undefined;

export function onLearnProposal(fn: (id: string, accept: boolean) => Promise<string>): void {
  learnHandler = fn;
}

for (const [actionId, accept] of [[LEARN_ACTIONS.accept, true], [LEARN_ACTIONS.ignore, false]] as const) {
  slackApp.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
    await ack();
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!channel || !ts) return;
    if (body.user.id !== config.SLACK_OWNER_USER_ID) {
      await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以做决定。' });
      return;
    }
    let id = '';
    try {
      id = (JSON.parse(action.value ?? '{}') as { id?: string }).id ?? '';
    } catch {
      /* 下面统一处理 */
    }
    if (!id) return;
    let result: string;
    try {
      result = learnHandler ? await learnHandler(id, accept) : '学习功能没启用';
    } catch (err) {
      result = `❌ 没写成：${String(err).slice(0, 300)}`;
    }
    await client.chat.update({ channel, ts, text: result, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: result } }] });
  });
}

// 删除学习提案卡片
slackApp.action<BlockAction<ButtonAction>>(LEARN_ACTIONS.delete, async ({ ack, body, client }) => {
  await ack();
  const channel = body.channel?.id;
  const ts = body.message?.ts;
  if (!channel || !ts) return;
  if (body.user.id !== config.SLACK_OWNER_USER_ID) {
    await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以做决定。' });
    return;
  }
  await deleteMessage({ channel, ts });
});

// ---- 待跟进里久等的任务：「📤 追问」 ----
let nudgeHandler: ((issueKey: string, thread: MessageRef) => Promise<string>) | undefined;

export function onNudge(fn: (issueKey: string, thread: MessageRef) => Promise<string>): void {
  nudgeHandler = fn;
}

slackApp.action<BlockAction<ButtonAction>>({ action_id: new RegExp(`^${NUDGE_ACTION}_`) }, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'nudge');
  if (!ctx) return;
  const blockId = (action as ButtonAction & { block_id?: string }).block_id;
  // 只把被点的那一行按钮换成说明，其它任务的按钮留着
  const mark = (text: string) =>
    client.chat.update({
      channel: ctx.channel,
      ts: ctx.ts,
      text: `${ctx.issueKey}：${text}`,
      blocks: ctx.original.map((b) => (b.type === 'actions' && b.block_id === blockId ? { type: 'context', elements: [{ type: 'mrkdwn', text }] } : b)),
    });
  await mark(`⏳ 正在起草 ${ctx.issueKey} 的追问…`);
  let result: string;
  try {
    result = nudgeHandler ? await nudgeHandler(ctx.issueKey, { channel: ctx.channel, ts: ctx.threadTs }) : '追问功能没启用';
  } catch (err) {
    result = `❌ 起草追问失败：${String(err).slice(0, 300)}`;
  }
  await mark(result);
});

// ---- 演示卡片（npm run showcase）：按钮不做任何事 ----
slackApp.action<BlockAction<ButtonAction>>({ action_id: /^demo_/ }, async ({ ack, body, client }) => {
  await ack();
  const channel = body.channel?.id;
  if (channel) await client.chat.postEphemeral({ channel, user: body.user.id, text: '这是演示卡片，按钮不会执行任何操作。' });
});

// ---- 方案卡：选方案 / 写意见 / 我自己修 ----
/** 处理结果；again = 没做成，卡片上的按钮留着可以再点 */
export type PlanResult = string | { text: string; again: true };
export interface PlanHandlers {
  /** 按第 index 个方案修；返回显示在卡片上的结果 */
  choose(issueKey: string, index: number, card: MessageRef, thread: MessageRef): Promise<PlanResult>;
  /** 带着你的意见重新出方案 */
  feedback(issueKey: string, text: string, card: MessageRef, thread: MessageRef): Promise<PlanResult>;
  /** 你自己修：发交接简报 */
  self(issueKey: string, card: MessageRef, thread: MessageRef): Promise<PlanResult>;
}
let planHandlers: PlanHandlers | undefined;

export function onPlan(h: PlanHandlers): void {
  planHandlers = h;
}

/** 方案卡上的按钮行换成一行结果（防止重复点击）；keep = 按钮留着，结果加在下面 */
async function markPlanCard(client: ButtonArgs['client'], channel: string, ts: string, original: KnownBlock[], text: string, keep = false): Promise<void> {
  const note: KnownBlock = { type: 'context', elements: [{ type: 'mrkdwn', text }] };
  await client.chat.update({
    channel,
    ts,
    text,
    blocks: keep
      ? [...original.filter((b) => b.block_id !== 'plan_note'), { ...note, block_id: 'plan_note' }]
      : original.map((b) => (b.type === 'actions' && b.block_id === 'plan_card' ? note : b)),
  });
}

const runPlan = async (run: () => Promise<PlanResult>): Promise<{ text: string; again: boolean }> => {
  try {
    const r = planHandlers ? await run() : '方案功能没启用';
    return typeof r === 'string' ? { text: r, again: false } : { text: r.text, again: true };
  } catch (err) {
    logger.error({ err }, '处理方案卡出错');
    return { text: `❌ 出错了：${String(err).slice(0, 300)}`, again: true };
  }
};

slackApp.action<BlockAction<ButtonAction>>({ action_id: new RegExp(`^${PLAN_ACTIONS.option}_`) }, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'plan');
  if (!ctx) return;
  const index = Number((JSON.parse(action.value ?? '{}') as OptionValue).index);
  await markPlanCard(client, ctx.channel, ctx.ts, ctx.original, `⏳ 你选了方案 ${index + 1}…`);
  const card = { channel: ctx.channel, ts: ctx.ts };
  const r = await runPlan(() => planHandlers!.choose(ctx.issueKey, index, card, { channel: ctx.channel, ts: ctx.threadTs }));
  await markPlanCard(client, ctx.channel, ctx.ts, ctx.original, r.again ? r.text : `✅ 方案 ${index + 1} · ${r.text}`, r.again);
});

slackApp.action<BlockAction<ButtonAction>>(PLAN_ACTIONS.self, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'plan_self');
  if (!ctx) return;
  await markPlanCard(client, ctx.channel, ctx.ts, ctx.original, '⏳ 正在准备交接简报…');
  const card = { channel: ctx.channel, ts: ctx.ts };
  const r = await runPlan(() => planHandlers!.self(ctx.issueKey, card, { channel: ctx.channel, ts: ctx.threadTs }));
  await markPlanCard(client, ctx.channel, ctx.ts, ctx.original, r.again ? r.text : `🙋 你自己修 · ${r.text}`, r.again);
});

slackApp.action<BlockAction<ButtonAction>>(PLAN_ACTIONS.feedback, async ({ ack, body, action, client }) => {
  await ack();
  const ctx = await checkButton({ body, action, client }, 'plan_feedback');
  if (!ctx) return;
  await client.views.open({ trigger_id: body.trigger_id, view: planFeedbackView(ctx.issueKey, ctx.ts, ctx.channel, ctx.threadTs) });
});

slackApp.view(PLAN_FEEDBACK_VIEW, async ({ ack, body, view, client }) => {
  if (body.user.id !== config.SLACK_OWNER_USER_ID) {
    await ack({ response_action: 'errors', errors: { feedback: '只有这个机器人的主人可以写意见。' } });
    return;
  }
  const text = view.state.values.feedback?.text?.value?.trim() ?? '';
  if (!text) {
    await ack({ response_action: 'errors', errors: { feedback: '写点意见再提交' } });
    return;
  }
  await ack();
  // 卡片可能在线程里：频道和线程 ts 在打开弹框时就记下了（conversations.history 拿不到线程里的消息）
  const { issueKey, ts, channel, threadTs } = JSON.parse(view.private_metadata) as { issueKey: string; ts: string; channel: string; threadTs: string };
  const card = { channel, ts };
  const r = await runPlan(() => planHandlers!.feedback(issueKey, text, card, { channel, ts: threadTs }));
  // 拿不到原卡片内容：没做成时在线程里说一声（按钮还在原卡片上），做成了就把卡片换成一句说明
  if (r.again) await client.chat.postMessage({ channel, thread_ts: threadTs, text: r.text });
  else await client.chat.update({ channel, ts, text: r.text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `💬 你的意见：${text.slice(0, 500)}\n${r.text}` } }] });
});

// ---- 日报：发到频道 / 定时 / 卡片按钮 ----
/** 按名字找机器人所在的频道 id（公开或私有） */
export async function findChannelId(name: string): Promise<string | undefined> {
  const want = name.replace(/^#/, '').toLowerCase();
  let cursor: string | undefined;
  do {
    const res = await slackApp.client.users.conversations({ types: 'public_channel,private_channel', limit: 200, ...(cursor ? { cursor } : {}) });
    const hit = res.channels?.find((c) => c.name?.toLowerCase() === want);
    if (hit?.id) return hit.id;
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return undefined;
}

export async function postToChannel(channel: string, text: string): Promise<MessageRef> {
  const res = await slackApp.client.chat.postMessage({ channel, text, unfurl_links: false });
  if (!res.ts) throw new Error('发到频道失败：没有返回 ts');
  return { channel, ts: res.ts };
}

/** 定时发；返回定时消息 id（取消时用） */
export async function scheduleToChannel(channel: string, text: string, postAt: number): Promise<string> {
  const res = await slackApp.client.chat.scheduleMessage({ channel, text, post_at: postAt, unfurl_links: false });
  if (!res.scheduled_message_id) throw new Error('定时发送失败：没有返回 id');
  return res.scheduled_message_id;
}

export async function cancelScheduled(channel: string, id: string): Promise<void> {
  await slackApp.client.chat.deleteScheduledMessage({ channel, scheduled_message_id: id });
}

export type DevlogAction = Exclude<keyof typeof DEVLOG_ACTIONS, 'edit' | 'delete'>;
export interface DevlogHandlers {
  /** 按钮：返回一句结果（卡片由 handler 自己更新） */
  act(date: string, action: DevlogAction): Promise<string | undefined>;
  /** 编辑框的内容；太长时让你去改文件 */
  text(date: string): Promise<string | { tooLong: true; path: string } | undefined>;
  save(date: string, text: string): Promise<void>;
}
let devlogHandlers: DevlogHandlers | undefined;

export function onDevlog(h: DevlogHandlers): void {
  devlogHandlers = h;
}

const devlogDate = (value?: string) => {
  try {
    return (JSON.parse(value ?? '{}') as { date?: string }).date ?? '';
  } catch {
    return '';
  }
};

for (const [name, actionId] of Object.entries(DEVLOG_ACTIONS) as [keyof typeof DEVLOG_ACTIONS, string][]) {
  slackApp.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
    await ack();
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!channel) return;
    if (body.user.id !== config.SLACK_OWNER_USER_ID) {
      await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以做决定。' });
      return;
    }
    const date = devlogDate(action.value);
    if (!date || !devlogHandlers) return;
    if (name === 'delete') {
      // 删除这张卡片
      if (ts) await deleteMessage({ channel, ts });
      return;
    }
    if (name === 'edit') {
      const text = await devlogHandlers.text(date);
      if (text === undefined) return;
      if (typeof text !== 'string') {
        // Slack 编辑框最多 3000 字：长日报在文件里改，发的时候用文件里的内容
        await client.chat.postEphemeral({ channel, user: body.user.id, text: `日报超过 3000 字，Slack 编辑框放不下：直接改 \`${text.path}\`，改完点「📤 立即发」或「🕡 定时发」就会用文件里的内容。` });
        return;
      }
      await client.views.open({ trigger_id: body.trigger_id, view: devlogEditView(date, text) });
      return;
    }
    let result: string | undefined;
    try {
      result = await devlogHandlers.act(date, name);
    } catch (err) {
      logger.error({ err, date, name }, '处理日报按钮出错');
      result = `❌ 出错了：${String(err).slice(0, 300)}`;
    }
    if (result) await client.chat.postEphemeral({ channel, user: body.user.id, text: result });
  });
}

slackApp.view(DEVLOG_EDIT_VIEW, async ({ ack, body, view }) => {
  if (body.user.id !== config.SLACK_OWNER_USER_ID) return ack();
  const text = view.state.values.devlog?.text?.value ?? '';
  if (!text.trim()) return ack({ response_action: 'errors', errors: { devlog: '内容不能为空' } });
  await ack();
  await devlogHandlers?.save(view.private_metadata, text).catch((err: unknown) => logger.error({ err }, '保存日报失败'));
});

// ---- 部署卡上的按钮 ----
type DeployHandlerResult = string | { text: string; again: true };
let deployHandler: ((id: string, action: keyof typeof DEPLOY_ACTIONS) => Promise<DeployHandlerResult>) | undefined;

export function onDeploy(fn: (id: string, action: keyof typeof DEPLOY_ACTIONS) => Promise<DeployHandlerResult>): void {
  deployHandler = fn;
}

for (const [name, actionId] of Object.entries(DEPLOY_ACTIONS) as [keyof typeof DEPLOY_ACTIONS, string][]) {
  slackApp.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
    await ack();
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!channel || !ts) return;
    if (body.user.id !== config.SLACK_OWNER_USER_ID) {
      await client.chat.postEphemeral({ channel, user: body.user.id, text: '只有这个机器人的主人可以部署。' });
      return;
    }
    let id = '';
    try {
      id = (JSON.parse(action.value ?? '{}') as { id?: string }).id ?? '';
    } catch {
      /* 下面统一处理 */
    }
    if (!id) return;
    let r: DeployHandlerResult;
    try {
      r = deployHandler ? await deployHandler(id, name) : '部署功能没启用';
    } catch (err) {
      logger.error({ err, id, name }, '处理部署按钮出错');
      r = { text: `❌ 出错了：${String(err).slice(0, 300)}`, again: true };
    }
    // 没做成（比如正在部署别的）：按钮留着，只告诉你一声
    if (typeof r !== 'string') {
      await client.chat.postEphemeral({ channel, user: body.user.id, text: r.text });
      return;
    }
    const result = r;
    // 按钮行换成结果（防止重复点击）
    const original = (body.message?.blocks ?? []) as KnownBlock[];
    await client.chat.update({
      channel,
      ts,
      text: result,
      blocks: original.map((b) => (b.type === 'actions' && b.block_id === 'deploy' ? { type: 'context', elements: [{ type: 'mrkdwn', text: `${action.text?.text ?? ''} · ${result}` }] } : b)),
    });
  });
}
