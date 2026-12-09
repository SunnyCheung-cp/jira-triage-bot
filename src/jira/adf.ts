import type { AdfNode } from './types.js';

const BLOCK_TYPES = new Set(['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'tableRow', 'rule']);

/** 把 Atlassian Document Format 转成纯文本（够给 AI 和 Slack 预览用即可） */
export function adfToText(node: AdfNode | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;

  const parts: string[] = [];
  const walk = (n: AdfNode) => {
    switch (n.type) {
      case 'text':
        parts.push(n.text ?? '');
        return;
      case 'hardBreak':
        parts.push('\n');
        return;
      case 'mention':
        parts.push(String(n.attrs?.text ?? '@someone'));
        return;
      case 'emoji':
        parts.push(String(n.attrs?.text ?? n.attrs?.shortName ?? ''));
        return;
      case 'inlineCard':
      case 'blockCard':
        parts.push(String(n.attrs?.url ?? ''));
        return;
      case 'mediaSingle':
      case 'mediaGroup':
        parts.push('[附件]');
        return;
    }
    if (n.type === 'listItem') parts.push('• ');
    n.content?.forEach(walk);
    if (BLOCK_TYPES.has(n.type)) parts.push('\n');
  };
  walk(node);

  return parts
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function preview(text: string, max = 120): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** 行内 **粗体** 和 `代码` 转成 ADF 的 strong / code 标记 */
function marks(line: string): AdfNode[] {
  return line
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/)
    .filter(Boolean)
    .map((part) => {
      const bold = /^\*\*([^*]+)\*\*$/.exec(part);
      if (bold) return { type: 'text', text: bold[1]!, marks: [{ type: 'strong' }] } as AdfNode;
      const code = /^`([^`]+)`$/.exec(part);
      if (code) return { type: 'text', text: code[1]!, marks: [{ type: 'code' }] } as AdfNode;
      return { type: 'text', text: part };
    });
}

const inline = (lines: string[]): AdfNode[] =>
  lines.flatMap((l, i) => [...(i > 0 ? [{ type: 'hardBreak' }] : []), ...(l ? marks(l) : [])]);

/** 轻量 Markdown → ADF：`## 标题`、`- ` 列表、空行分段，够发 Jira 评论用 */
export function textToAdf(text: string): AdfNode {
  const content: AdfNode[] = [];
  let para: string[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (para.length) content.push({ type: 'paragraph', content: inline(para) });
    if (bullets.length) {
      content.push({
        type: 'bulletList',
        content: bullets.map((b) => ({ type: 'listItem', content: [{ type: 'paragraph', content: inline([b]) }] })),
      });
    }
    para = [];
    bullets = [];
  };

  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    // `## 标题` 或单独一行的 `**标题**`（jira-reply skill 用的写法）
    const heading = /^#{1,6}\s+(.*)$/.exec(line) ?? /^\*\*([^*]+)\*\*$/.exec(line.trim());
    const bullet = /^\s*[-•*]\s+(.*)$/.exec(line);
    if (!line.trim()) {
      flush();
    } else if (heading) {
      flush();
      content.push({ type: 'heading', attrs: { level: 3 }, content: inline([heading[1]!]) });
    } else if (bullet) {
      if (para.length) flush();
      bullets.push(bullet[1]!);
    } else {
      if (bullets.length) flush();
      para.push(line);
    }
  }
  flush();
  // ADF：version 在顶层，doc 节点没有 attrs（放进 attrs 会被 Jira 以 INVALID_INPUT 拒绝）
  return { version: 1, type: 'doc', content };
}

/** ADF 里被 @ 的账号 id（mention 节点的 attrs.id） */
export function adfMentions(node: AdfNode | string | null | undefined): string[] {
  if (!node || typeof node === 'string') return [];
  const ids: string[] = [];
  const walk = (n: AdfNode) => {
    if (n.type === 'mention' && typeof n.attrs?.id === 'string') ids.push(n.attrs.id);
    n.content?.forEach(walk);
  };
  walk(node);
  return ids;
}
