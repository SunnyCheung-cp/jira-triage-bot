import { App, LogLevel, type BlockAction, type ButtonAction } from '@slack/bolt';
import type { KnownBlock } from '@slack/types';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { DECISION_LABEL, type Decision, type TriageSummary } from '../types.js';
import {
  ACTION_IDS,
  changeNoticeBlocks,
  fallbackText,
  triageBlocks,
  withDecisionMade,
  type ActionValue,
  type ChangeNotice,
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

/** 默认处理器：M1 只回执；M4 起由 index.ts 注册真正的处理逻辑 */
const handlers: Record<Decision, DecisionHandler> = {
  fix: async ({ reply, issueKey }) =>
    reply(`🛠 已收到：修复 *${issueKey}*。（修复流程在 M4 实现，目前只做按钮回执测试）`),
  defer: async ({ reply, issueKey }) =>
    reply(`⏸ 已暂缓 *${issueKey}*。任务之后有新的有效更新时会重新分析并提醒你。`),
  close: async ({ reply, issueKey }) =>
    reply(`🗑 已标记 *${issueKey}* 为不修复（仅本地记录，不改 Jira）。`),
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

export async function sendText(text: string): Promise<MessageRef> {
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, text, unfurl_links: false });
  if (!res.ts) throw new Error('发送私信失败：没有返回 ts');
  return { channel, ts: res.ts };
}

export async function updateText(ref: MessageRef, text: string): Promise<void> {
  await slackApp.client.chat.update({ ...ref, text, blocks: [] });
}

export async function replyInThread(ref: MessageRef, text: string): Promise<void> {
  await slackApp.client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text, unfurl_links: false });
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
export async function sendTriage(summary: TriageSummary, ref?: MessageRef): Promise<MessageRef> {
  const payload = { text: fallbackText(summary), blocks: triageBlocks(summary) };
  if (ref) {
    await slackApp.client.chat.update({ ...ref, ...payload });
    return ref;
  }
  const channel = await ownerDm();
  const res = await slackApp.client.chat.postMessage({ channel, ...payload, unfurl_links: false });
  if (!res.ts) throw new Error('发送分诊卡片失败：没有返回 ts');
  return { channel, ts: res.ts };
}

function registerDecisionAction(decision: Decision): void {
  slackApp.action<BlockAction<ButtonAction>>(ACTION_IDS[decision], async ({ ack, body, action, client }) => {
    await ack();

    const userId = body.user.id;
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!channel || !ts) {
      logger.warn({ decision }, '按钮回调缺少 channel 或 message ts');
      return;
    }

    if (userId !== config.SLACK_OWNER_USER_ID) {
      await client.chat.postEphemeral({ channel, user: userId, text: '只有这个机器人的主人可以做决定。' });
      logger.warn({ userId, decision }, '非 owner 点击了按钮，已拒绝');
      return;
    }

    let issueKey: string;
    try {
      issueKey = (JSON.parse(action.value ?? '{}') as ActionValue).issueKey;
      if (!issueKey) throw new Error('empty');
    } catch {
      logger.error({ value: action.value }, '按钮 value 解析失败');
      return;
    }

    logger.info({ issueKey, decision }, '收到决定');

    // 先把按钮换成"已决定"，防止重复点击
    const original = (body.message?.blocks ?? []) as KnownBlock[];
    await client.chat.update({
      channel,
      ts,
      text: `${issueKey}：${DECISION_LABEL[decision]}`,
      blocks: withDecisionMade(original, decision, userId),
    });

    const reply: DecisionContext['reply'] = async (text, blocks) => {
      await client.chat.postMessage({ channel, thread_ts: ts, text, ...(blocks ? { blocks } : {}) });
    };

    try {
      await handlers[decision]({ issueKey, channel, threadTs: ts, reply });
    } catch (err) {
      logger.error({ err, issueKey, decision }, '处理决定时出错');
      await reply(`❌ 处理 *${issueKey}* 的「${DECISION_LABEL[decision]}」时出错：${String(err)}`);
    }
  });
}

(Object.keys(ACTION_IDS) as Decision[]).forEach(registerDecisionAction);

// ---- 私信指令（只响应 owner）----
type CommandHandler = (args: string) => Promise<string>;
const commands: { pattern: RegExp; handler: CommandHandler; usage: string }[] = [];

/** 注册一个私信指令；handler 返回要回复的文字，usage 显示在帮助里 */
export function onCommand(pattern: RegExp, usage: string, handler: CommandHandler): void {
  commands.push({ pattern, handler, usage });
}

onCommand(/^ping$/i, '`ping` 测试是否在线', async () => 'pong 🏓 机器人在线');

slackApp.message(async ({ message, say }) => {
  if (!('user' in message) || message.user !== config.SLACK_OWNER_USER_ID) return;
  if (!('text' in message) || !message.text) return;
  const text = message.text.trim();
  for (const { pattern, handler } of commands) {
    const m = pattern.exec(text);
    if (!m) continue;
    try {
      await say(await handler(m[1]?.trim() ?? ''));
    } catch (err) {
      logger.error({ err, text }, '处理私信指令出错');
      await say(`❌ 出错了：${String(err)}`);
    }
    return;
  }
  await say(`没看懂这条指令。可用指令：\n${commands.map((c) => `• ${c.usage}`).join('\n')}`);
});
