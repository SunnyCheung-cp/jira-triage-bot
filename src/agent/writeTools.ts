import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { readOnlyTools, ToolError, Workspace, type Tool } from './tools.js';

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`参数 ${name} 必须是非空字符串`);
  return v;
};

export function fixTools(ws: Workspace, opts: { runChecks: () => Promise<string> }): Tool[] {
  const editFile: Tool = {
    spec: {
      name: 'edit_file',
      description: '替换文件中的文本。old 必须在文件中唯一出现一次。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对工作区）' },
          old: { type: 'string', description: '要替换的文本（必须唯一）' },
          new: { type: 'string', description: '新文本' },
        },
        required: ['path', 'old', 'new'],
      },
    },
    async run(input) {
      const path = str(input.path, 'path');
      const old = str(input.old, 'old');
      const newText = typeof input.new === 'string' ? input.new : '';

      const abs = await ws.resolveForWrite(path);

      let content: string;
      try {
        content = await readFile(abs, 'utf8');
      } catch (err) {
        const e = err as { code?: string };
        if (e.code === 'ENOENT') {
          throw new ToolError(`文件不存在：${await ws.rel(abs)}`);
        }
        throw err;
      }

      const occurrences = content.split(old).length - 1;

      if (occurrences === 0) {
        throw new ToolError('没找到要替换的内容');
      }

      if (occurrences > 1) {
        throw new ToolError(`old 出现了 ${occurrences} 次，请带上更多上下文`);
      }

      // 使用 indexOf + slice 避免 replace 对 $ 的特殊处理
      const idx = content.indexOf(old);
      const updated = content.slice(0, idx) + newText + content.slice(idx + old.length);

      // 使用 O_NOFOLLOW 写入（TOCTOU 保护）
      const flags = constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
      const fh = await open(abs, flags);
      try {
        await fh.writeFile(updated, 'utf8');
      } finally {
        await fh.close();
      }

      return `已修改 ${await ws.rel(abs)}`;
    },
  };

  const writeFileTool: Tool = {
    spec: {
      name: 'write_file',
      description: '创建或覆盖文件（父目录必须存在）',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对工作区）' },
          content: { type: 'string', description: '文件内容' },
        },
        required: ['path', 'content'],
      },
    },
    async run(input) {
      const path = str(input.path, 'path');
      const content = typeof input.content === 'string' ? input.content : '';

      const abs = await ws.resolveForWrite(path);

      // 使用 O_NOFOLLOW | O_CREAT 写入（TOCTOU 保护 + 创建新文件）
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
      let fh;
      try {
        fh = await open(abs, flags, 0o644);
        await fh.writeFile(content, 'utf8');
      } catch (err) {
        const e = err as { code?: string };
        if (e.code === 'EISDIR') {
          throw new ToolError(`目标是目录，不能写入`);
        }
        throw err;
      } finally {
        if (fh) await fh.close();
      }

      // 计算行数：去掉尾部的空行（文件以 \n 结尾是常见的）
      const lines = content.split('\n').filter((l, i, arr) => i < arr.length - 1 || l).length;
      return `已写入 ${await ws.rel(abs)}（${lines} 行）`;
    },
  };

  const runChecksTool: Tool = {
    spec: {
      name: 'run_checks',
      description: '运行类型检查和 ESLint',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    async run() {
      return await opts.runChecks();
    },
  };

  return [...readOnlyTools(ws), editFile, writeFileTool, runChecksTool];
}
