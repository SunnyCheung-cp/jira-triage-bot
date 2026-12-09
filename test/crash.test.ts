import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCrashHandler } from '../src/crash.js';

describe('crash handler', () => {
  function setup(notify: (t: string) => Promise<void>) {
    const exits: number[] = [];
    const logs: unknown[] = [];
    const handle = createCrashHandler({ notify, exit: (c) => void exits.push(c), timeoutMs: 50, log: (e) => void logs.push(e) });
    return { handle, exits, logs };
  }

  it('先私信再以退出码 1 退出', async () => {
    const sent: string[] = [];
    const t = setup(async (m) => void sent.push(m));
    await t.handle(new Error('boom'));
    assert.match(sent[0]!, /💥 机器人崩溃：.*boom/);
    assert.deepEqual(t.exits, [1]);
    assert.equal(t.logs.length, 1);
  });

  it('Slack 也连不上时超时后照样退出', async () => {
    const t = setup(() => new Promise(() => {}));
    const started = Date.now();
    await t.handle('weird');
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(t.exits, [1]);
  });

  it('记日志出错也照样退出', async () => {
    const exits: number[] = [];
    const handle = createCrashHandler({
      notify: async () => {},
      exit: (c) => void exits.push(c),
      timeoutMs: 50,
      log: () => {
        throw new Error('log broken');
      },
    });
    await handle(new Error('boom')).catch(() => undefined);
    assert.deepEqual(exits, [1]);
  });

  it('通知抛错也退出；重复触发只处理一次', async () => {
    let calls = 0;
    const t = setup(async () => {
      calls++;
      throw new Error('slack down');
    });
    await Promise.all([t.handle(new Error('a')), t.handle(new Error('b'))]);
    assert.equal(calls, 1);
    assert.deepEqual(t.exits, [1]);
  });
});
