import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number }
) => Promise<ExecResult>;

/**
 * 执行外部命令，不经过 shell，超时或非 0 退出码不抛错而是返回结果
 */
export const realExec: Exec = async (cmd, args, opts) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs,
      maxBuffer: 50 * 1024 * 1024, // 50MB
      env: {
        ...process.env,
        CI: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return { code: 0, stdout, stderr, timedOut: false };
  } catch (err: any) {
    // 命令不存在
    if (err.code === 'ENOENT') {
      return {
        code: 127,
        stdout: '',
        stderr: err.message || 'command not found',
        timedOut: false,
      };
    }

    // 超时
    if (err.killed && err.signal === 'SIGTERM') {
      return {
        code: err.code ?? 1,
        stdout: err.stdout || '',
        stderr: err.stderr || '',
        timedOut: true,
      };
    }

    // 非 0 退出码
    return {
      code: err.code ?? 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
      timedOut: false,
    };
  }
};
