import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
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
