import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../fix/exec.js';
import type { QaCase, QaRun } from './cases.js';

/**
 * 跑自动用例：脚本在 career-e2e-testing 目录里用 node -e 运行，用那里的 Playwright、事件抓取和生产拦截。
 * 只打开页面看文字 / 抓埋点请求，不登录、不点按钮、不提交表单。
 */

export interface QaRunResult {
  caseId: string;
  url: string;
  stage?: number;
  device: 'desktop' | 'phone';
  ok: boolean;
  reason?: string;
  /** 失败时的截图 */
  shot?: string;
}


/** 读 QA_RUNS_FILE（JSON），逐个打开；每跑完一条打印一行 `QA_RESULT {...}`（超时也不丢已经跑完的） */
export const RUNNER_SCRIPT = `
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, devices } from 'playwright';
import { createEventCapture } from './tests/utils/cdpInterceptor.js';
import { blockProductionTraffic, resolveTargetUrl } from './backend/targetGuard.js';
const runs = JSON.parse(readFileSync(process.env.QA_RUNS_FILE, 'utf8'));
const shots = process.env.QA_SHOTS;
const target = resolveTargetUrl('https://staging.careertakes.ai');
const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
const matches = (e, check) => e.eventName === check.event && check.params.every((p) => {
  const props = e.properties || {};
  return p.name in props && (p.value === undefined || String(props[p.name]) === p.value);
});
const browser = await chromium.launch({ headless: true, timeout: 60000 });
try {
  for (const r of runs) {
    const res = { caseId: r.caseId, url: r.url, device: r.device, ...(r.stage ? { stage: r.stage } : {}), ok: false };
    const context = await browser.newContext(r.device === 'phone' ? { ...devices['iPhone 13'] } : { viewport: { width: 1440, height: 900 } });
    try {
      if (!r.url.startsWith(target + '/')) throw new Error('只允许 STG：' + r.url);
      await blockProductionTraffic(context);
      const capture = createEventCapture();
      capture.attach(context);
      const page = await context.newPage();
      // 不等 networkidle：埋点和轮询请求可能让网络一直不空闲
      const resp = await page.goto(r.url, { waitUntil: 'load', timeout: 45000 });
      const status = resp ? resp.status() : 0;
      if (status >= 400 || status === 0) throw new Error('页面返回 ' + (status || '打不开'));
      if (new URL(page.url()).origin !== target) throw new Error('跳到了别的地址：' + page.url());
      if (r.check.kind === 'page') {
        await page.waitForTimeout(2000);
        // CSS 可能把文字变成大写：不区分大小写
        const text = (await page.evaluate(() => document.body.innerText)).toLowerCase();
        const missing = r.check.texts.filter((t) => !text.includes(t.toLowerCase()));
        if (missing.length) throw new Error('没找到 ' + missing.map((t) => JSON.stringify(t)).join('、'));
      } else {
        // mixpanel-browser 默认 5 秒批量发一次：最多等 12 秒；任何一条名字和参数都对就算过
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline && !capture.getEvents().some((e) => matches(e, r.check))) await page.waitForTimeout(250);
        const events = capture.getEvents();
        if (!events.some((e) => matches(e, r.check))) {
          const same = events.filter((e) => e.eventName === r.check.event);
          if (!same.length) throw new Error('没抓到事件 ' + r.check.event);
          const props = same[0].properties || {};
          const bad = r.check.params.filter((p) => !(p.name in props) || (p.value !== undefined && String(props[p.name]) !== p.value));
          throw new Error(r.check.event + ' 的参数不对：' + bad.map((p) => p.name + (p.value !== undefined ? '=' + p.value : '') + '（实际 ' + JSON.stringify(props[p.name]) + '）').join('、'));
        }
      }
      res.ok = true;
    } catch (err) {
      res.reason = String(err && err.message ? err.message : err).slice(0, 300);
      if (shots) {
        try {
          mkdirSync(shots, { recursive: true });
          const page = context.pages()[0];
          if (page) {
            res.shot = shots + '/' + safe(r.caseId) + '-' + (r.stage || 'x') + '-' + r.device + '.png';
            await page.screenshot({ path: res.shot });
          }
        } catch {}
      }
    } finally {
      await context.close().catch(() => {});
    }
    console.log('QA_RESULT ' + JSON.stringify(res));
  }
} finally {
  await browser.close().catch(() => {});
}
`;

/** 每条最多大约 1 分钟：总超时按用例数放宽（至少 15 分钟） */
const timeoutFor = (n: number) => Math.max(15 * 60_000, n * 60_000);

export async function runQa(exec: Exec, e2eDir: string, runs: QaRun[], shotsDir: string): Promise<{ results: QaRunResult[]; timedOut: boolean } | undefined> {
  // 用例列表走临时文件（太多时环境变量会超长）；跑的是脚本 + E2E 仓库里的代码，只给它需要的环境变量
  const dir = await mkdtemp(join(tmpdir(), 'qa-runs-'));
  const file = join(dir, 'runs.json');
  await writeFile(file, JSON.stringify(runs));
  try {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', QA_RUNS_FILE: file, QA_SHOTS: shotsDir };
    const r = await exec('node', ['--input-type=module', '-e', RUNNER_SCRIPT], { cwd: e2eDir, timeoutMs: timeoutFor(runs.length), env });
    const results = r.stdout
      .split('\n')
      .filter((l) => l.startsWith('QA_RESULT '))
      .flatMap((l) => {
        try {
          return [JSON.parse(l.slice('QA_RESULT '.length)) as QaRunResult];
        } catch {
          return [];
        }
      });
    if (!results.length && !r.timedOut) return undefined;
    return { results, timedOut: r.timedOut };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 一条用例所有组合都过才算过；失败写第一个原因（带阶段和设备）。手动用例不出现 */
export function caseResults(cases: QaCase[], runs: QaRunResult[], tag: string, date: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of cases) {
    const mine = runs.filter((r) => r.caseId === c.id);
    if (!mine.length) continue;
    const bad = mine.find((r) => !r.ok);
    out[c.id] = bad ? `❌ ${date} ${bad.stage ? `stage ${bad.stage} ` : ''}${bad.device}：${bad.reason ?? '失败'}` : `✅ ${date} ${tag}`;
  }
  return out;
}

/** 发在部署线程里的一段话 */
export function qaSummary(cases: QaCase[], results: Record<string, string>): string {
  const auto = cases.filter((c) => c.check.kind !== 'manual');
  const passed = auto.filter((c) => results[c.id]?.startsWith('✅')).length;
  const failed = auto.filter((c) => results[c.id]?.startsWith('❌'));
  const manual = cases.filter((c) => c.check.kind === 'manual' && !c.result.startsWith('✅')).length;
  return [
    `🧾 *QA 用例*：自动 ${passed} / ${auto.length} 通过${manual ? ` · 手动 ${manual} 条等 QA` : ''}`,
    ...failed.map((c) => `❌ ${c.id}（${c.ticket}）${c.title}：${results[c.id]!.replace(/^❌ \S+ /, '')}`),
  ].join('\n');
}
