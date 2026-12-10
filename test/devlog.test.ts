import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Exec } from '../src/fix/exec.js';
import { collectCommits, draftDevlog, scheduleAt, type DayActivity } from '../src/devlog/devlog.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false });

describe('collectCommits', () => {
  it('每个仓库只读你今天的提交（上海时间的一整天），按仓库标注', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_c, args) => {
      calls.push(args);
      if (args.includes('config')) return ok('sunny@x.com\n');
      if (args.includes('log')) return ok(args.includes('/ws/pathfinder-web') ? 'abc1234|fix: x [B2C-1]|origin/release/new-years-sale\n' : '');
      return ok();
    };
    const commits = await collectCommits(exec, '/ws', ['pathfinder-web', 'career-takes-web'], '2026-12-10');
    assert.deepEqual(commits, [{ repo: 'pathfinder-web', sha: 'abc1234', subject: 'fix: x [B2C-1]', refs: 'origin/release/new-years-sale' }]);
    const log = calls.find((c) => c.includes('log'))!;
    assert.ok(log.includes('--since=2026-12-10T00:00:00+08:00'));
    assert.ok(log.includes('--until=2026-12-10T23:59:59+08:00'));
    assert.ok(log.includes('--author=sunny@x.com'));
    for (const c of calls) assert.doesNotMatch(c.join(' '), /\b(push|commit|checkout|reset|tag)\b/, '只读');
  });
});

describe('draftDevlog', () => {
  it('把今天的提交、PR、Jira、机器人记录和最近的日报格式交给模型，不给任何工具', async () => {
    const llm = new ScriptedLlm([[use('submit_devlog', { markdown: '## 2026-12-10 Devlog\n**Done**\n- B2C-1 fixed' })]]);
    const day: DayActivity = {
      date: '2026-12-10',
      commits: [{ repo: 'pathfinder-web', sha: 'abc1234', subject: 'fix: x [B2C-1]', refs: '' }],
      prs: [{ repo: 'pathfinder-web', number: 64, title: 'fix: x', state: 'merged', url: 'u' }],
      issues: [{ key: 'B2C-1', summary: 'X late', status: 'In STG' }],
      bot: ['B2C-1 已上 STG，通知了 QA'],
    };
    const md = await draftDevlog({ llm, model: 'm', day, examples: ['## 2026-12-07 Devlog\n**Done**\n- EXAMPLE-LINE'] });
    assert.equal(md, '## 2026-12-10 Devlog\n**Done**\n- B2C-1 fixed');
    const prompt = JSON.stringify(llm.requests[0]!.messages[0]);
    for (const s of ['abc1234', 'PR #64', 'B2C-1 X late', '已上 STG', 'EXAMPLE-LINE']) assert.ok(prompt.includes(s), s);
    assert.deepEqual(llm.requests[0]!.tools.map((t) => t.name), ['submit_devlog']);
  });
});

describe('scheduleAt', () => {
  it('当天 18:30（上海）的 unix 秒；已经过了返回 undefined', () => {
    assert.equal(scheduleAt('2026-12-10', new Date('2026-12-10T10:05:00Z')), Date.parse('2026-12-10T10:30:00Z') / 1000);
    assert.equal(scheduleAt('2026-12-10', new Date('2026-12-10T10:31:00Z')), undefined);
  });
});

describe('toSlackText', () => {
  it('Markdown 的标题和粗体换成 Slack 的写法，列表和行内代码不动', async () => {
    const { toSlackText } = await import('../src/devlog/devlog.js');
    assert.equal(
      toSlackText('## 2026-12-10 Devlog\n**Done**\n- B2C-1 **fixed** the `X` (PR #64)\n  - sub'),
      '*2026-12-10 Devlog*\n*Done*\n• B2C-1 *fixed* the `X` (PR #64)\n  ◦ sub',
    );
  });
});
