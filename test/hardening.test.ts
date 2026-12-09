import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runAgent } from '../src/agent/loop.js';
import { collectDigest, renderDigest } from '../src/digest/digest.js';
import { blankToUndefined, boolEnv } from '../src/envBool.js';
import { planAfterAnalysis } from '../src/fix/gate.js';
import { CHECK_ENV_KEYS, runLint, runTypecheck } from '../src/fix/checks.js';
import type { Exec } from '../src/fix/exec.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

describe('hardening', () => {
  it('tsc / eslint 只拿到最小环境变量', async () => {
    process.env.SLACK_BOT_TOKEN_TEST_LEAK = 'xoxb-secret';
    const envs: (Record<string, string> | undefined)[] = [];
    const exec: Exec = async (_cmd, _args, opts) => {
      envs.push(opts.env);
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    await runTypecheck(exec, 'career-takes-web', '/tmp');
    await runLint(exec, '/tmp', ['src/a.ts']);
    assert.equal(envs.length, 2);
    for (const env of envs) {
      assert.ok(env, 'env passed');
      assert.deepEqual(Object.keys(env!).sort(), Object.keys(env!).filter((k) => CHECK_ENV_KEYS.includes(k)).sort());
      assert.equal(env!.SLACK_BOT_TOKEN_TEST_LEAK, undefined);
      assert.ok(env!.PATH);
    }
    delete process.env.SLACK_BOT_TOKEN_TEST_LEAK;
  });

  it('onUsage 出错不影响 Agent 的结果和错误', async () => {
    const finish = { spec: { name: 'done', description: '', inputSchema: { type: 'object' } }, parse: (x: unknown) => x };
    const limits = { maxTurns: 2, maxInputTokens: 1e9, maxTokensPerTurn: 1 };
    const boom = () => {
      throw new Error('disk full');
    };
    const r = await runAgent({ llm: new ScriptedLlm([[use('done', { ok: 1 })]]), model: 'm', system: '', prompt: '', tools: [], finish, limits, onUsage: boom });
    assert.deepEqual(r.output, { ok: 1 });
    await assert.rejects(
      runAgent({ llm: new ScriptedLlm([]), model: 'm', system: '', prompt: '', tools: [], finish, limits, onUsage: boom }),
      /脚本用完了/,
    );
  });

  it('布尔环境变量：空值按默认', () => {
    assert.equal(boolEnv(undefined, false), false);
    assert.equal(boolEnv('', false), false);
    assert.equal(boolEnv('  ', true), true);
    assert.equal(boolEnv('true', false), true);
    assert.equal(boolEnv('FALSE', true), false);
    assert.throws(() => boolEnv('yes', false), /true 或 false/);
  });

  it('汇总里的标题转义 Slack 特殊字符', () => {
    const state = {
      issues: {
        'B2C-1': {
          updated: 'x',
          summary: 's',
          decision: 'defer' as const,
          triage: { title: '<b>粗体</b> & 链接', recommendationReason: 'a < b' } as never,
        },
      },
    };
    const text = renderDigest(collectDigest(state, undefined, () => 'https://j/B2C-1'), undefined, { jiraFailed: false, date: '2026-12-09' });
    assert.match(text, /&lt;b&gt;粗体&lt;\/b&gt; &amp; 链接/);
    assert.match(text, /a &lt; b/);
    assert.match(text, /<https:\/\/j\/B2C-1\|B2C-1>/);
  });

  it('空的数字环境变量按未设置处理', () => {
    assert.equal(blankToUndefined(''), undefined);
    assert.equal(blankToUndefined('  '), undefined);
    assert.equal(blankToUndefined('50'), '50');
    assert.equal(blankToUndefined(undefined), undefined);
  });

  it('分析后：预算用完时不显示自动修复，保留按钮', () => {
    assert.deepEqual(planAfterAnalysis({ ok: true, repo: 'r' }, undefined), { card: { autoFixing: true }, autoFix: true });
    assert.deepEqual(planAfterAnalysis({ ok: true, repo: 'r' }, '今日预算已用完'), { card: { note: '今日预算已用完，这次不自动修复' }, autoFix: false });
    assert.deepEqual(planAfterAnalysis({ ok: false, reason: '工作量是 M' }, undefined), { card: { note: '工作量是 M' }, autoFix: false });
    assert.deepEqual(planAfterAnalysis(undefined, '今日预算已用完'), { card: { note: undefined }, autoFix: false });
  });
});
