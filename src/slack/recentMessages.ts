import type { MessageRef } from './app.js';
import type { Store } from '../store.js';

const MAX_RECENT = 20;

/** 记录最近发送的消息 */
export function recordMessage(store: Store, ref: MessageRef, text: string): void {
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, 100);
  store.update((s) => {
    const list = s.recentMessages ?? [];
    list.unshift({ channel: ref.channel, ts: ref.ts, sentAt: new Date().toISOString(), preview });
    s.recentMessages = list.slice(0, MAX_RECENT);
  });
}

/** 获取最近发送的消息 */
export function getRecentMessage(store: Store, index = 0): MessageRef | undefined {
  const msg = store.get().recentMessages?.[index];
  return msg ? { channel: msg.channel, ts: msg.ts } : undefined;
}

/** 从 Slack 链接解析消息位置 */
export function parseSlackLink(url: string): MessageRef | undefined {
  // 格式：https://xxx.slack.com/archives/C123/p1234567890123456
  const match = url.match(/\/archives\/([A-Z0-9]+)\/p(\d+)/);
  if (!match) return undefined;
  const [, channel, timestamp] = match;
  if (!channel || !timestamp) return undefined;
  // Slack 的 p 格式是去掉小数点的，需要加回 `.`
  const ts = `${timestamp.slice(0, 10)}.${timestamp.slice(10)}`;
  return { channel, ts };
}
