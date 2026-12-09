/** 频道消息的纯函数（不依赖 Slack 客户端，方便测试） */

export const MAX_BOT_ANSWERS_PER_THREAD = 5;

/** 文字里有没有 @ 这个人（Slack 格式 <@U123> 或 <@U123|名字>） */
export function mentionsUser(text: string, userId: string): boolean {
  return new RegExp(`<@${userId}(\\|[^>]*)?>`).test(text);
}

/** 去掉所有 <@U…> 标记，拿到问题本身 */
export function stripMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, '').replace(/\s+/g, ' ').trim();
}

export const threadKey = (channel: string, threadTs: string) => `${channel}:${threadTs}`;

/** 机器人在这个线程里已经主动回答了几次 */
export function answersInThread(state: { botAnswers?: Record<string, number> }, channel: string, threadTs: string): number {
  return state.botAnswers?.[threadKey(channel, threadTs)] ?? 0;
}

export interface IncomingMessage {
  channel_type?: string;
  channel?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
}

/** 频道里带附件 / 同时发到频道的线程回复，也照常检查有没有 @ 你 */
const CHANNEL_SUBTYPES = new Set(['file_share', 'thread_broadcast']);

/**
 * 一条消息该走哪条路：只有你在和机器人的私信里说的话走指令 / 对话（dm）；
 * 别人在频道里的消息只用来发现 @ 你（channel）；其余一律忽略。拿不准的时候忽略，不能误当成你的指令。
 */
export function routeMessage(m: IncomingMessage, ownerId: string): 'dm' | 'channel' | 'ignore' {
  if (m.bot_id) return 'ignore';
  if (m.channel_type === 'im') return m.user === ownerId && m.channel?.startsWith('D') && !m.subtype ? 'dm' : 'ignore';
  if (m.channel_type === 'channel' || m.channel_type === 'group') {
    if (!m.user || m.user === ownerId) return 'ignore';
    return !m.subtype || CHANNEL_SUBTYPES.has(m.subtype) ? 'channel' : 'ignore';
  }
  return 'ignore';
}

/** 发到频道前去掉群发提醒（<!channel> / <!here> / <!everyone> / <!subteam^…>）；users=true 时连 <@U…> 也改成纯文字 */
export function neutralizeBroadcasts(text: string, opts: { users?: boolean } = {}): string {
  let out = text.replace(/<!(subteam\^[A-Z0-9]+|channel|here|everyone)(\|([^>]*))?>/g, (_m, kind: string, _l, label?: string) =>
    label ? (label.startsWith('@') ? label : `@${label}`) : `@${kind.startsWith('subteam') ? 'group' : kind}`,
  );
  if (opts.users) out = out.replace(/<@([A-Z0-9]+)(\|[^>]*)?>/g, '@$1');
  return out;
}

/** 频道里 Sunny @ 机器人时，这些说法表示要把讨论建成 Jira 单 */
const TICKET_REQUEST_RE = /(?<!打)[建开提]个?单(?!元|页)|create\s+(?:a\s+)?(?:jira\s+)?(?:ticket|issue)|open\s+(?:a\s+)?(?:jira\s+)?ticket/i;

export function isTicketRequest(text: string): boolean {
  return TICKET_REQUEST_RE.test(text);
}
