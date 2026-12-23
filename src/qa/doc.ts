import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseQaDoc } from './cases.js';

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

/** `## QA cases` 这一节里指向 docs/qa-cases/*.md 的第一个链接（相对 release 文档解析）；只认工作区 docs/qa-cases/ 里的文件 */
function linkedQaFile(workspaceDir: string, releasePath: string, md: string): string | undefined {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => /^##\s+QA cases\s*$/i.test(l.trim()));
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
  const href = /\]\(([^)\s#]*qa-cases\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/.exec(section)?.[1];
  if (!href) return undefined;
  const qaDir = resolve(workspaceDir, 'docs', 'qa-cases');
  const target = resolve(dirname(releasePath), href);
  const rel = relative(qaDir, target);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return undefined;
  return target;
}

/**
 * 这个 release 的 QA 用例在哪份文件里（解析和回填 Result 都用它）：
 * - release 文档自己的 `## QA cases` 表能解析出用例 → 就用 release 文档（原来的行为）
 * - 解析不出用例、但这一节链接到了 docs/qa-cases/<name>.md → 改用那份文件
 */
export async function findQaDoc(workspaceDir: string, key: string): Promise<{ path: string; md: string } | undefined> {
  const doc = await findReleaseDoc(workspaceDir, key);
  if (!doc) return undefined;
  if (parseQaDoc(doc.md).cases.length) return doc;
  const linked = linkedQaFile(workspaceDir, doc.path, doc.md);
  if (!linked) return doc;
  const md = await readFile(linked, 'utf8').catch(() => undefined);
  return md === undefined ? doc : { path: linked, md };
}
