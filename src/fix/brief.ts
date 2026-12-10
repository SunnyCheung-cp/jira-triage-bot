import type { TriageSummary } from '../types.js';

/** 交接简报：你自己修时用。只整理已有的分析结果，不调模型 */

export interface BriefOptions {
  /** 仓库目录名 → GitHub 的 owner/repo；不认识的仓库返回 undefined */
  repoSlug: (repo: string) => string | undefined;
  /** 仓库的修复基础分支（链接指向这个分支上的文件） */
  base: (repo: string) => string;
  /** 简报保存的位置（写进 Claude Code 开头里） */
  briefPath: string;
}

type Format = 'slack' | 'markdown';

const CODE_RE = /`?((?:[\w.@-]+\/)*[\w.@-]+\.(?:tsx?|jsx?|mjs|cjs|scss|css|json|html|md)):(\d+)(?:-(\d+))?`?/g;
/** 单仓库时，不带仓库名的路径从这些目录开头才当成仓库里的路径 */
const BARE_ROOTS = /^(src|app|pages|public|components|lib|styles|scripts)\//;

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 把 `仓库/路径:行`（单仓库时也认 `路径:行`、`文件名:行`）换成 GitHub 链接 */
export function linkifyCode(text: string, repos: string[], o: Pick<BriefOptions, 'repoSlug' | 'base'>, format: Format): string {
  return text.replace(CODE_RE, (whole, path: string, from: string, to?: string) => {
    const label = `${path}:${from}${to ? `-${to}` : ''}`;
    const [first, ...rest] = path.split('/');
    let repo: string | undefined;
    let file = path;
    if (rest.length && o.repoSlug(first!)) {
      repo = first;
      file = rest.join('/');
    } else if (repos.length === 1 && (!path.includes('/') || BARE_ROOTS.test(path))) {
      repo = repos[0];
    }
    const slug = repo && o.repoSlug(repo);
    if (!slug) return whole;
    const url = file.includes('/')
      ? `https://github.com/${slug}/blob/${o.base(repo!)}/${file}#L${from}${to ? `-L${to}` : ''}`
      : `https://github.com/${slug}/search?q=${encodeURIComponent(file)}`;
    return format === 'slack' ? `<${url}|${label}>` : `[${label}](${url})`;
  });
}

export function buildBrief(t: TriageSummary & { reportFile?: string }, o: BriefOptions): { slack: string; markdown: string } {
  const options = t.fixOptions ?? [];
  const best = options.find((x) => x.recommended) ?? options[0];
  const others = options.filter((x) => x !== best);
  const files = [...new Set(options.flatMap((x) => x.files))];
  const warn = [
    ...(t.affectedRepos.length > 1 ? [`⚠️ 跨仓库：${t.affectedRepos.join('、')} 都要改`] : []),
    ...(t.sensitive ? ['⚠️ 碰到付费墙 / 登录 / 埋点 / 共享配置：对照团队的 /review 清单再检查一遍'] : []),
  ];
  // 你会把这行粘进终端：模型写的标题、路径都可能带 shell 字符，整行用单引号包住，并去掉能跑出引号的字符
  const shellSafe = (x: string) => x.replace(/['`$"\\]/g, '');
  const claude = `claude '${shellSafe(`/ticket ${t.issueKey} 机器人已经分析过：报告 ${t.reportFile ?? '（无）'}，简报 ${o.briefPath}。直接从方案开始${best ? `，推荐「${best.title}」` : ''}。`)}'`;

  const render = (f: Format) => {
    const esc = f === 'slack' ? escapeText : (s: string) => s;
    const link = (s: string) => linkifyCode(esc(s), t.affectedRepos, o, f);
    const h = (s: string) => (f === 'slack' ? `*${s}*` : `**${s}**`);
    const lines = [
      f === 'slack' ? `📝 *${t.issueKey} 交接简报* ${escapeText(t.title)}` : `# ${t.issueKey} 交接简报\n\n${t.title}`,
      `${h('原因')}（置信度${t.confidence}）：${link(t.rootCause.replace(/\n_置信度：.*_$/, ''))}`,
      `${h('推荐改法')}：${best ? `${link(best.title)} — ${link(best.approach)}` : link(t.fixPlan)}`,
      ...(others.length ? [`${h('备选')}：`, ...others.map((x) => `• ${link(x.title)} — ${link(x.approach)}（${link(x.tradeoffs)}）`)] : []),
      ...(files.length ? [`${h('要改的文件')}：`, ...files.map((x) => `• ${link(x)}`)] : []),
      `${h('影响')}：${link(t.impact)}`,
      ...(t.openQuestions.length ? [`${h('待确认')}：`, ...t.openQuestions.map((q) => `• ${esc(q)}`)] : []),
      ...warn,
      `${h('用 Claude Code 接着做')}：`,
      f === 'slack' ? `\`\`\`${claude}\`\`\`` : `\`\`\`\n${claude}\n\`\`\``,
      `${h('修完以后')}：推 \`fix/${t.issueKey}-…\` 分支并开 PR，机器人会接着跟进合并、上 STG 通知 QA。`,
      ...(t.reportFile ? [`完整报告：\`${t.reportFile}\``] : []),
    ];
    return lines.join(f === 'slack' ? '\n' : '\n\n');
  };
  return { slack: render('slack'), markdown: `${render('markdown')}\n` };
}
