/**
 * 与具体厂商无关的对话类型（结构贴近 Bedrock Converse，方便直接映射）。
 * 以后换别的模型，只需要再实现一个 LlmClient。
 */

export interface ToolUseBlock {
  toolUse: { toolUseId: string; name: string; input: unknown };
}

export interface ToolResultBlock {
  toolResult: { toolUseId: string; content: { text: string }[]; status?: 'success' | 'error' };
}

export interface TextBlock {
  text: string;
}

/** 提示词缓存断点（Bedrock 上的 Claude 支持），放在不变的前缀后面 */
export interface CachePointBlock {
  cachePoint: { type: 'default' };
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | CachePointBlock;

export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema */
  inputSchema: Record<string, unknown>;
}

export interface ConverseRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

export interface ConverseResponse {
  message: Message;
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | string;
  usage: Usage;
}

export interface LlmClient {
  converse(req: ConverseRequest): Promise<ConverseResponse>;
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
});

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
  };
}
