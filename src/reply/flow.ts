import { readFile } from 'node:fs/promises';
import { adfToText, textToAdf, type MentionMap } from '../jira/adf.js';
import type { JiraClient } from '../jira/client.js';
import type { ReplyDraftRecord, Store } from '../store.js';
import { recordSend } from '../learn/learn.js';
import { defaultReplyKind, type ReplyDrafter, type ReplyKind } from './draft.js';

const TARGET_STATUS = 'In Progress';

export interface MessageRef {
  channel: string;
  ts: string;
}

/** Slack 那一侧的操作，由 slack/app.ts 实现；测试里用假的 */
export interface ReplyUi {
  /** 在卡片线程里发一条消息 */
  post(text: string): Promise<MessageRef>;
  /** 把 ref 那条消息渲染成草稿（含按钮或"已发送"） */
  showDraft(ref: MessageRef, d: ReplyDraftRecord, issueKey: string): Promise<void>;
  /** 旧草稿被新草稿替换：去掉按钮，标成已过期 */
  retire(ref: MessageRef): Promise<void>;
  /** need_info 时让你选模版 */
  askKind(issueKey: string): Promise<void>;
  say(text: string): Promise<void>;
}

export interface ReplyFlow {
  start(issueKey: string, ui: ReplyUi): Promise<void>;
  generate(issueKey: string, kind: ReplyKind, ui: ReplyUi): Promise<void>;
  /** fromTs：被点的那条草稿消息；不是最新草稿时拒绝 */
  switchKind(issueKey: string, ui: ReplyUi, fromTs?: string): Promise<void>;
  saveEdit(issueKey: string, text: string, ui: ReplyUi, fromTs?: string): Promise<void>;
  /** 返回要在线程里说的话 */
  send(issueKey: string, ui: ReplyUi, fromTs?: string): Promise<string>;
  /** 编辑对话框的初始内容；没有草稿时 undefined */
  /** 自动驾驶：不经草稿直接发评论（带 @ 转换），记为已发送；不改状态 */
  autoSend(issueKey: string, text: string): Promise<{ commentUrl: string }>;
  /** 助手按你的话起草的评论：直接成为可编辑、可发送的草稿（发送时不改状态） */
  createDraft(issueKey: string, text: string, ui: ReplyUi): Promise<void>;
  draftText(issueKey: string): string | undefined;
  /** 自动修复后发 Jira 评论，带 PR 链接 */
  postFixComment(issueKey: string, prUrls: string[], ui: ReplyUi): Promise<string>;
}

export interface ReplyFlowOptions {
  store: Store;
  jira?: JiraClient;
  drafter?: ReplyDrafter;
  readReport?: (file: string) => Promise<string>;
}

export function createReplyFlow(opts: ReplyFlowOptions): ReplyFlow {
  const { store } = opts;
  const readReport = opts.readReport ?? ((f: string) => readFile(f, 'utf8'));
  const record = (key: string) => store.get().issues[key];
  const draftOf = (key: string) => {
    const d = record(key)?.replyDraft;
    if (!d) throw new Error(`没有 ${key} 的回复草稿，请重新点「回复」`);
    return d;
  };
  /** 按钮来自旧草稿消息：把那条标成过期并拒绝，避免发出和你看到的不一样的内容 */
  const currentDraft = async (key: string, ui: ReplyUi, fromTs?: string) => {
    const d = draftOf(key);
    if (fromTs && fromTs !== d.ts) {
      await ui.retire({ channel: d.channel, ts: fromTs });
      throw new Error('这条草稿已过期，请用最新那条');
    }
    return d;
  };
  /** 草稿里要按名字提到人：取任务最近的评论（拿不到就不带，不影响生成） */
  const recentComments = async (key: string): Promise<{ author: string; text: string }[]> => {
    if (!opts.jira) return [];
    try {
      const issue = await opts.jira.getIssue(key);
      return (issue.fields.comment?.comments ?? [])
        .slice(-10)
        .map((c) => ({ author: c.author?.displayName ?? '?', text: adfToText(c.body) }));
    } catch {
      return [];
    }
  };
  /** 发送时把 `@显示名` 变成真正的 @：任务的报告人、经办人和评论过的人（不含你自己） */
  const peopleOf = async (key: string): Promise<MentionMap> => {
    if (!opts.jira) return {};
    try {
      const f = (await opts.jira.getIssue(key)).fields;
      const me = store.get().myAccountId;
      const people: MentionMap = {};
      for (const u of [f.reporter, f.assignee, f.creator, ...(f.comment?.comments ?? []).map((c) => c.author)]) {
        if (u?.accountId && u.displayName && u.accountId !== me) people[u.displayName] = u.accountId;
      }
      return people;
    } catch {
      return {};
    }
  };
  /** 正在发评论的任务，防止同时点两次发出两条 */
  const sending = new Set<string>();

  const flow: ReplyFlow = {
    draftText: (key) => record(key)?.replyDraft?.text,

    async autoSend(key, text) {
      if (!opts.jira) throw new Error('Jira 未启用');
      if (sending.has(key)) throw new Error(`${key} 正在发送评论`);
      sending.add(key);
      try {
        const { id } = await opts.jira.addComment(key, textToAdf(text, await peopleOf(key)));
        const commentUrl = opts.jira.commentUrl(key, id);
        store.update((s) => {
          s.issues[key] ??= { updated: '', summary: key };
          s.issues[key].replyDraft = { kind: 'custom', text, channel: '', ts: '', sentAt: new Date().toISOString(), commentUrl };
        });
        return { commentUrl };
      } finally {
        sending.delete(key);
      }
    },

    async createDraft(key, text, ui) {
      const ref = await ui.post('✍️ 助手起草的回复');
      const draft: ReplyDraftRecord = { kind: 'custom', text, aiText: text, ...ref };
      const prev = record(key)?.replyDraft;
      store.update((s) => {
        // 助手可能起草没跟踪过的任务：先建一条最小记录
        s.issues[key] ??= { updated: '', summary: key };
        s.issues[key].replyDraft = draft;
      });
      await ui.showDraft(ref, draft, key);
      if (prev && !prev.sentAt) await ui.retire({ channel: prev.channel, ts: prev.ts });
    },

    async start(key, ui) {
      const triage = record(key)?.triage;
      if (!triage) {
        await ui.say(`还没有 ${key} 的分析结果，先私信发「分析 ${key}」`);
        return;
      }
      const kind = defaultReplyKind(triage.recommendation);
      if (!kind) {
        await ui.askKind(key);
        return;
      }
      await flow.generate(key, kind, ui);
    },

    async generate(key, kind, ui) {
      const triage = record(key)?.triage;
      if (!triage) {
        await ui.say(`还没有 ${key} 的分析结果，先私信发「分析 ${key}」`);
        return;
      }
      if (!opts.drafter) {
        await ui.say('AI 未启用（.env 里没有模型配置），生成不了回复草稿');
        return;
      }
      const ref = await ui.post('✍️ 正在生成回复…');
      const report = triage.reportFile ? await readReport(triage.reportFile).catch(() => '') : '';
      const comments = await recentComments(key);
      const text = await opts.drafter({ summary: triage, report, kind, comments });
      const draft: ReplyDraftRecord = { kind, text, aiText: text, ...ref };
      const prev = record(key)?.replyDraft;
      store.update((s) => {
        const rec = s.issues[key];
        if (rec) rec.replyDraft = draft;
      });
      await ui.showDraft(ref, draft, key);
      if (prev && !prev.sentAt) await ui.retire({ channel: prev.channel, ts: prev.ts });
    },

    async switchKind(key, ui, fromTs) {
      const d = await currentDraft(key, ui, fromTs);
      await flow.generate(key, d.kind === 'fix' ? 'no_fix' : 'fix', ui);
    },

    async saveEdit(key, text, ui, fromTs) {
      if (!text.trim()) throw new Error('草稿不能为空');
      const d = await currentDraft(key, ui, fromTs);
      if (d.sentAt) throw new Error('已经发送过了，不能再改');
      store.update((s) => {
        const rec = s.issues[key];
        if (rec?.replyDraft) rec.replyDraft.text = text;
      });
      await ui.showDraft({ channel: d.channel, ts: d.ts }, draftOf(key), key);
    },

    async send(key, ui, fromTs) {
      const d = await currentDraft(key, ui, fromTs);
      if (d.sentAt) return '已经发送过了';
      if (sending.has(key)) return '正在发送，请稍等';
      if (!opts.jira) throw new Error('Jira 未启用');

      sending.add(key);
      let id: string;
      try {
        ({ id } = await opts.jira.addComment(key, textToAdf(d.text, await peopleOf(key))));
      } finally {
        sending.delete(key);
      }
      const commentUrl = opts.jira.commentUrl(key, id);
      // 评论已发出：先记下来，后面改状态失败也不会重复发评论
      store.update((s) => {
        const rec = s.issues[key];
        if (rec?.replyDraft) Object.assign(rec.replyDraft, { sentAt: new Date().toISOString(), commentUrl });
      });
      await ui.showDraft({ channel: d.channel, ts: d.ts }, draftOf(key), key);
      recordSend(store, 'jira', d.aiText, d.text);

      if (d.kind !== 'fix') return `✅ 已发到 Jira ${commentUrl}`;
      const moved = await opts.jira.transitionTo(key, TARGET_STATUS);
      const head =
        moved === 'moved'
          ? `✅ 已发到 Jira，状态改为 ${TARGET_STATUS}`
          : moved === 'already'
            ? `✅ 已发到 Jira（状态已经是 ${TARGET_STATUS}）`
            : `✅ 已发到 Jira。⚠️ 工作流里没有到 ${TARGET_STATUS} 的转换，状态没改`;
      return `${head} ${commentUrl}`;
    },

    async postFixComment(key, prUrls, ui) {
      if (!opts.jira) throw new Error('Jira 未启用');
      if (sending.has(key)) throw new Error('正在发送，请稍等');

      const triage = record(key)?.triage;
      if (!triage) throw new Error(`还没有 ${key} 的分析结果`);

      const prev = record(key)?.replyDraft;
      let text: string;

      // 已手动发过 fix 回复时只发链接
      if (prev?.kind === 'fix' && prev.sentAt) {
        text = prUrls.map((url) => `Pull request: ${url}`).join('\n');
      } else {
        // 生成 fix 模版 + PR 链接
        if (!opts.drafter) throw new Error('AI 未启用');
        const report = triage.reportFile ? await readReport(triage.reportFile).catch(() => '') : '';
        const template = await opts.drafter({ summary: triage, report, kind: 'fix', comments: await recentComments(key) });
        text = template + '\n\n' + prUrls.map((url) => `Pull request: ${url}`).join('\n');
      }

      sending.add(key);
      let id: string;
      try {
        ({ id } = await opts.jira.addComment(key, textToAdf(text, await peopleOf(key))));
      } finally {
        sending.delete(key);
      }
      const commentUrl = opts.jira.commentUrl(key, id);

      // 确定 channel/ts：有旧草稿用旧的，没有就发个新消息
      let channel: string;
      let ts: string;
      if (prev) {
        channel = prev.channel;
        ts = prev.ts;
        if (!prev.sentAt) {
          // 有未发送的草稿 → retire 它
          await ui.retire({ channel: prev.channel, ts: prev.ts });
        }
      } else {
        const ref = await ui.post('已自动发到 Jira');
        channel = ref.channel;
        ts = ref.ts;
      }

      // 记录已发送的草稿
      store.update((s) => {
        const rec = s.issues[key];
        if (rec) {
          rec.replyDraft = { kind: 'fix', text, channel, ts, sentAt: new Date().toISOString(), commentUrl };
        }
      });

      // 只从 new 改状态
      const moved = await opts.jira.transitionTo(key, TARGET_STATUS, { onlyFromCategory: 'new' });
      if (moved === 'moved') {
        return `✅ Jira 已评论，状态改为 ${TARGET_STATUS} ${commentUrl}`;
      } else if (moved === 'skipped' || moved === 'already') {
        return `✅ Jira 已评论（状态不是待开始，没改） ${commentUrl}`;
      } else {
        return `✅ Jira 已评论。⚠️ 工作流里没有到 ${TARGET_STATUS} 的转换，状态没改 ${commentUrl}`;
      }
    },
  };
  return flow;
}
