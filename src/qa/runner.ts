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

const TIMEOUT_MS = 15 * 60_000;

/** 读 QA_RUNS（JSON），逐个打开，最后一行打印结果 JSON */
export const RUNNER_SCRIPT = `
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { createEventCapture } from './tests/utils/cdpInterceptor.js';
import { blockProductionTraffic, resolveTargetUrl } from './backend/targetGuard.js';
const runs = JSON.parse(process.env.QA_RUNS || '[]');
const shots = process.env.QA_SHOTS;
const target = resolveTargetUrl('https://staging.careertakes.ai');
const out = [];
const browser = await chromium.launch({ headless: true, timeout: 60000 });
try {
  for (const r of runs) {
    const res = { caseId: r.caseId, url: r.url, device: r.device, ...(r.stage ? { stage: r.stage } : {}), ok: false };
    const context = await browser.newContext(r.device === 'phone' ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } });
    try {
      if (!r.url.startsWith(target + '/')) throw new Error('只允许 STG：' + r.url);
      await blockProductionTraffic(context);
      const capture = createEventCapture();
      capture.attach(context);
      const page = await context.newPage();
      const resp = await page.goto(r.url, { waitUntil: 'networkidle', timeout: 45000 });
      const status = resp ? resp.status() : 0;
      if (status >= 400 || status === 0) throw new Error('页面返回 ' + (status || '打不开'));
      if (r.check.kind === 'page') {
        await page.waitForTimeout(1500);
        const text = await page.evaluate(() => document.body.innerText);
        const missing = r.check.texts.filter((t) => !text.includes(t));
        if (missing.length) throw new Error('没找到 ' + missing.map((t) => JSON.stringify(t)).join('、'));
      } else {
        const deadline = Date.now() + 5000;
        let ev;
        while (Date.now() < deadline) {
          ev = capture.getEvents().find((e) => e.eventName === r.check.event);
          if (ev) break;
          await page.waitForTimeout(250);
        }
        if (!ev) throw new Error('没抓到事件 ' + r.check.event);
        const props = ev.properties || ev.params || {};
        const bad = r.check.params.filter((p) => !(p.name in props) || (p.value !== undefined && String(props[p.name]) !== p.value));
        if (bad.length) throw new Error(r.check.event + ' 的参数不对：' + bad.map((p) => p.name + (p.value !== undefined ? '=' + p.value : '') + '（实际 ' + JSON.stringify(props[p.name]) + '）').join('、'));
      }
      res.ok = true;
    } catch (err) {
      res.reason = String(err && err.message ? err.message : err).slice(0, 300);
      if (shots) {
        try {
          mkdirSync(shots, { recursive: true });
          const page = context.pages()[0];
          if (page) {
            res.shot = shots + '/' + r.caseId + '-' + (r.stage || 'x') + '-' + r.device + '.png';
            await page.screenshot({ path: res.shot });
          }
        } catch {}
      }
    } finally {
      await context.close().catch(() => {});
    }
    out.push(res);
  }
} finally {
  await browser.close().catch(() => {});
}
console.log(JSON.stringify(out));
`;

export async function runQa(exec: Exec, e2eDir: string, runs: QaRun[], shotsDir: string): Promise<QaRunResult[] | undefined> {
  // 跑的是脚本 + E2E 仓库里的代码：只给它需要的环境变量
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', QA_RUNS: JSON.stringify(runs), QA_SHOTS: shotsDir };
  const r = await exec('node', ['--input-type=module', '-e', RUNNER_SCRIPT], { cwd: e2eDir, timeoutMs: TIMEOUT_MS, env });
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as QaRunResult[];
  } catch {
    return undefined;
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
