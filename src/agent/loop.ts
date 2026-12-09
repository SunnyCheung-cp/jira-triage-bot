import { logger } from '../logger.js';
import {
  addUsage,
  emptyUsage,
  type ContentBlock,
  type LlmClient,
  type Message,
  type ToolResultBlock,
  type ToolSpec,
  type ToolUseBlock,
  type Usage,
} from '../llm/types.js';
import { ToolError, type Tool } from './tools.js';

export interface AgentLimits {
  maxTurns: number;
  /** 累计输入 token 上限（含缓存读），防止跑飞 */
  maxInputTokens: number;
  maxTokensPerTurn: number;
}

export interface RunAgentOptions<T> {
  llm: LlmClient;
  model: string;
  system: string;
  prompt: string;
  tools: Tool[];
  /** 模型调用这个工具即表示完成，input 经 parse 校验后作为结果 */
  finish: { spec: ToolSpec; parse: (input: unknown) => T };
  limits: AgentLimits;
  /** 每轮回调，用于记录进度 */
  onTurn?: (turn: number, toolNames: string[]) => void;
  /** 结束时（成功或失败）回调一次累计用量 */
  onUsage?: (usage: Usage) => void;
}

export interface AgentResult<T> {
  output: T;
  turns: number;
  toolCalls: number;
  usage: Usage;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly usage: Usage,
    readonly turns: number,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

const isToolUse = (b: ContentBlock): b is ToolUseBlock => 'toolUse' in b;

export async function runAgent<T>(opts: RunAgentOptions<T>): Promise<AgentResult<T>> {
  let total = emptyUsage();
  try {
    return await runAgentInner(opts, (u) => (total = u));
  } finally {
    try {
      opts.onUsage?.(total);
    } catch (err) {
      // 记账失败不能盖掉 Agent 自己的结果或错误
      logger.warn({ err }, '记录 token 用量失败');
    }
  }
}

async function runAgentInner<T>(opts: RunAgentOptions<T>, track: (usage: Usage) => void): Promise<AgentResult<T>> {
  const { llm, limits } = opts;
  const byName = new Map(opts.tools.map((t) => [t.spec.name, t]));
  const specs = [...opts.tools.map((t) => t.spec), opts.finish.spec];
  const messages: Message[] = [{ role: 'user', content: [{ text: opts.prompt }] }];

  let usage = emptyUsage();
  let toolCalls = 0;
  let nudged = false;

  for (let turn = 1; turn <= limits.maxTurns; turn++) {
    const totalIn = usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens;
    if (totalIn > limits.maxInputTokens) {
      throw new AgentError(`超出 token 预算（已用输入 ${totalIn}），已停止`, usage, turn - 1);
    }

    const res = await llm.converse({
      model: opts.model,
      system: opts.system,
      messages,
      tools: specs,
      maxTokens: limits.maxTokensPerTurn,
    });
    usage = addUsage(usage, res.usage);
    track(usage);
    messages.push(res.message);

    const uses = res.message.content.filter(isToolUse);
    opts.onTurn?.(turn, uses.map((u) => u.toolUse.name));

    const finishUse = uses.find((u) => u.toolUse.name === opts.finish.spec.name);
    if (finishUse) {
      try {
        const output = opts.finish.parse(finishUse.toolUse.input);
        return { output, turns: turn, toolCalls, usage };
      } catch (err) {
        // 格式不对：告诉模型哪里错了，让它重交
        messages.push({
          role: 'user',
          content: [
            ...uses.map((u) => result(u, u === finishUse ? `提交格式有误，请修正后重新调用：${String(err)}` : '已忽略', 'error')),
          ],
        });
        continue;
      }
    }

    if (uses.length === 0) {
      if (res.stopReason === 'max_tokens') {
        messages.push({ role: 'user', content: [{ text: '输出被截断了。请更简洁，直接调用工具继续。' }] });
        continue;
      }
      if (nudged) throw new AgentError('模型没有提交结果就结束了', usage, turn);
      nudged = true;
      messages.push({
        role: 'user',
        content: [{ text: `请调用 ${opts.finish.spec.name} 提交最终结果（信息不足也要提交，并在待确认问题里说明）。` }],
      });
      continue;
    }

    const results: ToolResultBlock[] = [];
    for (const u of uses) {
      toolCalls++;
      const tool = byName.get(u.toolUse.name);
      if (!tool) {
        results.push(result(u, `未知工具：${u.toolUse.name}`, 'error'));
        continue;
      }
      try {
        const input = (u.toolUse.input ?? {}) as Record<string, unknown>;
        results.push(result(u, await tool.run(input)));
      } catch (err) {
        const msg = err instanceof ToolError ? err.message : `工具出错：${String(err)}`;
        if (!(err instanceof ToolError)) logger.warn({ err, tool: u.toolUse.name }, '工具执行异常');
        results.push(result(u, msg, 'error'));
      }
    }
    // 下一轮是最后一轮：明确要求交卷（保留全部工具定义，历史里的 toolUse 才合法）
    const content: ContentBlock[] = results;
    if (turn === limits.maxTurns - 1) {
      content.push({ text: `轮数快用完了。下一轮必须调用 ${opts.finish.spec.name} 提交结果，不要再调用其他工具。` });
    }
    messages.push({ role: 'user', content });
  }

  throw new AgentError(`超过 ${limits.maxTurns} 轮仍未完成`, usage, limits.maxTurns);
}

function result(u: ToolUseBlock, text: string, status: 'success' | 'error' = 'success'): ToolResultBlock {
  return { toolResult: { toolUseId: u.toolUse.toolUseId, content: [{ text }], status } };
}
