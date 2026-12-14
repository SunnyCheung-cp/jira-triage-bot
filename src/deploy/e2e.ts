import type { Exec } from '../fix/exec.js';

/** staging 部署后跑 career-e2e-testing 的 onboarding 流程，核对 Mixpanel / GA4 / TikTok 事件（只访问 STG） */

export interface E2eResult {
  success: boolean;
  passed: boolean;
  error?: string;
  summary: { pass: number; fail: number; missing: number; unknown: number; passed: boolean };
  /** [事件名, 平台, pass | fail | missing | unknown, 错误] */
  items: [string, string, string, string[]][];
}

const STG = 'https://staging.careertakes.ai';
const TIMEOUT_MS = 8 * 60_000;

/** 调 runTest 并把结果打成最后一行 JSON（工具本身会拒绝非 STG 的地址、拦掉生产请求） */
const SCRIPT = `
const { runTest } = await import('./backend/routes/test.js');
const r = await runTest('onboarding');
console.log(JSON.stringify({ success: r.success, passed: r.passed, error: r.error, summary: r.summary, items: r.validation.map((v) => [v.eventName, v.provider, v.status, v.errors || []]) }));
`;

export async function runE2e(exec: Exec, dir: string): Promise<E2eResult | undefined> {
  // 跑的是仓库里的代码：只给它需要的环境变量，不传机器人的 token
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TARGET_URL: STG, HEADLESS: 'true' };
  const r = await exec('node', ['--input-type=module', '-e', SCRIPT], { cwd: dir, timeoutMs: TIMEOUT_MS, env });
  if (r.code !== 0) return undefined;
  const last = r.stdout.trim().split('\n').at(-1) ?? '';
  try {
    return JSON.parse(last) as E2eResult;
  } catch {
    return undefined;
  }
}

/** 发在部署线程里的一段话：只列有问题的事件 */
export function summarizeE2e(r: E2eResult): string {
  const s = r.summary;
  const head = `🧪 *STG 埋点检查*：${s.pass} 通过 · ${s.fail} 不对 · ${s.missing} 没捕获到`;
  const bad = r.items
    .filter(([, , status]) => status === 'fail' || status === 'missing')
    .map(([name, provider, status, errors]) => (status === 'fail' ? `❌ ${provider} ${name}：${errors.slice(0, 2).join('；')}` : `⚠️ ${provider} ${name}：没捕获到`));
  const notes: string[] = [];
  if (r.error && /sign-up step/i.test(r.error)) notes.push('_停在注册这一步（没有 TEST_EMAIL，没人点 magic link），注册之后的事件这次没测_');
  else if (r.error) notes.push(`_流程没走完：${r.error.slice(0, 200)}_`);
  if (!bad.length && !r.error) return `${head}\n✅ ${s.pass} 个事件都对`;
  return [head, ...bad, ...notes].join('\n');
}
