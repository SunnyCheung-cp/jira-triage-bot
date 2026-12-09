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
