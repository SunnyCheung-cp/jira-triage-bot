import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 工作区 docs/releases/ 下（含子目录）开头写着 `Release: <key>` 的那份 release 文档 */
export async function findReleaseDoc(workspaceDir: string, key: string): Promise<{ path: string; md: string } | undefined> {
  const dir = join(workspaceDir, 'docs', 'releases');
  const files = (await readdir(dir, { recursive: true }).catch(() => [] as string[])).filter((f) => f.endsWith('.md')).sort();
  const want = new RegExp(`^Release:\\s*${key}\\s*$`, 'm');
  for (const f of files) {
    const path = join(dir, f);
    const md = await readFile(path, 'utf8').catch(() => '');
    if (want.test(md)) return { path, md };
  }
  return undefined;
}
