import type { ContentBlock, ConverseRequest, ConverseResponse, LlmClient } from '../src/llm/types.js';

/** 按脚本依次返回预设回复的假模型，并记录收到的请求 */
export class ScriptedLlm implements LlmClient {
  readonly requests: ConverseRequest[] = [];
  constructor(private readonly script: ContentBlock[][]) {}
  async converse(req: ConverseRequest): Promise<ConverseResponse> {
    this.requests.push(structuredClone(req));
    const content = this.script.shift();
    if (!content) throw new Error('脚本用完了');
    const hasTool = content.some((b) => 'toolUse' in b);
    return {
      message: { role: 'assistant', content },
      stopReason: hasTool ? 'tool_use' : 'end_turn',
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 500, cacheWriteInputTokens: 0 },
    };
  }
}

let n = 0;
export const use = (name: string, input: unknown): ContentBlock => ({ toolUse: { toolUseId: `t${++n}`, name, input } });
