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
