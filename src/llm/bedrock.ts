import type { ConverseRequest, ConverseResponse, LlmClient, Message, Usage } from './types.js';

export interface BedrockOptions {
  region: string;
  /** Bedrock API Key（AWS_BEARER_TOKEN_BEDROCK） */
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 429/5xx 时的重试次数 */
  maxRetries?: number;
}

export class BedrockError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'BedrockError';
  }
}

interface RawResponse {
  output?: { message?: Message };
  stopReason?: string;
  usage?: Partial<Usage>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bedrock Converse API，用 API Key（Bearer）鉴权，不需要 AWS SDK */
export class BedrockClient implements LlmClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: BedrockOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async converse(req: ConverseRequest): Promise<ConverseResponse> {
    const url = `https://bedrock-runtime.${this.opts.region}.amazonaws.com/model/${encodeURIComponent(req.model)}/converse`;
    const body = JSON.stringify({
      // system 和 tools 每轮都一样，加缓存断点，后续轮次按缓存价计费
      system: [{ text: req.system }, { cachePoint: { type: 'default' } }],
      messages: req.messages,
      toolConfig: {
        tools: [
          ...req.tools.map((t) => ({
            toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.inputSchema } },
          })),
          { cachePoint: { type: 'default' } },
        ],
      },
      inferenceConfig: { maxTokens: req.maxTokens },
    });

    const maxRetries = this.opts.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 180_000),
      });

      if (res.ok) {
        const raw = (await res.json()) as RawResponse;
        if (!raw.output?.message) throw new BedrockError('Bedrock 返回里没有 output.message', res.status);
        return {
          message: raw.output.message,
          stopReason: raw.stopReason ?? 'end_turn',
          usage: {
            inputTokens: raw.usage?.inputTokens ?? 0,
            outputTokens: raw.usage?.outputTokens ?? 0,
            cacheReadInputTokens: raw.usage?.cacheReadInputTokens ?? 0,
            cacheWriteInputTokens: raw.usage?.cacheWriteInputTokens ?? 0,
          },
        };
      }

      const text = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < maxRetries) {
        await sleep(Math.min(30_000, 2_000 * 2 ** attempt));
        continue;
      }
      const hint =
        res.status === 403
          ? '（Key 无效 / 没有该模型权限）'
          : res.status === 400 && /unsupported countries/i.test(text)
            ? '（Anthropic 不支持当前所在地区）'
            : res.status === 429
              ? '（被限流）'
              : '';
      throw new BedrockError(`Bedrock ${res.status}${hint}: ${text.slice(0, 300)}`, res.status);
    }
  }
}
