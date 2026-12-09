import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DeepSeekClient } from '../src/llm/deepseek.js';
import { findModel, MODELS, providerOf, RoleClient } from '../src/llm/models.js';
import type { ConverseRequest, ConverseResponse, LlmClient } from '../src/llm/types.js';
import { parseModelPrices, priceFor, DEFAULT_PRICES } from '../src/budget/pricing.js';

const req: ConverseRequest = {
  model: 'deepseek-chat',
  system: 'SYS',
  maxTokens: 500,
  tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
  messages: [
    { role: 'user', content: [{ text: 'hello' }] },
    { role: 'assistant', content: [{ text: 'let me look' }, { toolUse: { toolUseId: 't1', name: 'read_file', input: { path: 'a.ts' } } }] },
    { role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [{ text: 'file body' }], status: 'success' } }, { cachePoint: { type: 'default' } }] },
  ],
};

describe('DeepSeekClient', () => {
  it('请求转成 OpenAI 格式，工具调用和用量转回来', async () => {
    let sent: { url: string; headers: Record<string, string>; body: any } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: { role: 'assistant', content: 'checking', tool_calls: [{ id: 'c9', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } }] },
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const client = new DeepSeekClient({ apiKey: 'sk-test', fetchImpl });
    const res = await client.converse(req);

    assert.equal(sent!.url, 'https://api.deepseek.com/chat/completions');
    assert.equal(sent!.headers.Authorization, 'Bearer sk-test');
    const b = sent!.body;
    assert.equal(b.model, 'deepseek-chat');
    assert.equal(b.max_tokens, 500);
    assert.deepEqual(b.messages[0], { role: 'system', content: 'SYS' });
    assert.deepEqual(b.messages[1], { role: 'user', content: 'hello' });
    assert.equal(b.messages[2].role, 'assistant');
    assert.equal(b.messages[2].content, 'let me look');
    assert.deepEqual(b.messages[2].tool_calls, [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]);
    assert.deepEqual(b.messages[3], { role: 'tool', tool_call_id: 't1', content: 'file body' });
    assert.equal(b.messages.length, 4, 'cachePoint 不进请求');
    assert.deepEqual(b.tools[0], { type: 'function', function: { name: 'read_file', description: 'read', parameters: req.tools[0]!.inputSchema } });

    assert.equal(res.stopReason, 'tool_use');
    assert.deepEqual(res.message.content, [{ text: 'checking' }, { toolUse: { toolUseId: 'c9', name: 'grep', input: { pattern: 'x' } } }]);
    assert.deepEqual(res.usage, { inputTokens: 200, outputTokens: 50, cacheReadInputTokens: 800, cacheWriteInputTokens: 0 });
  });

  it('参数不是合法 JSON 时原样交给模型重试；429 会重试；其他错误给出可读提示', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response('{"error":{"message":"rate"}}', { status: 429 });
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'grep', arguments: '{bad' } }] } }],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const res = await new DeepSeekClient({ apiKey: 'k', fetchImpl, retryDelayMs: 1 }).converse(req);
    assert.equal(calls, 2);
    assert.deepEqual(res.message.content, [{ toolUse: { toolUseId: 'c1', name: 'grep', input: { _raw: '{bad' } } }]);

    const bad = (async () => new Response('{"error":{"message":"Authentication Fails"}}', { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(new DeepSeekClient({ apiKey: 'k', fetchImpl: bad }).converse(req), /DeepSeek 401.*API Key/);
  });
});

describe('model catalog', () => {
  it('列表里有 Claude 和 DeepSeek，按 ID 找得到平台', () => {
    assert.ok(MODELS.some((m) => m.id === 'deepseek-chat' && m.provider === 'deepseek'));
    assert.ok(MODELS.some((m) => m.id === 'global.anthropic.claude-sonnet-5-5' && m.provider === 'bedrock'));
    assert.equal(findModel('deepseek-chat')?.provider, 'deepseek');
    assert.equal(providerOf('deepseek-chat'), 'deepseek');
    assert.equal(providerOf('us.anthropic.claude-opus-5-5'), 'bedrock', '列表外的 anthropic ID 也走 Bedrock');
    assert.equal(providerOf('gpt-5'), undefined);
  });

  it('RoleClient 按当前选择的模型路由，并替换请求里的模型', async () => {
    const seen: string[] = [];
    const fake = (name: string): LlmClient => ({
      converse: async (r): Promise<ConverseResponse> => {
        seen.push(`${name}:${r.model}`);
        return { message: { role: 'assistant', content: [{ text: 'ok' }] }, stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 } };
      },
    });
    let current = 'deepseek-chat';
    const client = new RoleClient(() => current, { bedrock: fake('bedrock'), deepseek: fake('deepseek') });
    await client.converse({ ...req, model: 'ignored' });
    current = 'global.anthropic.claude-sonnet-5-5';
    await client.converse(req);
    assert.deepEqual(seen, ['deepseek:deepseek-chat', 'bedrock:global.anthropic.claude-sonnet-5-5']);
    const noKey = new RoleClient(() => 'deepseek-chat', { bedrock: fake('bedrock') });
    await assert.rejects(noKey.converse(req), /DEEPSEEK_API_KEY/);
  });

  it('DeepSeek 没有内置价格时按 Opus 估，MODEL_PRICES 可以填 deepseek', () => {
    assert.deepEqual(priceFor('deepseek-chat'), DEFAULT_PRICES.opus);
    const o = parseModelPrices('{"deepseek":{"input":0.5,"cacheWrite":0.5,"cacheRead":0.1,"output":2}}');
    assert.equal(priceFor('deepseek-chat', o).input, 0.5);
  });
});
