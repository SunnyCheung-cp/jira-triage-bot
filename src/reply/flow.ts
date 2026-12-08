import { readFile } from 'node:fs/promises';
import { textToAdf } from '../jira/adf.js';
import type { JiraClient } from '../jira/client.js';
import type { ReplyDraftRecord, Store } from '../store.js';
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
  /** need_info 时让你选模版 */
  askKind(issueKey: string): Promise<void>;
  say(text: string): Promise<void>;
}

export interface ReplyFlow {
  start(issueKey: string, ui: ReplyUi): Promise<void>;
  generate(issueKey: string, kind: ReplyKind, ui: ReplyUi): Promise<void>;
  switchKind(issueKey: string, ui: ReplyUi): Promise<void>;
  saveEdit(issueKey: string, text: string, ui: ReplyUi): Promise<void>;
  /** 返回要在线程里说的话 */
  send(issueKey: string, ui: ReplyUi): Promise<string>;
  /** 编辑对话框的初始内容；没有草稿时 undefined */
  draftText(issueKey: string): string | undefined;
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

  const flow: ReplyFlow = {
    draftText: (key) => record(key)?.replyDraft?.text,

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
      const text = await opts.drafter({ summary: triage, report, kind });
      const draft: ReplyDraftRecord = { kind, text, ...ref };
      store.update((s) => {
        const rec = s.issues[key];
        if (rec) rec.replyDraft = draft;
      });
      await ui.showDraft(ref, draft, key);
    },

    async switchKind(key, ui) {
      const d = draftOf(key);
      await flow.generate(key, d.kind === 'fix' ? 'no_fix' : 'fix', ui);
    },

    async saveEdit(key, text, ui) {
      if (!text.trim()) throw new Error('草稿不能为空');
      const d = draftOf(key);
      if (d.sentAt) throw new Error('已经发送过了，不能再改');
      store.update((s) => {
        const rec = s.issues[key];
        if (rec?.replyDraft) rec.replyDraft.text = text;
      });
      await ui.showDraft({ channel: d.channel, ts: d.ts }, draftOf(key), key);
    },

    async send(key, ui) {
      const d = draftOf(key);
      if (d.sentAt) return '已经发送过了';
      if (!opts.jira) throw new Error('Jira 未启用');

      const { id } = await opts.jira.addComment(key, textToAdf(d.text));
      const commentUrl = opts.jira.commentUrl(key, id);
      // 评论已发出：先记下来，后面改状态失败也不会重复发评论
      store.update((s) => {
        const rec = s.issues[key];
        if (rec?.replyDraft) Object.assign(rec.replyDraft, { sentAt: new Date().toISOString(), commentUrl });
      });
      await ui.showDraft({ channel: d.channel, ts: d.ts }, draftOf(key), key);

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
  };
  return flow;
}
