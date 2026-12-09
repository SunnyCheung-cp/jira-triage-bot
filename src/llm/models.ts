import type { ConverseRequest, ConverseResponse, LlmClient } from './types.js';

export type Provider = 'bedrock' | 'deepseek';
/** analysis：分析 / 回复草稿 / 自动驾驶判断 / 对话助手；fix：自动修复（改代码） */
export type ModelRole = 'analysis' | 'fix';

export interface ModelInfo {
  id: string;
  provider: Provider;
  label: string;
  /** 推荐用在哪些用途（都可以手动选，只是提示） */
  recommended: ModelRole[];
  note: string;
}

/** 可以设置的模型（ANALYSIS_MODEL / FIX_MODEL / 私信「模型」指令）；改了这里也要改 docs/models.md */
export const MODELS: ModelInfo[] = [
  { id: 'global.anthropic.claude-sonnet-5-5', provider: 'bedrock', label: 'Claude Sonnet 5.5', recommended: ['analysis'], note: '默认分析模型' },
  { id: 'global.anthropic.claude-opus-5-5', provider: 'bedrock', label: 'Claude Opus 5.5', recommended: ['fix', 'analysis'], note: '默认修复模型，最稳' },
  { id: 'global.anthropic.claude-haiku-4-5', provider: 'bedrock', label: 'Claude Haiku 4.5', recommended: ['analysis'], note: '更便宜、更快' },
  { id: 'deepseek-chat', provider: 'deepseek', label: 'DeepSeek Chat', recommended: ['analysis'], note: '支持工具调用；本机可用' },
];

export const PROVIDER_ENV: Record<Provider, string> = {
  bedrock: 'AWS_BEARER_TOKEN_BEDROCK + AWS_REGION',
  deepseek: 'DEEPSEEK_API_KEY',
};

export function findModel(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id);
}

/** 列表里的按列表；列表外的 Anthropic / DeepSeek ID 也认（例如别的 Bedrock 区域前缀） */
export function providerOf(id: string): Provider | undefined {
  const known = findModel(id)?.provider;
  if (known) return known;
  const lower = id.toLowerCase();
  if (lower.includes('anthropic') || lower.startsWith('claude')) return 'bedrock';
  if (lower.startsWith('deepseek')) return 'deepseek';
  return undefined;
}

/** 按"这个用途当前选的模型"把请求发给对应平台；切换模型立即生效，不用重启 */
export class RoleClient implements LlmClient {
  constructor(
    private readonly currentModel: () => string,
    private readonly clients: Partial<Record<Provider, LlmClient>>,
  ) {}

  converse(req: ConverseRequest): Promise<ConverseResponse> {
    const model = this.currentModel();
    const provider = providerOf(model);
    if (!provider) return Promise.reject(new Error(`不认识的模型：${model}（发「模型」看可选列表）`));
    const client = this.clients[provider];
    if (!client) return Promise.reject(new Error(`${model} 需要先在 .env 里配置 ${PROVIDER_ENV[provider]}`));
    return client.converse({ ...req, model });
  }
}
