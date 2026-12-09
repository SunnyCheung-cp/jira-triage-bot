import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { appendLearnedRules, editsSince, LEARNED_HEADING, MIN_EDITS_TO_LEARN, proposeRules, recordSend } from '../src/learn/learn.js';
import { Store } from '../src/store.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

const newStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'learn-')), 'state.json'));

describe('recordSend', () => {
  it('每次发送都记一条，标出有没有改过；没有 AI 原文的不记', () => {
    const store = newStore();
    recordSend(store, 'jira', 'Hi team, the fix is in.', 'The fix is in.');
    recordSend(store, 'slack', 'Sure', 'Sure  ');
    recordSend(store, 'jira', undefined, 'typed myself');
    const log = store.get().editLog!;
    assert.equal(log.length, 2);
    assert.equal(log[0]!.edited, true);
    assert.equal(log[1]!.edited, false, '只差空白不算改过');
  });

  it('最多留 200 条', () => {
    const store = newStore();
    for (let i = 0; i < 205; i++) recordSend(store, 'jira', `a${i}`, `b${i}`);
    assert.equal(store.get().editLog!.length, 200);
    assert.equal(store.get().editLog![0]!.ai, 'a5');
  });
});

describe('editsSince', () => {
  it('只取某个时间之后、改过的', () => {
    const store = newStore();
    store.update((s) => {
      s.editLog = [
        { at: '2026-12-01T00:00:00Z', kind: 'jira', ai: 'a', final: 'b', edited: true },
        { at: '2026-12-08T00:00:00Z', kind: 'jira', ai: 'c', final: 'c', edited: false },
        { at: '2026-12-09T00:00:00Z', kind: 'slack', ai: 'd', final: 'e', edited: true },
      ];
    });
    assert.deepEqual(editsSince(store.get(), '2026-12-05T00:00:00Z').map((e) => e.ai), ['d']);
    assert.equal(editsSince(store.get()).length, 2);
  });
});

describe('proposeRules', () => {
  const edits = Array.from({ length: MIN_EDITS_TO_LEARN }, (_, i) => ({ at: 'x', kind: 'jira' as const, ai: `Hi team, item ${i}.`, final: `Item ${i}.`, edited: true }));

  it('把改动和现有规范交给模型，返回新规则', async () => {
    const llm = new ScriptedLlm([[use('submit_rules', { rules: ['Do not open with "Hi team".'] })]]);
    const rules = await proposeRules({ llm, model: 'm', edits, skill: 'EXISTING-RULES' });
    assert.deepEqual(rules, ['Do not open with "Hi team".']);
    const prompt = JSON.stringify(llm.requests[0]!.messages[0]);
    assert.match(prompt, /EXISTING-RULES/);
    assert.match(prompt, /Hi team, item 0/);
    assert.equal(llm.requests[0]!.tools.length, 1, '不给任何读写工具');
  });

  it('改动太少不调模型', async () => {
    const llm = new ScriptedLlm([]);
    assert.deepEqual(await proposeRules({ llm, model: 'm', edits: edits.slice(1), skill: '' }), []);
    assert.equal(llm.requests.length, 0);
  });
});

describe('appendLearnedRules', () => {
  it('没有这一节时加在末尾；已有时追加，重复的不加', () => {
    const once = appendLearnedRules('# Jira reply\n\nBe short.\n', ['No "Hi team".']);
    assert.equal(once, `# Jira reply\n\nBe short.\n\n${LEARNED_HEADING}\n\n- No "Hi team".\n`);
    const twice = appendLearnedRules(once, ['No "Hi team".', 'Use "QA" not "testers".']);
    assert.equal(twice, `# Jira reply\n\nBe short.\n\n${LEARNED_HEADING}\n\n- No "Hi team".\n- Use "QA" not "testers".\n`);
  });

  it('这一节后面还有别的小节时，插在这一节末尾', () => {
    const text = `# R\n\n${LEARNED_HEADING}\n\n- A\n\n## Other\n\nx\n`;
    assert.equal(appendLearnedRules(text, ['B']), `# R\n\n${LEARNED_HEADING}\n\n- A\n- B\n\n## Other\n\nx\n`);
  });
});
