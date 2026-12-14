import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Exec } from '../src/fix/exec.js';
import { runE2e, summarizeE2e, type E2eResult } from '../src/deploy/e2e.js';

const result: E2eResult = {
  success: false,
  passed: false,
  error: 'Reached the sign-up step. Set TEST_EMAIL in .env …',
  summary: { pass: 1, fail: 1, missing: 1, unknown: 10, passed: false },
  items: [
    ['page_view', 'ga4', 'unknown', ['Unknown event: page_view']],
    ['CT_Onboarding_Start', 'mixpanel', 'fail', ['Parameter onboarding_step1_version has unexpected value "26Nov10"']],
    ['CT_Onboarding_Upload_Resume', 'ga4', 'pass', []],
    ['CT_Onboarding_Completed', 'mixpanel', 'missing', ['Expected event was not captured']],
  ],
};

describe('summarizeE2e', () => {
  it('只列有问题的事件；停在注册这一步时说明注册后的事件没测', () => {
    const t = summarizeE2e(result);
    assert.match(t, /🧪 \*STG 埋点检查\*：1 通过 · 1 不对 · 1 没捕获到/);
    assert.match(t, /❌ mixpanel CT_Onboarding_Start：Parameter onboarding_step1_version/);
    assert.match(t, /⚠️ mixpanel CT_Onboarding_Completed：没捕获到/);
    assert.match(t, /停在注册这一步/);
    assert.doesNotMatch(t, /page_view/, '没有规范的事件不列');
  });
  it('全部通过', () => {
    assert.match(summarizeE2e({ ...result, success: true, passed: true, error: undefined, summary: { pass: 4, fail: 0, missing: 0, unknown: 3, passed: true }, items: [] }), /✅ 4 个事件都对/);
  });
});

describe('runE2e', () => {
  it('只给最少的环境变量（不传机器人的密钥），目标固定是 STG', async () => {
    let seen: { cmd: string; args: string[]; cwd: string; env?: Record<string, string> } | undefined;
    const exec: Exec = async (cmd, args, opts) => {
      seen = { cmd, args, cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}) };
      return { code: 0, stdout: `[Runner] log line\n${JSON.stringify(result)}\n`, stderr: '', timedOut: false };
    };
    process.env.SLACK_BOT_TOKEN = 'xoxb-secret';
    const r = await runE2e(exec, '/ws/career-e2e-testing');
    assert.equal(r?.summary.fail, 1);
    assert.equal(seen!.cmd, 'node');
    assert.equal(seen!.cwd, '/ws/career-e2e-testing');
    assert.equal(seen!.env!.TARGET_URL, 'https://staging.careertakes.ai');
    assert.equal(seen!.env!.HEADLESS, 'true');
    assert.ok(!JSON.stringify(seen!.env).includes('xoxb'), '不传机器人的密钥');
  });
  it('跑不起来时返回 undefined', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: 'boom', stderr: 'err', timedOut: false });
    assert.equal(await runE2e(exec, '/ws/x'), undefined);
  });
});
