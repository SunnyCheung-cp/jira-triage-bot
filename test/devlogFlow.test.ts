import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createDevlogFlow } from '../src/devlog/flow.js';
import { editsSince } from '../src/learn/learn.js';
import { Store } from '../src/store.js';

function setup(o: { now?: string; file?: string; cancelFails?: boolean } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'dl-')), 'state.json'));
  let clock = Date.parse(o.now ?? '2026-12-10T10:05:00Z');
  const files = new Map<string, string>(o.file ? [['2026-12-10', o.file]] : []);
  const posted: string[] = [];
  const scheduled: { text: string; at: number }[] = [];
  const cancelled: string[] = [];
  const cards: string[] = [];
  let drafts = 0;
  const flow = createDevlogFlow({
    store,
    channelName: 'dev-log-sunny',
    now: () => new Date(clock),
    draft: async () => `## Devlog ${++drafts}\n**Done**\n- x`,
    files: { read: async (date) => files.get(date), write: async (date, text) => void files.set(date, text) },
    ui: {
      card: async () => {
        cards.push('card');
        return { channel: 'D', ts: `c${cards.length}` };
      },
      update: async () => undefined,
      replaced: async () => undefined,
    },
    slack: {
      findChannel: async () => 'C1',
      post: async (_c, text) => {
        posted.push(text);
        return { channel: 'C1', ts: '9.9' };
      },
      schedule: async (_c, text, at) => {
        scheduled.push({ text, at });
        return 'S1';
      },
      cancel: async (_c, id) => {
        if (o.cancelFails) throw new Error('message_not_found');
        cancelled.push(id);
      },
      permalink: async () => 'https://slack/p',
    },
    log: () => undefined,
  });
  return { flow, store, files, posted, scheduled, cancelled, cards, tick: (ms: number) => void (clock += ms) };
}

describe('createDevlogFlow', () => {
  it('起草：写文件、发卡片；定时 18:30 发', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: true });
    assert.equal(t.files.get('2026-12-10'), '## Devlog 1\n**Done**\n- x\n');
    assert.equal(await t.flow.act('2026-12-10', 'schedule'), undefined);
    assert.equal(t.scheduled[0]!.at, Date.parse('2026-12-10T10:30:00Z') / 1000);
    assert.match(t.scheduled[0]!.text, /^\*Devlog 1\*\n\*Done\*\n• x/);
  });

  it('已经定时 / 发出的日报不会被重新起草覆盖', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    await t.flow.act('2026-12-10', 'schedule');
    assert.match((await t.flow.draft('2026-12-10', { auto: true }))!, /已经定时/);
    assert.equal(t.cards.length, 1);
    assert.equal(t.store.get().devlogs!['2026-12-10']!.scheduledId, 'S1');
  });

  it('你自己写过的 devlog/<日期>.md 不覆盖', async () => {
    const t = setup({ file: 'MY OWN DEVLOG' });
    const note = await t.flow.draft('2026-12-10', { auto: true });
    assert.match(note!, /已经有/);
    assert.equal(t.files.get('2026-12-10'), 'MY OWN DEVLOG');
  });

  it('连点两下「立即发」只发一次', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    const [a, b] = await Promise.all([t.flow.act('2026-12-10', 'now'), t.flow.act('2026-12-10', 'now')]);
    assert.equal(t.posted.length, 1);
    assert.match(String(a ?? b), /处理/);
  });

  it('定时后过了 18:30 再点「立即发」：Slack 已经发了，不再发第二次', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    await t.flow.act('2026-12-10', 'schedule');
    t.tick(30 * 60_000);
    await t.flow.act('2026-12-10', 'now');
    assert.equal(t.posted.length, 0);
    assert.equal(t.store.get().devlogs!['2026-12-10']!.status, 'sent');
  });

  it('取消定时失败（已经发出了）：不再补发', async () => {
    const t = setup({ cancelFails: true });
    await t.flow.draft('2026-12-10', { auto: false });
    await t.flow.act('2026-12-10', 'schedule');
    await t.flow.act('2026-12-10', 'now');
    assert.equal(t.posted.length, 0);
  });

  it('发出后不能再标成不要', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    await t.flow.act('2026-12-10', 'now');
    assert.match((await t.flow.act('2026-12-10', 'drop'))!, /已经发出/);
    assert.equal(t.store.get().devlogs!['2026-12-10']!.status, 'sent');
  });

  it('发的是 devlog/<日期>.md 里的最新内容（长日报在文件里改）', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    t.files.set('2026-12-10', '## Edited in the file\n');
    await t.flow.act('2026-12-10', 'now');
    assert.match(t.posted[0]!, /Edited in the file/);
  });

  it('超过 3000 字的日报不在弹框里改（会被截断），告诉你去改文件', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    t.files.set('2026-12-10', 'x'.repeat(3500));
    const r = await t.flow.editText('2026-12-10');
    assert.equal(typeof r === 'object' && r.tooLong, true);
  });

  it('日报的修改记成 devlog，不拿去学 Jira 回复规范', async () => {
    const t = setup();
    await t.flow.draft('2026-12-10', { auto: false });
    await t.flow.save('2026-12-10', 'changed text');
    await t.flow.act('2026-12-10', 'now');
    assert.equal(t.store.get().editLog?.[0]?.kind, 'devlog');
    assert.equal(editsSince(t.store.get()).length, 0);
  });
});
