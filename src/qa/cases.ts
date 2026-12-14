/** release 文档里的 QA 用例表：解析、展开成要跑的页面、回填 Result 列（只改这一列） */

export const STG = 'https://staging.careertakes.ai';

export type Check =
  | { kind: 'manual' }
  | { kind: 'page'; path: string; texts: string[] }
  | { kind: 'event'; path: string; event: string; params: { name: string; value?: string }[] };

export interface QaCase {
  id: string;
  ticket: string;
  title: string;
  steps: string;
  expected: string;
  /** 大促阶段（?promo_stage=）；空 = 和大促无关 */
  stages: (1 | 2 | 3 | 4)[];
  devices: ('desktop' | 'phone')[];
  check: Check;
  result: string;
}

export interface QaRun {
  caseId: string;
  url: string;
  stage?: number;
  device: 'desktop' | 'phone';
  width: number;
  check: Exclude<Check, { kind: 'manual' }>;
}

const COLUMNS = ['id', 'ticket', 'case', 'steps', 'expected', 'stage', 'device', 'check', 'result'] as const;

/** 按没转义的 | 切开一行表格，保留原始片段（回填时原样拼回去） */
function rawCells(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '\\' && line[i + 1] === '|') {
      cur += '\\|';
      i++;
    } else if (c === '|') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const unescape = (s: string) => s.trim().replace(/\\\|/g, '|');
const escape = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const isTableLine = (l: string) => l.trim().startsWith('|');
const isDivider = (l: string) => /^\s*\|?\s*:?-{2,}/.test(l);

/** 找到 `## QA cases` 下的第一张表：表头行号、列号、数据行号 */
function locateTable(lines: string[]): { header: Record<string, number>; rows: number[] } | undefined {
  const start = lines.findIndex((l) => /^##\s+QA cases\s*$/i.test(l.trim()));
  if (start < 0) return undefined;
  let i = start + 1;
  while (i < lines.length && !isTableLine(lines[i]!)) {
    if (/^#{1,2}\s/.test(lines[i]!)) return undefined;
    i++;
  }
  if (i >= lines.length) return undefined;
  const cells = rawCells(lines[i]!).map((c) => unescape(c).toLowerCase());
  const header: Record<string, number> = {};
  cells.forEach((c, idx) => {
    if ((COLUMNS as readonly string[]).includes(c)) header[c] = idx;
  });
  const rows: number[] = [];
  for (let j = i + 1; j < lines.length && isTableLine(lines[j]!); j++) if (!isDivider(lines[j]!)) rows.push(j);
  return { header, rows };
}

/** Check 列：auto:page <path> "文字"… / auto:event <path> <事件> [参数[=值]]… / manual */
function parseCheck(raw: string): Check | string {
  const tokens = [...raw.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => ({ quoted: m[1] !== undefined, text: m[1] ?? m[2]! }));
  const kind = tokens[0]?.text.toLowerCase();
  if (kind === 'manual') return { kind: 'manual' };
  const path = tokens[1]?.text;
  if (!path?.startsWith('/')) return `Check 要写成 auto:page /路径 "文字" 或 auto:event /路径 事件名 或 manual`;
  if (kind === 'auto:page') {
    const texts = tokens.slice(2).filter((t) => t.quoted).map((t) => t.text);
    return texts.length ? { kind: 'page', path, texts } : 'auto:page 至少要一段引号里的文字';
  }
  if (kind === 'auto:event') {
    const event = tokens[2]?.text;
    if (!event) return 'auto:event 要写事件名';
    const params = tokens.slice(3).map((t) => {
      const eq = t.text.indexOf('=');
      return eq > 0 ? { name: t.text.slice(0, eq), value: t.text.slice(eq + 1) } : { name: t.text };
    });
    return { kind: 'event', path, event, params };
  }
  return `不认识的 Check：${tokens[0]?.text ?? '（空）'}`;
}

export function parseQaDoc(md: string): { release?: string; cases: QaCase[]; errors: string[] } {
  const release = /^Release:\s*([A-Z][A-Z0-9]+-\d+)\s*$/m.exec(md)?.[1];
  const lines = md.split('\n');
  const t = locateTable(lines);
  const out: { release?: string; cases: QaCase[]; errors: string[] } = { ...(release ? { release } : {}), cases: [], errors: [] };
  if (!t) return out;
  const missingCols = COLUMNS.filter((c) => t.header[c] === undefined);
  if (missingCols.length) {
    out.errors.push(`QA cases 表缺少列：${missingCols.join(', ')}`);
    return out;
  }
  for (const n of t.rows) {
    const cells = rawCells(lines[n]!).map(unescape);
    const get = (c: (typeof COLUMNS)[number]) => cells[t.header[c]!] ?? '';
    const id = get('id');
    if (!id) continue;
    const problems: string[] = [];
    const stageCell = get('stage');
    const stages = stageCell === '-' || !stageCell ? [] : stageCell.split(/[,\s]+/).filter(Boolean).map(Number);
    if (stages.some((s) => ![1, 2, 3, 4].includes(s))) problems.push(`Stage 只能是 1-4 或 -：${stageCell}`);
    const devices = (get('device') || 'desktop').toLowerCase().split(/[,\s]+/).filter(Boolean);
    if (devices.some((x) => x !== 'desktop' && x !== 'phone')) problems.push(`Device 只能是 desktop / phone：${get('device')}`);
    const check = parseCheck(get('check'));
    if (typeof check === 'string') problems.push(check);
    if (problems.length) {
      out.errors.push(`${id}：${problems.join('；')}`);
      continue;
    }
    out.cases.push({
      id,
      ticket: get('ticket'),
      title: get('case'),
      steps: get('steps'),
      expected: get('expected'),
      stages: stages as QaCase['stages'],
      devices: devices as QaCase['devices'],
      check: check as Check,
      result: get('result'),
    });
  }
  return out;
}

/** 一条用例要打开的页面：每个阶段 × 设备一次；手动用例不跑 */
export function expandRuns(c: QaCase): QaRun[] {
  if (c.check.kind === 'manual') return [];
  const check = c.check;
  const stages: (number | undefined)[] = c.stages.length ? c.stages : [undefined];
  return stages.flatMap((stage) =>
    c.devices.map((device) => ({
      caseId: c.id,
      url: `${STG}${check.path}${stage ? `${check.path.includes('?') ? '&' : '?'}promo_stage=${stage}` : ''}`,
      ...(stage ? { stage } : {}),
      device,
      width: device === 'phone' ? 390 : 1440,
      check,
    })),
  );
}

/** 只替换这些 ID 那一行的 Result 格子；其它行、其它列原样不动。找不到的 ID 返回在 missing 里 */
export function writeResults(md: string, results: Record<string, string>): { md: string; missing: string[] } {
  const lines = md.split('\n');
  const t = locateTable(lines);
  if (!t || t.header.id === undefined || t.header.result === undefined) return { md, missing: Object.keys(results) };
  const done = new Set<string>();
  for (const n of t.rows) {
    const cells = rawCells(lines[n]!);
    const id = unescape(cells[t.header.id] ?? '');
    if (!(id in results)) continue;
    while (cells.length <= t.header.result + 1) cells.push('');
    cells[t.header.result] = ` ${escape(results[id]!)} `;
    lines[n] = cells.join('|');
    done.add(id);
  }
  return { md: lines.join('\n'), missing: Object.keys(results).filter((id) => !done.has(id)) };
}

export interface QaProgress {
  autoPass: number;
  auto: number;
  manualPass: number;
  manual: number;
  /** 结果是 ❌ 或还没跑的用例 */
  failed: string[];
  /** 这些子单一条用例都没有 */
  without: string[];
}

/** 通过率（看板、上线检查用）；tickets = release 的子单号 */
export function qaProgress(cases: QaCase[], tickets: string[]): QaProgress {
  const auto = cases.filter((c) => c.check.kind !== 'manual');
  const manual = cases.filter((c) => c.check.kind === 'manual');
  const ok = (c: QaCase) => c.result.startsWith('✅');
  const covered = new Set(cases.map((c) => c.ticket));
  return {
    autoPass: auto.filter(ok).length,
    auto: auto.length,
    manualPass: manual.filter(ok).length,
    manual: manual.length,
    failed: cases.filter((c) => c.result.startsWith('❌')).map((c) => c.id),
    without: tickets.filter((t) => !covered.has(t)),
  };
}

/** 「已上 STG，请验证」评论里这张单的用例（英文，第一个组合的直达链接） */
export function casesForComment(cases: QaCase[]): string {
  if (!cases.length) return '';
  const line = (c: QaCase) => {
    const where = [c.stages.length ? `stage ${c.stages.join(',')}` : '', c.devices.join(',')].filter(Boolean).join(' · ');
    const link = c.check.kind !== 'manual' ? expandRuns(c)[0]?.url : undefined;
    return `- ${c.id} ${c.title} — Expected: ${c.expected} (${where})${link ? ` ${link}` : ''}`;
  };
  return ['Test cases:', ...cases.map(line)].join('\n');
}
