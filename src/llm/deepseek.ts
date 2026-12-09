import type { ContentBlock, ConverseRequest, ConverseResponse, LlmClient, Message } from './types.js';

export interface DeepSeekOptions {
  apiKey: string;
  /** 默认 https://api.deepseek.com */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 429/5xx 时的重试次数 */
  maxRetries?: number;
  /** 测试用：重试间隔基数 */
  retryDelayMs?: number;
}

export class DeepSeekError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'DeepSeekError';
  }
}

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
type OpenAiMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface RawResponse {
  choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: OpenAiToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** deepseek-chat 单次最多输出 8K token，超过会 400 */
const MAX_OUTPUT_TOKENS = 8192;

/** 机器人内部的 Converse 结构 → OpenAI chat 格式（DeepSeek 用的就是这个） */
export function toOpenAiMessages(system: string, messages: Message[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    const text = m.content.flatMap((b) => ('text' in b ? [b.text] : [])).join('\n');
    if (m.role === 'assistant') {
      const calls = m.content.flatMap((b): OpenAiToolCall[] =>
        'toolUse' in b
          ? [{ id: b.toolUse.toolUseId, type: 'function', function: { name: b.toolUse.name, arguments: JSON.stringify(b.toolUse.input ?? {}) } }]
          : [],
      );
      // 没有工具调用时 content 不能是 null（DeepSeek 会拒绝），空回合发空字符串
      out.push(calls.length ? { role: 'assistant', content: text || null, tool_calls: calls } : { role: 'assistant', content: text });
      continue;
    }
    // 工具结果在 OpenAI 格式里是单独的 tool 消息，要排在同一轮文字前面
    for (const b of m.content) {
      if ('toolResult' in b) {
        const body = b.toolResult.content.map((c) => c.text).join('\n');
        out.push({ role: 'tool', tool_call_id: b.toolResult.toolUseId, content: b.toolResult.status === 'error' ? `ERROR: ${body}` : body });
      }
    }
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

function fromOpenAi(raw: RawResponse): ConverseResponse {
  const choice = raw.choices?.[0];
  const msg = choice?.message ?? {};
  const content: ContentBlock[] = [];
  if (msg.content) content.push({ text: msg.content });
  for (const c of msg.tool_calls ?? []) {
    let input: unknown;
    try {
      input = JSON.parse(c.function.arguments || '{}');
    } catch {
      // 交给 Agent 循环：解析失败的参数原样带回去，工具会报错，模型会重试
      input = { _raw: c.function.arguments };
    }
    content.push({ toolUse: { toolUseId: c.id, name: c.function.name, input } });
  }
  const finish = choice?.finish_reason;
  const u = raw.usage ?? {};
  const hit = u.prompt_cache_hit_tokens ?? 0;
  return {
    message: { role: 'assistant', content },
    stopReason: finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn',
    usage: {
      inputTokens: u.prompt_cache_miss_tokens ?? Math.max(0, (u.prompt_tokens ?? 0) - hit),
      outputTokens: u.completion_tokens ?? 0,
      cacheReadInputTokens: hit,
      cacheWriteInputTokens: 0,
    },
  };
}

/** DeepSeek 开放平台（OpenAI 兼容的 chat/completions + function calling） */
export class DeepSeekClient implements LlmClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly opts: DeepSeekOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  }

  async converse(req: ConverseRequest): Promise<ConverseResponse> {
    const body = JSON.stringify({
      model: req.model,
      messages: toOpenAiMessages(req.system, req.messages),
      max_tokens: Math.min(req.maxTokens, MAX_OUTPUT_TOKENS),
      ...(req.tools.length
        ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
        : {}),
    });
    const maxRetries = this.opts.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 300_000),
      });
      if (res.ok) {
        const raw = (await res.json()) as RawResponse;
        // DeepSeek 资源紧张时 200 + finish_reason=insufficient_system_resource：当作可重试
        if (raw.choices?.[0]?.finish_reason === 'insufficient_system_resource' && attempt < maxRetries) {
          await sleep(Math.min(30_000, (this.opts.retryDelayMs ?? 2_000) * 2 ** attempt));
          continue;
        }
        return fromOpenAi(raw);
      }

      const text = await res.text().catch(() => '');
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleep(Math.min(30_000, (this.opts.retryDelayMs ?? 2_000) * 2 ** attempt));
        continue;
      }
      const hint =
        res.status === 401
          ? '（API Key 不对）'
          : res.status === 402
            ? '（余额不足）'
            : res.status === 429
              ? '（被限流）'
              : /context length|maximum context/i.test(text)
                ? '（上下文超出 DeepSeek 约 128K 的上限：这个任务要读的内容太多，换 Claude 或缩小范围）'
                : '';
      throw new DeepSeekError(`DeepSeek ${res.status}${hint}: ${text.slice(0, 300)}`, res.status);
    }
  }
}
