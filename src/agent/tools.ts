import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat, lstat } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ToolSpec } from '../llm/types.js';

const execFileP = promisify(execFile);

/** 工具执行失败时抛这个，循环会把 message 作为错误结果回给模型 */
export class ToolError extends Error {}

export interface Tool {
  spec: ToolSpec;
  run(input: Record<string, unknown>): Promise<string>;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', '.turbo', '.cache', 'test-results']);
/** 不允许读的文件：环境变量、私钥、证书 */
const SECRET_FILE = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)(\.pub)?|\.npmrc|\.netrc)$/i;
/** 检查配置、会被 git hook / 检查 / 部署执行的文件：模型不能改，否则可以关掉检查或在本机 / CI 执行代码 */
const PROTECTED_FILE = /^(eslint\.config\..*|\.eslintrc.*|tsconfig.*\.json|package\.json|lint-staged\.config\..*|\.lintstagedrc.*|netlify\.toml)$/i;
/** git hook、CI / 部署配置所在目录（CI 带密钥上下文，会在 push 后直接执行） */
const PROTECTED_DIRS = new Set(['.husky', '.circleci', '.github']);
const FORBIDDEN_DIRS = new Set(['.git', 'node_modules']);
const LOCK_FILE = /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;

/**
 * 写入 / 提交共用的路径规则（纯函数，只看路径文本，不区分大小写）。
 * relPath 相对仓库或工作区根目录；返回拒绝原因，允许时返回 undefined。
 * resolveForWrite 对 lexical 路径和 realpath 各查一次；pipeline 在「提交」前对每个改动文件再查一次。
 */
export function isProtectedPath(relPath: string): string | undefined {
  const segments = relPath.split(/[\\/]+/).filter((seg) => seg && seg !== '.');
  for (const seg of segments) {
    if (FORBIDDEN_DIRS.has(seg.toLowerCase())) return `路径不能包含 ${seg}`;
    // 以 - 开头的名字会被 eslint 等命令当成参数
    if (seg.startsWith('-')) return `路径段不能以 - 开头：${seg}`;
  }
  const name = segments.at(-1) ?? '';
  if (PROTECTED_FILE.test(name)) return `不允许修改检查 / 构建 / 部署配置 ${name}`;
  const dir = segments.find((seg) => PROTECTED_DIRS.has(seg.toLowerCase()));
  if (dir) return `不允许修改 ${dir} 下的 git hook / CI 配置：${name}`;
  if (SECRET_FILE.test(name)) return `出于安全考虑不能写入 ${name}`;
  if (LOCK_FILE.test(name)) return `不允许修改锁文件 ${name}`;
  return undefined;
}

const guard = (relPath: string) => {
  const reason = isProtectedPath(relPath);
  if (reason) throw new ToolError(reason);
};
const MAX_OUTPUT_CHARS = 24_000;
const MAX_READ_LINES = 400;

const clipOutput = (s: string) =>
  s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n…（输出过长已截断，请缩小范围）` : s;

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`参数 ${name} 必须是非空字符串`);
  return v;
};
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const optInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);

/**
 * 所有工具共用的工作区边界：路径必须落在 root 里（含符号链接解析），并且不能是密钥文件。
 */
export class Workspace {
  private rootReal?: string;

  constructor(readonly root: string) {}

  private async realRoot(): Promise<string> {
    this.rootReal ??= await realpath(this.root);
    return this.rootReal;
  }

  /** 把模型给的路径（相对 root 或绝对）解析成安全的绝对路径 */
  async resolve(p: string | undefined): Promise<string> {
    const root = await this.realRoot();
    const abs = resolve(root, p && p !== '.' ? p : '');
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      throw new ToolError(`路径不存在：${p}`);
    }
    if (real !== root && !real.startsWith(root + sep)) throw new ToolError(`路径超出工作区：${p}`);
    if (SECRET_FILE.test(basename(real))) throw new ToolError(`出于安全考虑不能读取 ${basename(real)}`);
    return real;
  }

  async rel(abs: string): Promise<string> {
    return relative(await this.realRoot(), abs) || '.';
  }

  /** 写文件前的路径检查：父目录必须存在且在 root 内；拒绝 .git/node_modules/锁文件/secret/符号链接 */
  async resolveForWrite(p: string | undefined): Promise<string> {
    const root = await this.realRoot();
    const abs = resolve(root, p && p !== '.' ? p : '');

    // 首先检查路径是否在工作区内（lexical check，防止绝对路径逃逸）
    if (!abs.startsWith(root + sep) && abs !== root) {
      throw new ToolError(`路径超出工作区：${p}`);
    }

    // 路径规则（lexical）：.git / node_modules / 以 - 开头的段 / 受保护配置 / 密钥 / 锁文件
    const name = basename(abs);
    guard(relative(root, abs));

    // 检查父目录的 realpath（先检查它指向哪里）
    const parent = resolve(abs, '..');
    let parentReal: string;
    try {
      parentReal = await realpath(parent);
    } catch {
      throw new ToolError(`父目录不存在`);
    }

    // 检查父目录是否在工作区内
    if (parentReal !== root && !parentReal.startsWith(root + sep)) {
      throw new ToolError(`路径超出工作区：${p}`);
    }

    // 检查父目录本身是否是符号链接（在确认它指向工作区内之后）
    let parentStat;
    try {
      parentStat = await lstat(parent);
    } catch {
      throw new ToolError(`父目录不存在`);
    }

    if (parentStat.isSymbolicLink()) {
      throw new ToolError(`不允许写入符号链接`);
    }

    // 父目录的真实路径 + 文件名再查一次（防止符号链接目录绕过）
    guard(join(relative(root, parentReal), name));

    // 检查最终文件：拒绝符号链接（包括悬空符号链接）
    let fileStat;
    try {
      fileStat = await lstat(abs);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === 'ENOENT') {
        // 文件不存在，这是允许的（即将创建）
        return abs;
      }
      throw err;
    }

    // 如果是符号链接，拒绝
    if (fileStat.isSymbolicLink()) {
      throw new ToolError(`不允许写入符号链接`);
    }

    // 如果是目录，拒绝
    if (fileStat.isDirectory()) {
      throw new ToolError(`目标是目录，不能写入`);
    }

    // 文件存在且不是符号链接，检查其 realpath
    let fileReal: string;
    try {
      fileReal = await realpath(abs);
    } catch (err) {
      const e = err as { code?: string };
      throw new ToolError(`路径解析失败：${p}`);
    }

    if (fileReal !== root && !fileReal.startsWith(root + sep)) {
      throw new ToolError(`路径超出工作区：${p}`);
    }

    // 真实路径再查一次（防止通过符号链接指向禁止文件）
    guard(relative(root, fileReal));

    return abs;
  }
}

export function readOnlyTools(ws: Workspace): Tool[] {
  const listDir: Tool = {
    spec: {
      name: 'list_dir',
      description: '列出目录内容（目录以 / 结尾）。会跳过 node_modules、.git、dist 等。路径相对工作区根目录。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '目录路径，默认工作区根目录' } },
      },
    },
    async run(input) {
      const dir = await ws.resolve(optStr(input.path));
      if (!(await stat(dir)).isDirectory()) throw new ToolError('不是目录');
      const entries = await readdir(dir, { withFileTypes: true });
      const lines = entries
        .filter((e) => !SKIP_DIRS.has(e.name) && e.name !== '.DS_Store')
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 500)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return lines.join('\n') || '（空目录）';
    },
  };

  const readFileTool: Tool = {
    spec: {
      name: 'read_file',
      description: `读取文本文件，返回带行号的内容。一次最多 ${MAX_READ_LINES} 行，大文件请用 start_line/end_line 分段读。`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
        },
        required: ['path'],
      },
    },
    async run(input) {
      const file = await ws.resolve(str(input.path, 'path'));
      const info = await stat(file);
      if (!info.isFile()) throw new ToolError('不是文件');
      if (info.size > 2_000_000) throw new ToolError('文件太大（>2MB），请用 grep 定位');
      const all = (await readFile(file, 'utf8')).split('\n');
      const start = Math.max(1, optInt(input.start_line) ?? 1);
      const end = Math.min(all.length, optInt(input.end_line) ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
      const body = all
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(5)}  ${l}`)
        .join('\n');
      const tail = end < all.length ? `\n…（共 ${all.length} 行，已显示 ${start}-${end}）` : '';
      return clipOutput(`${await ws.rel(file)}\n${body}${tail}`);
    },
  };

  const grep: Tool = {
    spec: {
      name: 'grep',
      description:
        '在工作区里按正则（扩展正则 ERE）搜索文件内容，返回 文件:行号:内容。适合找路由、文案、组件名、函数调用。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '扩展正则' },
          path: { type: 'string', description: '搜索目录或文件，默认整个工作区；建议限定到某个仓库的 src' },
          include: { type: 'string', description: '文件名通配，如 *.tsx' },
          ignore_case: { type: 'boolean' },
          max_results: { type: 'integer', minimum: 1, maximum: 300 },
        },
        required: ['pattern'],
      },
    },
    async run(input) {
      const pattern = str(input.pattern, 'pattern');
      const target = await ws.resolve(optStr(input.path));
      const max = Math.min(optInt(input.max_results) ?? 100, 300);
      const args = ['-rnIE', '--color=never'];
      if (input.ignore_case === true) args.push('-i');
      for (const d of SKIP_DIRS) args.push(`--exclude-dir=${d}`);
      args.push('--exclude=.env*', '--exclude=*.min.js', '--exclude=*.map', '--exclude=package-lock.json');
      const include = optStr(input.include);
      if (include) args.push(`--include=${include}`);
      args.push('-e', pattern, target);

      let out = '';
      try {
        // execFile 不经过 shell，pattern 不会被当成命令
        ({ stdout: out } = await execFileP('grep', args, { maxBuffer: 20 * 1024 * 1024, timeout: 30_000 }));
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        if (e.code === 1) return '没有匹配';
        if (e.stdout) out = e.stdout;
        else throw new ToolError(`grep 失败：${e.stderr ?? String(err)}`);
      }
      const root = await ws.rel(target);
      const prefix = target.endsWith(sep) ? target : target + sep;
      const lines = out
        .split('\n')
        .filter(Boolean)
        .map((l) => (l.startsWith(prefix) ? join(root === '.' ? '' : root, l.slice(prefix.length)) : l));
      const shown = lines.slice(0, max).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
      const more = lines.length > max ? `\n…共 ${lines.length} 条，只显示前 ${max} 条，请缩小范围` : '';
      return clipOutput(shown.join('\n') + more);
    },
  };

  const findFiles: Tool = {
    spec: {
      name: 'find_files',
      description: '按文件名通配查找文件（* 和 ?，只匹配文件名不含目录），如 *Paywall*.tsx。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, path: { type: 'string' } },
        required: ['name'],
      },
    },
    async run(input) {
      const name = str(input.name, 'name');
      const re = new RegExp(
        `^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
        'i',
      );
      const start = await ws.resolve(optStr(input.path));
      const found: string[] = [];
      const walk = async (dir: string, depth: number) => {
        if (found.length >= 200 || depth > 12) return;
        for (const e of await readdir(dir, { withFileTypes: true })) {
          if (SKIP_DIRS.has(e.name)) continue;
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p, depth + 1);
          else if (re.test(e.name) && !SECRET_FILE.test(e.name)) found.push(await ws.rel(p));
          if (found.length >= 200) return;
        }
      };
      await walk(start, 0);
      return found.join('\n') || '没有找到';
    },
  };

  const GIT_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'blame', 'branch']);
  /** 会写文件、执行外部程序或改配置的参数 */
  const GIT_FORBIDDEN_ARG = /^(-c$|--output|-o$|--ext-diff|--exec|--upload-pack|--config|--git-dir|--work-tree|-C$|--delete|-[dDmM]$|--move|--copy|--set-upstream|--edit-description)/;

  const git: Tool = {
    spec: {
      name: 'git',
      description:
        '在某个仓库里执行只读 git 命令：status / log / diff / show / blame / branch（只能列出）。例如 {"repo":"pathfinder-web","args":["log","--oneline","-20","--","src/pages/Paywall"]}',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '仓库目录（相对工作区），如 pathfinder-web' },
          args: { type: 'array', items: { type: 'string' } },
        },
        required: ['repo', 'args'],
      },
    },
    async run(input) {
      const repo = await ws.resolve(str(input.repo, 'repo'));
      const args = Array.isArray(input.args) ? input.args.map(String) : [];
      const sub = args[0];
      if (!sub || !GIT_SUBCOMMANDS.has(sub)) throw new ToolError(`只允许 git ${[...GIT_SUBCOMMANDS].join(' / ')}`);
      const bad = args.find((a) => GIT_FORBIDDEN_ARG.test(a));
      if (bad) throw new ToolError(`不允许的 git 参数：${bad}`);
      if (sub === 'branch' && args.slice(1).some((a) => !a.startsWith('-'))) {
        throw new ToolError('git branch 只能用来列出分支，不能创建/修改');
      }
      try {
        const { stdout } = await execFileP('git', ['-C', repo, '--no-pager', ...args], {
          maxBuffer: 20 * 1024 * 1024,
          timeout: 30_000,
          env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
        });
        return clipOutput(stdout || '（无输出）');
      } catch (err) {
        const e = err as { stderr?: string };
        throw new ToolError(`git 失败：${(e.stderr ?? String(err)).slice(0, 500)}`);
      }
    },
  };

  return [listDir, readFileTool, grep, findFiles, git];
}
