import type { KnownBlock } from '@slack/types';
import { recordSend } from '../learn/learn.js';
import type { MessageRef } from '../reply/flow.js';
import { devlogCardBlocks, type DevlogStatus } from '../slack/blocks.js';
import type { AutopilotLogEntry, Store } from '../store.js';
import { scheduleAt, toSlackText } from './devlog.js';

/** Slack 编辑框上限：更长的日报在 devlog/<date>.md 里改 */
export const DEVLOG_EDIT_MAX = 3000;

export type DevlogAction = 'schedule' | 'now' | 'self' | 'keep' | 'drop';

export interface DevlogFlowDeps {
  store: Store;
  channelName: string;
  now: () => Date;
  /** 收集今天的工作并起草（调模型） */
  draft: (date: string) => Promise<string>;
  /** devlog/<date>.md */
  files: { read(date: string): Promise<string | undefined>; write(date: string, text: string): Promise<void> };
  ui: {
    card(text: string, blocks: KnownBlock[]): Promise<MessageRef>;
    update(ref: MessageRef, text: string, blocks: KnownBlock[]): Promise<void>;
    /** 旧卡片标成「已被新的替换」 */
    replaced(ref: MessageRef): Promise<void>;
  };
  slack: {
    findChannel(name: string): Promise<string | undefined>;
    post(channel: string, text: string): Promise<MessageRef>;
    schedule(channel: string, text: string, postAt: number): Promise<string>;
    cancel(channel: string, id: string): Promise<void>;
    permalink(channel: string, ts: string): Promise<string | undefined>;
  };
  log: (key: string, title: string, kind: AutopilotLogEntry['kind'], text: string, url?: string) => void;
}

const STATUS_DONE: Partial<Record<DevlogStatus, string>> = { scheduled: '已经定时发了', sent: '已经发出了', self: '你已经自己发了' };

/**
 * 日报卡片的状态机：起草 → 定时 / 立即发 / 改 / 自己发了 / 留着 / 不要。
 * 发出去的内容以 devlog/<date>.md 为准（长日报在文件里改）；同一份日报同一时间只处理一个按钮。
 */
export function createDevlogFlow(d: DevlogFlowDeps) {
  const busy = new Set<string>();
  const rec = (date: string) => d.store.get().devlogs?.[date];
  const set = (date: string, patch: Partial<NonNullable<ReturnType<typeof rec>>>) =>
    d.store.update((s) => {
      const r = s.devlogs?.[date];
      if (r) Object.assign(r, patch);
    });
  const render = async (date: string, note?: string) => {
    const r = rec(date);
    if (!r) return;
    await d.ui.update(r.card, `📓 ${date} 日报`, devlogCardBlocks({ date, text: r.text, status: r.status, channelName: d.channelName, ...(note ? { note } : {}), ...(r.url ? { url: r.url } : {}) }));
  };
  /** 要发的内容：文件里的最新版本（你可能在文件里改过），没有就用记录里的 */
  const content = async (date: string) => (await d.files.read(date))?.trim() || rec(date)!.text;

  return {
    /** 起草今天的日报；返回给你看的一句话（发了卡片时为 undefined） */
    async draft(date: string, o: { auto: boolean }): Promise<string | undefined> {
      const old = rec(date);
      if (old && STATUS_DONE[old.status]) return `今天的日报${STATUS_DONE[old.status]}，没有重新起草`;
      // 不是机器人起草的文件（你自己写的 / 用 /devlog 写的）：不覆盖
      if (!old && (await d.files.read(date)) !== undefined) return `devlog/${date}.md 已经有了（不是机器人起草的），没覆盖`;
      if (old && o.auto) return undefined;
      const text = await d.draft(date);
      await d.files.write(date, `${text}\n`);
      if (old) await d.ui.replaced(old.card).catch(() => undefined);
      const card = await d.ui.card(`📓 ${date} 日报草稿`, devlogCardBlocks({ date, text, status: 'draft', channelName: d.channelName }));
      d.store.update((s) => {
        const all = (s.devlogs ??= {});
        all[date] = { ai: text, text, card, status: 'draft' };
        for (const k of Object.keys(all).sort().slice(0, -30)) delete all[k];
      });
      return undefined;
    },

    async act(date: string, action: DevlogAction): Promise<string | undefined> {
      const r = rec(date);
      if (!r) return '这张日报卡已经过期了';
      if (busy.has(date)) return '正在处理上一次点击，稍等';
      busy.add(date);
      try {
        if (action === 'drop' && r.status === 'sent') return '已经发出了：要撤回请在频道里删掉那条消息';
        if (action === 'schedule' || action === 'now') {
          const channel = r.channel ?? (await d.slack.findChannel(d.channelName));
          if (!channel) return `找不到 #${d.channelName}：先在频道里 /invite @sunny-sherlock`;
          if (action === 'schedule') {
            if (r.status !== 'draft' && r.status !== 'kept') return '这份日报已经处理过了';
            const postAt = scheduleAt(date, d.now());
            if (!postAt) return '已经过了 18:30：要发就点「📤 立即发」';
            const text = await content(date);
            const id = await d.slack.schedule(channel, toSlackText(text), postAt);
            set(date, { status: 'scheduled', channel, scheduledId: id, postAt, text });
            recordSend(d.store, 'devlog', r.ai, text);
            d.log('#devlog', `${date} 日报`, 'fyi', `定时 18:30 发到 #${d.channelName}`);
          } else {
            if (r.status !== 'draft' && r.status !== 'kept' && r.status !== 'scheduled') return '这份日报已经处理过了';
            if (r.status === 'scheduled') {
              // 已经过了定时的时间，或者取消不了（已经发出去了）：不再补发第二次
              const due = r.postAt !== undefined && d.now().getTime() / 1000 >= r.postAt;
              const cancelled = !due && r.scheduledId ? await d.slack.cancel(channel, r.scheduledId).then(() => true, () => false) : false;
              if (!cancelled) {
                set(date, { status: 'sent' });
                await render(date, '定时的那条已经发出了');
                return undefined;
              }
            }
            const text = await content(date);
            const ref = await d.slack.post(channel, toSlackText(text));
            const url = await d.slack.permalink(ref.channel, ref.ts).catch(() => undefined);
            set(date, { status: 'sent', channel, text, ...(url ? { url } : {}) });
            if (r.status !== 'scheduled') recordSend(d.store, 'devlog', r.ai, text);
            d.log('#devlog', `${date} 日报`, 'fyi', `发到 #${d.channelName}`, url);
          }
        } else if (action === 'drop') {
          if (r.status === 'scheduled' && r.scheduledId && r.channel) {
            const ok = await d.slack.cancel(r.channel, r.scheduledId).then(() => true, () => false);
            if (!ok) {
              set(date, { status: 'sent' });
              await render(date, '定时的那条已经发出了，没取消成');
              return undefined;
            }
          }
          set(date, { status: 'dropped' });
        } else {
          if (r.status !== 'draft') return '这份日报已经处理过了';
          set(date, { status: action === 'self' ? 'self' : 'kept' });
        }
        await render(date);
        return undefined;
      } finally {
        busy.delete(date);
      }
    },

    /** 编辑框里要显示的内容；太长时让你去改文件 */
    async editText(date: string): Promise<string | { tooLong: true; path: string } | undefined> {
      const r = rec(date);
      if (!r || (r.status !== 'draft' && r.status !== 'kept')) return undefined;
      const text = await content(date);
      return text.length > DEVLOG_EDIT_MAX ? { tooLong: true, path: `devlog/${date}.md` } : text;
    },

    async save(date: string, text: string): Promise<void> {
      const r = rec(date);
      if (!r || (r.status !== 'draft' && r.status !== 'kept')) return;
      await d.files.write(date, `${text}\n`);
      set(date, { text, status: 'draft' });
      await render(date, '✏️ 已保存你的修改');
    },
  };
}
