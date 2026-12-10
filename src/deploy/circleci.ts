import { z } from 'zod';
import { runAgent } from '../agent/loop.js';
import type { LlmClient, ToolSpec, Usage } from '../llm/types.js';
/** CircleCI 失败日志：job 链接 → v1.1 API 的步骤 → 失败步骤的输出（需要 CIRCLECI_TOKEN） */

export type FetchJson = (url: string, headers?: Record<string, string>) => Promise<unknown>;

const JOB_RE = /^https:\/\/(?:app\.)?circleci\.com\/(?:gh|pipelines\/github)\/([\w.-]+)\/([\w.-]+)\/(?:\d+\/workflows\/[\w-]+\/jobs\/)?(\d+)/;
const MAX_LOG = 6_000;

export async function circleciLog(fetchJson: FetchJson, token: string | undefined, jobUrl: string): Promise<string | undefined> {
  const m = JOB_RE.exec(jobUrl);
  if (!token || !m) return undefined;
  const [, org, repo, num] = m;
  const job = (await fetchJson(`https://circleci.com/api/v1.1/project/github/${org}/${repo}/${num}`, { 'Circle-Token': token })) as {
    steps?: { name: string; actions: { status: string; output_url?: string }[] }[];
  };
  const step = job.steps?.find((s) => s.actions.some((a) => a.status === 'failed' || a.status === 'timedout'));
  const action = step?.actions.find((a) => (a.status === 'failed' || a.status === 'timedout') && a.output_url);
  if (!step || !action?.output_url) return undefined;
  // output_url 是预签名的链接：不要带 token
  const out = (await fetchJson(action.output_url)) as { message?: string }[];
  const text = out.map((o) => o.message ?? '').join('');
  return `[${step.name}]\n${text.length > MAX_LOG ? `…${text.slice(-MAX_LOG)}` : text}`;
}

const EXPLAIN_TOOL: ToolSpec = {
  name: 'submit_explanation',
  description: '提交对部署失败的解释',
  inputSchema: {
    type: 'object',
    properties: {
      cause: { type: 'string', description: '中文一两句：哪一步、为什么失败（引用日志里的关键一行）' },
      next_step: { type: 'string', description: '中文一句：建议怎么处理（重试 / 改哪里 / 找谁）' },
    },
    required: ['cause', 'next_step'],
  },
};

/** 让分析模型读 CircleCI 日志，用中文说清失败原因和下一步（不给工具） */
export async function explainDeployFailure(o: { llm: LlmClient; model: string; repo: string; env: string; reason: string; log: string; onUsage?: (u: Usage) => void }): Promise<string> {
  const r = await runAgent({
    llm: o.llm,
    model: o.model,
    system: '你在看一次 CircleCI 部署失败的日志。只根据日志判断，不确定就说不确定。',
    prompt: `仓库：${o.repo}\n环境：${o.env}\n现象：${o.reason}\n\n## 失败步骤的日志（结尾部分）\n\`\`\`\n${o.log}\n\`\`\``,
    tools: [],
    finish: { spec: EXPLAIN_TOOL, parse: (x) => z.object({ cause: z.string().min(1), next_step: z.string().min(1) }).parse(x) },
    limits: { maxTurns: 2, maxInputTokens: 40_000, maxTokensPerTurn: 800 },
    onUsage: o.onUsage,
  });
  return `${r.output.cause} 建议：${r.output.next_step}`;
}
