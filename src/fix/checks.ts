import type { Exec } from './exec.js';
import { REPO_CHECKS } from './repos.js';

/** tsc / eslint 会执行仓库里的代码（配置、插件），只给它们跑起来必需的环境变量，不带任何 token */
export const CHECK_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG'];

function checkEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of CHECK_ENV_KEYS) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}

/**
 * 解析 TypeScript 编译器输出中的错误，按文件计数
 * 匹配格式：src/a.ts(1,2): error TS2322: ...
 */
export function parseTsErrors(output: string): Map<string, number> {
  const errorRegex = /^(\S.*?)\(\d+,\d+\): error TS\d+/gm;
  const byFile = new Map<string, number>();

  let match: RegExpExecArray | null;
  while ((match = errorRegex.exec(output)) !== null) {
    const file = match[1]!; // 正则保证有第一个捕获组
    byFile.set(file, (byFile.get(file) || 0) + 1);
  }

  return byFile;
}

export interface TypecheckBaseline {
  ok: boolean;
  total: number;
  byFile: Map<string, number>;
  error?: string;
}

/**
 * 运行 typecheck，返回基线或错误
 * - code === 0 → total 0
 * - code !== 0 且解析出 ≥1 个错误 → ok: true 带计数
 * - code !== 0 且没解析出错误、或 timedOut、或 127 → ok: false, error
 */
export async function runTypecheck(
  exec: Exec,
  repo: string,
  dir: string
): Promise<TypecheckBaseline> {
  const check = REPO_CHECKS[repo];
  if (!check) {
    return { ok: false, total: 0, byFile: new Map(), error: `仓库 ${repo} 未在检查表里` };
  }

  const result = await exec('npx', check.typecheck, { cwd: dir, timeoutMs: 300_000, env: checkEnv() });

  // 超时
  if (result.timedOut) {
    return { ok: false, total: 0, byFile: new Map(), error: 'typecheck 超时' };
  }

  // 命令不存在
  if (result.code === 127) {
    return { ok: false, total: 0, byFile: new Map(), error: 'typecheck 命令未找到' };
  }

  // 成功
  if (result.code === 0) {
    return { ok: true, total: 0, byFile: new Map() };
  }

  // 有错误，尝试解析
  const output = result.stdout + '\n' + result.stderr;
  const byFile = parseTsErrors(output);
  const total = Array.from(byFile.values()).reduce((sum, count) => sum + count, 0);

  if (total === 0) {
    // code !== 0 但没解析出错误
    return {
      ok: false,
      total: 0,
      byFile: new Map(),
      error: 'typecheck 失败但未解析出错误',
    };
  }

  return { ok: true, total, byFile };
}

const SCRIPT_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

/**
 * 只检查脚本文件
 */
function filterScriptFiles(files: string[]): string[] {
  return files.filter((file) => {
    const ext = file.substring(file.lastIndexOf('.'));
    return SCRIPT_EXTS.has(ext);
  });
}

export interface LintResult {
  ok: boolean;
  errors: string[]; // 格式：file:line message
}

/**
 * 运行 ESLint，只检查脚本文件（.ts/.tsx/.js/.jsx/.mjs/.cjs）
 * - 没有文件直接 ok
 * - 解析 JSON 里 severity === 2 的消息为 `file:line message`
 * - JSON 解析失败 → ok: false，errors 为 stderr 前 500 字
 */
export async function runLint(exec: Exec, dir: string, files: string[]): Promise<LintResult> {
  const scriptFiles = filterScriptFiles(files);
  if (scriptFiles.length === 0) {
    return { ok: true, errors: [] };
  }

  // 文件名来自模型改过的 worktree：一律写成 ./<path>，`--config=x.mjs` 这样的名字就不会被当成 ESLint 参数
  const fileArgs = scriptFiles.map((f) => (f.startsWith('./') || f.startsWith('/') ? f : `./${f}`));
  const result = await exec(
    'npx',
    ['--no-install', 'eslint', '--format', 'json', ...fileArgs],
    { cwd: dir, timeoutMs: 120_000, env: checkEnv() }
  );

  // 解析 JSON
  try {
    const lintResults = JSON.parse(result.stdout) as Array<{
      filePath: string;
      messages: Array<{ line: number; message: string; severity: number }>;
    }>;

    const errors: string[] = [];
    for (const fileResult of lintResults) {
      for (const msg of fileResult.messages) {
        if (msg.severity === 2) {
          errors.push(`${fileResult.filePath}:${msg.line} ${msg.message}`);
        }
      }
    }

    return { ok: errors.length === 0, errors };
  } catch {
    // JSON 解析失败
    const errorMsg = result.stderr.substring(0, 500);
    return { ok: false, errors: [errorMsg] };
  }
}

export interface CheckReport {
  ok: boolean;
  summary: string; // 中文多行
}

/**
 * 比较基线和修改后的 typecheck，以及 lint 结果
 * 不通过条件：
 * - !after.ok
 * - after.total > baseline.total
 * - 任一改动文件 after.byFile.get(f) > (baseline.byFile.get(f) ?? 0)
 * - !lint.ok
 */
export function compareChecks(
  baseline: TypecheckBaseline,
  after: TypecheckBaseline,
  changed: string[],
  lint: LintResult
): CheckReport {
  const issues: string[] = [];

  // after.ok 为 false
  if (!after.ok) {
    issues.push(`typecheck 失败：${after.error || '未知错误'}`);
  }

  // 总错误数增加
  if (after.ok && baseline.ok && after.total > baseline.total) {
    issues.push(`typecheck 错误数增加：基线 ${baseline.total} → 现在 ${after.total}`);
  }

  // 改动文件里新增错误
  if (after.ok && baseline.ok) {
    const filesWithNewErrors: string[] = [];
    for (const file of changed) {
      const beforeCount = baseline.byFile.get(file) || 0;
      const afterCount = after.byFile.get(file) || 0;
      if (afterCount > beforeCount) {
        filesWithNewErrors.push(file);
      }
    }
    if (filesWithNewErrors.length > 0) {
      issues.push(`改动文件新增 typecheck 错误：${filesWithNewErrors.join(', ')}`);
    }
  }

  // ESLint 有错误
  if (!lint.ok) {
    const errorList = lint.errors.slice(0, 20).map((e) => `  - ${e}`).join('\n');
    issues.push(`ESLint 错误：\n${errorList}`);
  }

  if (issues.length === 0) {
    return { ok: true, summary: '检查通过' };
  }

  return { ok: false, summary: issues.join('\n\n') };
}
