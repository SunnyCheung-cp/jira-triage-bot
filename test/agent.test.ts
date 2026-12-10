import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { runAgent } from '../src/agent/loop.js';
import { readOnlyTools, ToolError, Workspace, type Tool } from '../src/agent/tools.js';
import { fixTools } from '../src/agent/writeTools.js';
import { BedrockClient } from '../src/llm/bedrock.js';
import type { Usage } from '../src/llm/types.js';
import { createAnalyzer, SUBMIT_TOOL } from '../src/triage/analyze.js';
import { ALICE, FakeJira } from './fakeJira.js';
import { ScriptedLlm, use } from './scriptedLlm.js';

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

describe('runAgent onUsage', () => {
  it('结束时回调一次用量，失败也回调', async () => {
    const finish = { spec: SUBMIT_TOOL, parse: (x: unknown) => x };
    const tools = readOnlyTools(new Workspace(makeWorkspace()));
    const limits = { maxTurns: 3, maxInputTokens: 1e9, maxTokensPerTurn: 1 };

    const ok: Usage[] = [];
    await runAgent({ llm: new ScriptedLlm([[use('list_dir', {})], [use('submit_triage', {})]]), model: 'm', system: '', prompt: '', tools, finish, limits, onUsage: (u) => ok.push(u) });
    assert.deepEqual(ok, [{ inputTokens: 2000, outputTokens: 200, cacheReadInputTokens: 1000, cacheWriteInputTokens: 0 }]);

    const failed: Usage[] = [];
    const looping = new ScriptedLlm(Array.from({ length: 5 }, () => [use('list_dir', {})]));
    await assert.rejects(runAgent({ llm: looping, model: 'm', system: '', prompt: '', tools, finish, limits, onUsage: (u) => failed.push(u) }));
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.inputTokens, 3000);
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
    const analyzerUsage: Usage[] = [];
    const analyze = createAnalyzer({
      llm,
      model: 'global.anthropic.claude-sonnet-5-5',
      workspaceDir: root,
      reportsDir: reports,
      displayBaseDir: reports,
      limits: { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
      now: () => new Date('2026-12-08T06:30:00Z'),
      onUsage: (u) => analyzerUsage.push(u),
    });

    const summary = await analyze({
      issue: fake.issues.get('B2C-9')!.issue,
      url: 'https://askmo.atlassian.net/browse/B2C-9',
      changes: [{ kind: 'comment', by: 'Alice', at: issue.fields.updated, detail: '新评论：iPhone 15 上复现' }],
      source: 'poll',
    });
    assert.equal(analyzerUsage.length, 1);
    assert.equal(analyzerUsage[0]!.inputTokens, 1000);

    const req = llm.requests[0]!;
    assert.match(req.system, /web-a 是主应用/);
    assert.match(req.system, /仓库：web-a/);
    assert.match(JSON.stringify(req.messages[0]), /B2C-9 倒计时 NaN/);
    assert.match(JSON.stringify(req.messages[0]), /iPhone 15 上复现/);

    assert.equal(summary.recommendation, 'fix');
    assert.equal(summary.trigger, '新评论');
    assert.match(summary.rootCause, /置信度：高/);
    assert.match(summary.impact, /涉及仓库：web-a/);
    assert.equal(summary.confidence, '高');
    assert.deepEqual(summary.affectedRepos, ['web-a']);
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

describe('写文件工具', () => {
  let root: string;
  let tools: Map<string, Tool>;
  before(() => {
    root = makeWorkspace();
    tools = new Map(fixTools(new Workspace(root), { runChecks: async () => 'checks passed' }).map((t) => [t.spec.name, t]));
  });
  const run = (name: string, input: Record<string, unknown>) => tools.get(name)!.run(input);

  it('edit_file 唯一匹配才替换', async () => {
    const path = 'web-a/src/campaigns.ts';
    const original = readFileSync(join(root, path), 'utf8');

    // 唯一匹配 - 应该成功
    const result = await run('edit_file', {
      path,
      old: "  end: '2026-12-31 23:59:59',",
      new: "  end: '2026-12-31T23:59:59Z',"
    });
    assert.match(result, /已修改/);
    const updated = readFileSync(join(root, path), 'utf8');
    assert.match(updated, /2026-12-31T23:59:59Z/);
    assert.notEqual(updated, original);

    // 恢复
    writeFileSync(join(root, path), original);
  });

  it('edit_file 找不到时报错且不改文件', async () => {
    const path = 'web-a/src/campaigns.ts';
    const original = readFileSync(join(root, path), 'utf8');

    await assert.rejects(
      run('edit_file', { path, old: 'nonexistent', new: 'x' }),
      /没找到要替换的内容/
    );

    const unchanged = readFileSync(join(root, path), 'utf8');
    assert.equal(unchanged, original);
  });

  it('edit_file 多次匹配时报错且不改文件', async () => {
    const path = 'web-a/src/campaigns.ts';
    const original = readFileSync(join(root, path), 'utf8');

    // 添加一行让 "name:" 出现两次
    writeFileSync(join(root, path), original + "\n// name: test\n");

    await assert.rejects(
      run('edit_file', { path, old: 'name:', new: 'x' }),
      /出现了 2 次/
    );

    // 恢复
    writeFileSync(join(root, path), original);
  });

  it('edit_file 不会破坏替换文本中的 $', async () => {
    const path = 'web-a/src/campaigns.ts';
    const original = readFileSync(join(root, path), 'utf8');

    // 替换为包含 $ 的文本
    await run('edit_file', {
      path,
      old: "  name: 'new-year',",
      new: "  name: '$$dollar$$',"
    });

    const updated = readFileSync(join(root, path), 'utf8');
    assert.match(updated, /\$\$dollar\$\$/);

    // 恢复
    writeFileSync(join(root, path), original);
  });

  it('edit_file 文件不存在时抛 ToolError', async () => {
    await assert.rejects(
      run('edit_file', { path: 'web-a/src/nonexistent.ts', old: 'x', new: 'y' }),
      (e) => e instanceof ToolError && /文件不存在/.test(e.message)
    );
  });

  it('拒绝改检查配置和会被执行的配置文件', async () => {
    const dir = join(root, 'web-a');
    mkdirSync(join(dir, '.husky'), { recursive: true });
    mkdirSync(join(dir, 'pkg'), { recursive: true });
    const protectedFiles = [
      'eslint.config.js',
      'ESLint.Config.mjs',
      '.eslintrc.json',
      '.eslintrc',
      'tsconfig.json',
      'tsconfig.app.json',
      'pkg/package.json',
      'package.json',
      '.husky/pre-commit',
      'lint-staged.config.js',
      '.lintstagedrc',
      '.lintstagedrc.json',
    ];
    for (const f of protectedFiles) writeFileSync(join(dir, f), 'ORIGINAL');
    // 通过符号链接目录绕过 .husky 也要拒绝
    symlinkSync(join(dir, '.husky'), join(dir, 'hooks-link'));
    try {
      for (const f of protectedFiles) {
        const path = `web-a/${f}`;
        await assert.rejects(
          run('write_file', { path, content: 'x' }),
          (e) => e instanceof ToolError && e.message.includes(f.split('/').at(-1)!),
          `write_file ${f}`,
        );
        await assert.rejects(
          run('edit_file', { path, old: 'ORIGINAL', new: 'x' }),
          (e) => e instanceof ToolError,
          `edit_file ${f}`,
        );
        assert.equal(readFileSync(join(dir, f), 'utf8'), 'ORIGINAL', f);
      }
      await assert.rejects(
        run('write_file', { path: 'web-a/.husky/new-hook', content: 'x' }),
        (e) => e instanceof ToolError && /\.husky/.test(e.message),
      );
      await assert.rejects(run('write_file', { path: 'web-a/hooks-link/pre-push', content: 'x' }), (e) => e instanceof ToolError);
      assert.equal(existsSync(join(dir, '.husky', 'pre-push')), false);
      // 普通文件不受影响
      assert.match(await run('write_file', { path: 'web-a/src/tsconfig-notes.ts', content: 'x' }), /已写入/);
    } finally {
      for (const f of [...protectedFiles, 'src/tsconfig-notes.ts', 'hooks-link']) rmSync(join(dir, f), { recursive: true, force: true });
      rmSync(join(dir, '.husky'), { recursive: true, force: true });
      rmSync(join(dir, 'pkg'), { recursive: true, force: true });
    }
  });

  it('拒绝以 - 开头的路径段（防止被当成 ESLint 等命令的参数）', async () => {
    const dir = join(root, 'web-a');
    const dashPaths = ['web-a/--config=x.mjs', 'web-a/src/-x.ts', 'web-a/-rf/x.ts'];
    mkdirSync(join(dir, '-rf'), { recursive: true });
    try {
      for (const path of dashPaths) {
        await assert.rejects(
          run('write_file', { path, content: 'export default {}' }),
          (e) => e instanceof ToolError && /以 - 开头/.test(e.message),
          `write_file ${path}`,
        );
        assert.equal(existsSync(join(root, path)), false, `${path} must not be created`);
      }
      for (const path of dashPaths) writeFileSync(join(root, path), 'ORIGINAL');
      for (const path of dashPaths) {
        await assert.rejects(
          run('edit_file', { path, old: 'ORIGINAL', new: 'x' }),
          (e) => e instanceof ToolError && /以 - 开头/.test(e.message),
          `edit_file ${path}`,
        );
        assert.equal(readFileSync(join(root, path), 'utf8'), 'ORIGINAL', path);
      }
      // 名字中间有 - 的普通文件不受影响
      assert.match(await run('write_file', { path: 'web-a/src/a-b.ts', content: 'x' }), /已写入/);
    } finally {
      for (const path of [...dashPaths, 'web-a/src/a-b.ts']) rmSync(join(root, path), { force: true });
      rmSync(join(dir, '-rf'), { recursive: true, force: true });
    }
  });

  it('拒绝改 CI / 部署配置（.circleci、.github、netlify.toml）', async () => {
    const dir = join(root, 'web-a');
    mkdirSync(join(dir, '.circleci'), { recursive: true });
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    mkdirSync(join(dir, '.CircleCI'), { recursive: true });
    const files = ['.circleci/config.yml', '.github/workflows/x.yml', 'netlify.toml', 'Netlify.TOML', '.CircleCI/config.yml'];
    for (const f of files) writeFileSync(join(dir, f), 'ORIGINAL');
    // 通过符号链接目录绕过也要拒绝
    symlinkSync(join(dir, '.circleci'), join(dir, 'ci-link'));
    try {
      for (const f of files) {
        const path = `web-a/${f}`;
        await assert.rejects(
          run('write_file', { path, content: 'x' }),
          (e) => e instanceof ToolError && e.message.includes(f.split('/').at(-1)!),
          `write_file ${f}`,
        );
        await assert.rejects(run('edit_file', { path, old: 'ORIGINAL', new: 'x' }), (e) => e instanceof ToolError, `edit_file ${f}`);
        assert.equal(readFileSync(join(dir, f), 'utf8'), 'ORIGINAL', f);
      }
      await assert.rejects(
        run('write_file', { path: 'web-a/.github/workflows/new.yml', content: 'x' }),
        (e) => e instanceof ToolError && /\.github/.test(e.message),
      );
      assert.equal(existsSync(join(dir, '.github', 'workflows', 'new.yml')), false);
      await assert.rejects(run('write_file', { path: 'web-a/ci-link/new.yml', content: 'x' }), (e) => e instanceof ToolError);
      assert.equal(existsSync(join(dir, '.circleci', 'new.yml')), false);
    } finally {
      for (const d of ['.circleci', '.github', '.CircleCI', 'netlify.toml', 'Netlify.TOML', 'ci-link']) rmSync(join(dir, d), { recursive: true, force: true });
    }
  });

  it('write_file 拒绝危险路径', async () => {
    // Create symlinks for testing
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    writeFileSync(join(outside, 'victim.txt'), 'original');

    // Final-file symlink to outside
    symlinkSync(join(outside, 'victim.txt'), join(root, 'web-a', 'src', 'link.ts'));
    await assert.rejects(
      run('write_file', { path: 'web-a/src/link.ts', content: 'hacked' }),
      (e) => e instanceof ToolError && /符号链接/.test(e.message)
    );
    assert.equal(readFileSync(join(outside, 'victim.txt'), 'utf8'), 'original'); // unchanged

    // Dangling symlink to outside
    symlinkSync(join(outside, 'new.txt'), join(root, 'web-a', 'src', 'dangling.ts'));
    await assert.rejects(
      run('write_file', { path: 'web-a/src/dangling.ts', content: 'created' }),
      (e) => e instanceof ToolError && /符号链接/.test(e.message)
    );
    assert.equal(existsSync(join(outside, 'new.txt')), false); // not created

    // In-root symlink to .env
    symlinkSync(join(root, 'web-a', '.env'), join(root, 'web-a', 'src', 'envlink.ts'));
    const originalEnv = readFileSync(join(root, 'web-a', '.env'), 'utf8');
    await assert.rejects(
      run('write_file', { path: 'web-a/src/envlink.ts', content: 'hacked' }),
      (e) => e instanceof ToolError && /符号链接/.test(e.message)
    );
    assert.equal(readFileSync(join(root, 'web-a', '.env'), 'utf8'), originalEnv); // unchanged

    // Dir symlink to .git
    symlinkSync(join(root, 'web-a', '.git'), join(root, 'web-a', 'src', 'g'));
    await assert.rejects(
      run('write_file', { path: 'web-a/src/g/config', content: 'hacked' }),
      (e) => e instanceof ToolError && /符号链接/.test(e.message)
    );

    // Case variants: .GIT
    mkdirSync(join(root, 'web-a', '.GIT'), { recursive: true });
    await assert.rejects(
      run('write_file', { path: 'web-a/.GIT/config', content: 'x' }),
      (e) => e instanceof ToolError && /\.git/i.test(e.message)
    );

    // Case variants: Node_Modules
    await assert.rejects(
      run('write_file', { path: 'web-a/Node_Modules/lib/x.ts', content: 'x' }),
      (e) => e instanceof ToolError && /node_modules/i.test(e.message)
    );

    // Absolute path
    await assert.rejects(
      run('write_file', { path: '/tmp/evil.txt', content: 'x' }),
      (e) => e instanceof ToolError && /超出工作区/.test(e.message)
    );

    // Directory target
    await assert.rejects(
      run('write_file', { path: 'web-a/src', content: 'x' }),
      (e) => e instanceof ToolError && /目录/.test(e.message)
    );

    // .env 文件
    await assert.rejects(
      run('write_file', { path: 'web-a/.env', content: 'x' }),
      (e) => e instanceof ToolError && /安全考虑/.test(e.message)
    );

    // node_modules
    await assert.rejects(
      run('write_file', { path: 'web-a/node_modules/lib/x.ts', content: 'x' }),
      (e) => e instanceof ToolError && /node_modules/i.test(e.message)
    );

    // .git
    await assert.rejects(
      run('write_file', { path: 'web-a/.git/config', content: 'x' }),
      (e) => e instanceof ToolError && /\.git/i.test(e.message)
    );

    // package-lock.json
    await assert.rejects(
      run('write_file', { path: 'web-a/package-lock.json', content: 'x' }),
      (e) => e instanceof ToolError && /package-lock/.test(e.message)
    );

    // 超出工作区 - specific reason
    await assert.rejects(
      run('write_file', { path: '../outside.ts', content: 'x' }),
      (e) => e instanceof ToolError && /路径超出工作区/.test(e.message)
    );

    // 符号链接到外面
    await assert.rejects(
      run('write_file', { path: 'escape/secret.txt', content: 'x' }),
      (e) => e instanceof ToolError && /超出工作区/.test(e.message)
    );

    // 父目录不存在
    await assert.rejects(
      run('write_file', { path: 'web-a/src/nonexistent-parent/new.ts', content: 'x' }),
      (e) => e instanceof ToolError && /父目录不存在/.test(e.message)
    );
  });

  it('write_file 成功写入', async () => {
    const result = await run('write_file', {
      path: 'web-a/src/new.ts',
      content: 'export const X = 1;\n'
    });
    assert.match(result, /已写入.*（1 行）/);
    const content = readFileSync(join(root, 'web-a/src/new.ts'), 'utf8');
    assert.equal(content, 'export const X = 1;\n');
  });

  it('run_checks 调用注入的检查', async () => {
    const result = await run('run_checks', {});
    assert.equal(result, 'checks passed');
  });
});

describe('submit_triage 涉及仓库', () => {
  it('建议修复但没填仓库：提交被退回，模型补上后通过', async () => {
    const root = makeWorkspace();
    const reports = mkdtempSync(join(tmpdir(), 'reports-'));
    const fake = new FakeJira();
    fake.addIssue('B2C-9', { summary: 'X 要立刻出现' });
    const llm = new ScriptedLlm([
      [use('submit_triage', { ...SUBMISSION, affected_repos: [] })],
      [use('submit_triage', SUBMISSION)],
    ]);
    const analyze = createAnalyzer({
      llm, model: 'm', workspaceDir: root, reportsDir: reports, displayBaseDir: reports,
      limits: { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
    });
    const summary = await analyze({ issue: fake.issues.get('B2C-9')!.issue, url: 'u', changes: [], source: 'manual' });
    assert.deepEqual(summary.affectedRepos, ['web-a']);
    assert.match(JSON.stringify(llm.requests[1]!.messages.at(-1)), /affected_repos/);
  });

  it('不建议修复时可以不填仓库', async () => {
    const root = makeWorkspace();
    const reports = mkdtempSync(join(tmpdir(), 'reports-'));
    const fake = new FakeJira();
    fake.addIssue('B2C-9', { summary: 's' });
    const llm = new ScriptedLlm([[use('submit_triage', { ...SUBMISSION, affected_repos: [], recommendation: 'need_info' })]]);
    const analyze = createAnalyzer({
      llm, model: 'm', workspaceDir: root, reportsDir: reports, displayBaseDir: reports,
      limits: { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 },
    });
    const summary = await analyze({ issue: fake.issues.get('B2C-9')!.issue, url: 'u', changes: [], source: 'manual' });
    assert.deepEqual(summary.affectedRepos, []);
  });
});

describe('submit_triage 方案列表', () => {
  it('fix_options 和 sensitive 映射到分析结果', async () => {
    const root = makeWorkspace();
    const reports = mkdtempSync(join(tmpdir(), 'reports-'));
    const fake = new FakeJira();
    fake.addIssue('B2C-9', { summary: 's' });
    const options = [
      { title: 'Mobile only', approach: 'show X at once on the sheet', files: ['web-a/src/a.ts'], tradeoffs: 'small', recommended: true },
      { title: 'Drop delay', approach: 'remove payment_history from delay', files: ['web-a/src/b.ts'], tradeoffs: 'changes desktop', recommended: false },
    ];
    const llm = new ScriptedLlm([[use('submit_triage', { ...SUBMISSION, fix_options: options, sensitive: true })]]);
    const analyze = createAnalyzer({ llm, model: 'm', workspaceDir: root, reportsDir: reports, displayBaseDir: reports, limits: { maxTurns: 5, maxInputTokens: 1e9, maxTokensPerTurn: 1000 } });
    const s = await analyze({ issue: fake.issues.get('B2C-9')!.issue, url: 'u', changes: [], source: 'manual' });
    assert.deepEqual(s.fixOptions, options);
    assert.equal(s.sensitive, true);
  });
});
