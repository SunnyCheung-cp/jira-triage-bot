import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { runAgent } from '../src/agent/loop.js';
import { readOnlyTools, Workspace, type Tool } from '../src/agent/tools.js';
import { BedrockClient } from '../src/llm/bedrock.js';
import type { ContentBlock, ConverseRequest, ConverseResponse, LlmClient } from '../src/llm/types.js';
import { createAnalyzer, SUBMIT_TOOL } from '../src/triage/analyze.js';
import { ALICE, FakeJira } from './fakeJira.js';

/** 按脚本依次返回预设回复的假模型，并记录收到的请求 */
class ScriptedLlm implements LlmClient {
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
const use = (name: string, input: unknown): ContentBlock => ({ toolUse: { toolUseId: `t${++n}`, name, input } });

const SUBMISSION = {
  symptom: '倒计时在 iOS Safari 显示 NaN',
  root_cause: 'campaigns.ts:3 用了带空格的日期字符串，Safari 解析失败',
  root_cause_confidence: '高',
  fix_plan: '改成 ISO 格式，两个仓库都改',
  impact: '付费墙和 /pricing；不影响埋点',
  affected_repos: ['web-a'],
  recommendation: 'fix',
  recommendation_reason: '影响转化，改动小',
  effort: 'S',
  risk: '低',
  open_questions: ['结束后显示什么？'],
  report_markdown: '## 排查\n见 web-a/src/campaigns.ts:3',
};

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-'));
  writeFileSync(join(root, 'CLAUDE.md'), '# 工作区规则\nweb-a 是主应用');
  mkdirSync(join(root, 'web-a', 'src'), { recursive: true });
  mkdirSync(join(root, 'web-a', 'node_modules', 'lib'), { recursive: true });
  writeFileSync(join(root, 'web-a', 'src', 'campaigns.ts'), "export const SALE = {\n  name: 'new-year',\n  end: '2026-12-31 23:59:59',\n};\n");
  writeFileSync(join(root, 'web-a', 'node_modules', 'lib', 'x.ts'), "end: '2026-12-31 23:59:59'");
  writeFileSync(join(root, 'web-a', '.env'), 'SECRET=shh');
  execFileSync('git', ['init', '-q'], { cwd: join(root, 'web-a') });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'], { cwd: join(root, 'web-a') });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: join(root, 'web-a') });
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(outside, join(root, 'escape'));
  return root;
}

describe('只读工具', () => {
  let root: string;
  let tools: Map<string, Tool>;
  before(() => {
    root = makeWorkspace();
    tools = new Map(readOnlyTools(new Workspace(root)).map((t) => [t.spec.name, t]));
  });
  const run = (name: string, input: Record<string, unknown>) => tools.get(name)!.run(input);

  it('grep 返回 文件:行号，并跳过 node_modules 和 .env', async () => {
    const out = await run('grep', { pattern: '2026-12-31|SECRET' });
    assert.match(out, /^web-a\/src\/campaigns\.ts:3:/m);
    assert.doesNotMatch(out, /node_modules/);
    assert.doesNotMatch(out, /shh/);
  });

  it('grep 的 pattern 不会被当成命令执行', async () => {
    const out = await run('grep', { pattern: '$(touch /tmp/pwned); `id`' });
    assert.equal(out, '没有匹配');
  });

  it('read_file 带行号，支持分段', async () => {
    const out = await run('read_file', { path: 'web-a/src/campaigns.ts', start_line: 2, end_line: 3 });
    assert.match(out, /^\s+2 {2}\s+name: 'new-year',$/m);
    assert.match(out, /^\s+3 {2}\s+end:/m);
    assert.doesNotMatch(out, /export const/);
  });

  it('不能读 .env、不能越出工作区（含 ../ 和符号链接）', async () => {
    await assert.rejects(run('read_file', { path: 'web-a/.env' }), /安全考虑/);
    await assert.rejects(run('read_file', { path: '../../etc/passwd' }), /超出工作区|不存在/);
    await assert.rejects(run('read_file', { path: '/etc/hosts' }), /超出工作区/);
    await assert.rejects(run('read_file', { path: 'escape/secret.txt' }), /超出工作区/);
    await assert.rejects(run('list_dir', { path: 'escape' }), /超出工作区/);
  });

  it('list_dir / find_files', async () => {
    assert.match(await run('list_dir', { path: 'web-a' }), /^src\/$/m);
    assert.doesNotMatch(await run('list_dir', { path: 'web-a' }), /node_modules/);
    assert.equal(await run('find_files', { name: '*paign*.ts' }), 'web-a/src/campaigns.ts');
  });

  it('git 只允许只读子命令和安全参数', async () => {
    assert.match(await run('git', { repo: 'web-a', args: ['log', '--oneline'] }), /init/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['push'] }), /只允许/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['checkout', 'main'] }), /只允许/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['diff', '--output=/tmp/x'] }), /不允许/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['log', '-c', 'core.pager=sh'] }), /不允许/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['branch', 'evil'] }), /只能用来列出/);
    await assert.rejects(run('git', { repo: 'web-a', args: ['branch', '-D', 'main'] }), /不允许/);
  });
});

describe('Agent 循环', () => {
  it('执行工具 → 提交结果；工具错误回给模型而不是中断', async () => {
    const root = makeWorkspace();
    const llm = new ScriptedLlm([
      [{ text: '先搜一下' }, use('grep', { pattern: '2026-12-31', path: 'web-a/src' })],
      [use('read_file', { path: 'web-a/.env' })],
      [use('submit_triage', SUBMISSION)],
    ]);
    const r = await runAgent({
      llm,
      model: 'm',
      system: 'sys',
      prompt: 'go',
      tools: readOnlyTools(new Workspace(root)),
      finish: { spec: SUBMIT_TOOL, parse: (x) => x as typeof SUBMISSION },
      limits: { maxTurns: 10, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
    });
    assert.equal(r.turns, 3);
    assert.equal(r.toolCalls, 2);
    assert.equal(r.usage.inputTokens, 3000);
    // 第 2 轮请求里带着 grep 的结果
    const toolResult = JSON.stringify(llm.requests[1]!.messages.at(-1));
    assert.match(toolResult, /campaigns\.ts:3/);
    // 第 3 轮请求里 .env 被拒绝，状态为 error
    const denied = llm.requests[2]!.messages.at(-1)!.content[0] as { toolResult: { status: string; content: { text: string }[] } };
    assert.equal(denied.toolResult.status, 'error');
    assert.match(denied.toolResult.content[0]!.text, /安全考虑/);
  });

  it('提交格式不对会要求重交；模型不提交时先催一次再失败', async () => {
    const parse = (x: unknown) => {
      if (!(x as { ok?: boolean }).ok) throw new Error('缺少 ok');
      return x;
    };
    const finish = { spec: { ...SUBMIT_TOOL, name: 'done' }, parse };
    const limits = { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 };

    const llm1 = new ScriptedLlm([[use('done', {})], [use('done', { ok: true })]]);
    const r = await runAgent({ llm: llm1, model: 'm', system: '', prompt: '', tools: [], finish, limits });
    assert.equal(r.turns, 2);
    assert.match(JSON.stringify(llm1.requests[1]!.messages.at(-1)), /格式有误/);

    const llm2 = new ScriptedLlm([[{ text: '我觉得没问题' }], [{ text: '真的没问题' }]]);
    await assert.rejects(
      runAgent({ llm: llm2, model: 'm', system: '', prompt: '', tools: [], finish, limits }),
      /没有提交结果/,
    );
  });

  it('超过轮数或 token 预算会停止', async () => {
    const finish = { spec: SUBMIT_TOOL, parse: (x: unknown) => x };
    const looping = () => new ScriptedLlm(Array.from({ length: 10 }, () => [use('list_dir', {})]));
    const tools = readOnlyTools(new Workspace(makeWorkspace()));

    const l1 = looping();
    await assert.rejects(
      runAgent({ llm: l1, model: 'm', system: '', prompt: '', tools, finish, limits: { maxTurns: 3, maxInputTokens: 1e9, maxTokensPerTurn: 1 } }),
      /超过 3 轮/,
    );
    // 倒数第二轮之后提醒交卷
    assert.match(JSON.stringify(l1.requests[2]!.messages.at(-1)), /必须调用 submit_triage/);

    await assert.rejects(
      runAgent({ llm: looping(), model: 'm', system: '', prompt: '', tools, finish, limits: { maxTurns: 10, maxInputTokens: 2500, maxTokensPerTurn: 1 } }),
      /token 预算/,
    );
  });
});

describe('createAnalyzer', () => {
  it('提示词带上任务和工作区规则；结果映射成卡片并保存报告', async () => {
    const root = makeWorkspace();
    const reports = mkdtempSync(join(tmpdir(), 'reports-'));
    const fake = new FakeJira();
    const issue = fake.addIssue('B2C-9', { summary: '倒计时 NaN' });
    fake.comment('B2C-9', ALICE, 'iPhone 15 上复现');
    const llm = new ScriptedLlm([[use('submit_triage', SUBMISSION)]]);
    const analyze = createAnalyzer({
      llm,
      model: 'global.anthropic.claude-sonnet-5-5',
      workspaceDir: root,
      reportsDir: reports,
      displayBaseDir: reports,
      limits: { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
      now: () => new Date('2026-12-08T06:30:00Z'),
    });

    const summary = await analyze({
      issue: fake.issues.get('B2C-9')!.issue,
      url: 'https://askmo.atlassian.net/browse/B2C-9',
      changes: [{ kind: 'comment', by: 'Alice', at: issue.fields.updated, detail: '新评论：iPhone 15 上复现' }],
      source: 'poll',
    });

    const req = llm.requests[0]!;
    assert.match(req.system, /web-a 是主应用/);
    assert.match(req.system, /仓库：web-a/);
    assert.match(JSON.stringify(req.messages[0]), /B2C-9 倒计时 NaN/);
    assert.match(JSON.stringify(req.messages[0]), /iPhone 15 上复现/);

    assert.equal(summary.recommendation, 'fix');
    assert.equal(summary.trigger, '新评论');
    assert.match(summary.rootCause, /置信度：高/);
    assert.match(summary.impact, /涉及仓库：web-a/);
    assert.equal(summary.reportPath, '20261208-1430-B2C-9.md');
    assert.match(summary.meta!, /claude-sonnet-5-5 · 1 轮/);
    assert.match(readFileSync(join(reports, summary.reportPath!), 'utf8'), /## 排查/);
  });
});

describe('BedrockClient', () => {
  it('请求格式：Bearer 鉴权、toolSpec、缓存断点；429 会重试', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let first = true;
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init! });
      if (first) {
        first = false;
        return new Response('slow down', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 14, outputTokens: 4, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 },
        }),
        { status: 200 },
      );
    };
    const client = new BedrockClient({ region: 'us-east-1', apiKey: 'k', fetchImpl, maxRetries: 1 });
    // 让重试等待变短
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      const res = await client.converse({
        model: 'global.anthropic.claude-sonnet-5-5',
        system: 'sys',
        messages: [{ role: 'user', content: [{ text: 'hi' }] }],
        tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
        maxTokens: 10,
      });
      assert.equal(res.usage.inputTokens, 14);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.url, 'https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.claude-sonnet-5-5/converse');
    assert.equal((calls[1]!.init.headers as Record<string, string>).Authorization, 'Bearer k');
    const body = JSON.parse(String(calls[1]!.init.body));
    assert.deepEqual(body.system, [{ text: 'sys' }, { cachePoint: { type: 'default' } }]);
    assert.equal(body.toolConfig.tools[0].toolSpec.inputSchema.json.type, 'object');
    assert.deepEqual(body.toolConfig.tools.at(-1), { cachePoint: { type: 'default' } });
  });

  it('地区限制给出可读提示', async () => {
    const client = new BedrockClient({
      region: 'us-east-1',
      apiKey: 'k',
      maxRetries: 0,
      fetchImpl: async () => new Response('{"message":"Access to Anthropic models is not allowed from unsupported countries"}', { status: 400 }),
    });
    await assert.rejects(
      client.converse({ model: 'm', system: '', messages: [], tools: [], maxTokens: 1 }),
      /不支持当前所在地区/,
    );
  });
});
