import type { KnownBlock } from '@slack/types';
import type { TransitionResult } from '../jira/client.js';
import type { JiraIssue } from '../jira/types.js';
import { isFixedStage } from '../release/board.js';
import type { MessageRef } from '../reply/flow.js';
import {
  deployCardBlocks,
  deployFailureBlocks,
  deployMarkStgBlocks,
  deployPrecheckBlocks,
  deployPromoteBlocks,
  type DeployLine,
  type DEPLOY_ACTIONS,
} from '../slack/blocks.js';
import type { AutopilotLogEntry, Store } from '../store.js';
import { commitKeys, type DeployEnv, type DeployRepo, type RepoStatus } from './deploy.js';
import type { PrecheckResult } from './prechecks.js';
import type { DeployTarget, EnvResult } from './run.js';

export type DeployAction = keyof typeof DEPLOY_ACTIONS;

export interface DeployRun {
  at: string;
  /** 部署卡（进度发在它的线程里） */
  card: MessageRef;
  /** 还要部署的环境（按顺序） */
  envs: DeployEnv[];
  /** 只发 dev：部署完问要不要推到 staging */
  devOnly?: boolean;
  /** 当前环境跳过预检（你看过预检问题点了继续 / 重试） */
  skipPrecheck?: boolean;
  status: 'asked' | 'running' | 'waiting' | 'done' | 'stopped';
  /** 部署好 staging 后，还没到 In STG、等你点按钮改的单 */
  markIssues?: string[];
}

export interface FlowDeps {
  store: Store;
  repos: () => DeployRepo[];
  status: (r: DeployRepo) => Promise<RepoStatus>;
  precheck: (env: DeployEnv, targets: (DeployTarget & { prevTag?: string })[], prevErrors: Record<string, number>) => Promise<PrecheckResult>;
  deployEnv: (env: DeployEnv, targets: DeployTarget[], say: (t: string) => Promise<void>) => Promise<EnvResult>;
  explain?: (f: Extract<EnvResult, { ok: false }> & { env: DeployEnv }) => Promise<string | undefined>;
  ui: {
    card(text: string, blocks: KnownBlock[]): Promise<MessageRef>;
    block(thread: MessageRef, text: string, blocks: KnownBlock[]): Promise<MessageRef>;
    say(thread: MessageRef, text: string): Promise<void>;
  };
  jira?: { getIssue(key: string): Promise<JiraIssue>; transitionTo(key: string, status: string): Promise<TransitionResult>; issueUrl(key: string): string };
  log: (key: string, title: string, kind: AutopilotLogEntry['kind'], text: string, url?: string) => void;
  /** 上海时区的今天（tag 名里的日期） */
  date: () => string;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * 部署流程：问你 → 预检 → dev → staging → 列出还没到 In STG 的单。每一步需要你拍板的地方都是一张卡片；
 * 同一时间只跑一个部署。状态存在 state.deploy.runs，重启后卡片按钮还能接着用。
 */
export function createDeployFlow(d: FlowDeps): {
  ask(force: boolean): Promise<string | undefined>;
  act(id: string, action: DeployAction): Promise<string>;
  /** 等当前在跑的部署结束（测试用） */
  idle(): Promise<void>;
} {
  let running: Promise<void> | undefined;
  const runOf = (id: string) => d.store.get().deploy?.runs?.[id];
  const patchRun = (id: string, patch: Partial<DeployRun>) =>
    d.store.update((s) => {
      const r = s.deploy?.runs?.[id];
      if (r) Object.assign(r, patch);
    });

  async function statuses(): Promise<RepoStatus[]> {
    return Promise.all(d.repos().map((r) => d.status(r)));
  }

  async function step(id: string): Promise<void> {
    for (;;) {
      const run = runOf(id);
      if (!run || run.status !== 'running') return;
      const env = run.envs[0];
      if (!env) {
        patchRun(id, { status: 'done' });
        return;
      }
      const all = await statuses();
      const behind = all.filter((s) => s.env[env].pending.length);
      // 这个环境已经是最新的（比如重试时别人已经部署了）：跳过
      const targets: (DeployTarget & { prevTag?: string })[] = behind.map((s) => ({
        repo: s.repo,
        sha: s.head,
        expectChange: true,
        ...(s.env[env].tag ? { prevTag: s.env[env].tag } : {}),
      }));
      let tags: string[] = [];
      if (!targets.length) {
        await d.ui.say(run.card, `ℹ️ ${env} 已经是最新的，跳过`);
      } else {
        if (!run.skipPrecheck) {
          const pre = await d.precheck(env, targets, d.store.get().deploy?.errors ?? {});
          d.store.update((s) => {
            (s.deploy ??= {}).errors = { ...s.deploy.errors, ...pre.errors };
          });
          if (pre.problems.length) {
            patchRun(id, { status: 'waiting' });
            await d.ui.block(run.card, `⚠️ ${env} 预检有问题`, deployPrecheckBlocks(id, env, pre.problems, pre.notes));
            return;
          }
          if (pre.notes.length) await d.ui.say(run.card, `🔍 ${env} 预检通过：${pre.notes.join(' · ')}`);
        }
        const keys = commitKeys(behind.flatMap((s) => s.env[env].pending.map((c) => c.message)));
        const result = await d.deployEnv(env, targets, (t) => d.ui.say(run.card, t));
        if (!result.ok) {
          const explanation = result.log ? await d.explain?.({ ...result, env }).catch(() => undefined) : undefined;
          patchRun(id, { status: 'waiting', skipPrecheck: true });
          await d.ui.block(run.card, `❌ ${env} 部署没成功`, deployFailureBlocks(id, { env, ...result, ...(explanation ? { explanation } : {}) }));
          d.log('#deploy', `${env} 部署`, 'failed', `${result.repo}：${result.reason}`, result.url);
          return;
        }
        tags = result.tags.map((t) => t.tag);
        d.log('#deploy', `${env} 部署`, 'fyi', `部署好了：${tags.join('、')}${keys.length ? `（${keys.join('、')}）` : ''}`);
        if (env === 'staging') await finishStaging(id, tags, keys);
      }
      const rest = run.envs.slice(1);
      patchRun(id, { envs: rest, skipPrecheck: false });
      if (env === 'dev' && !rest.length && run.devOnly) {
        patchRun(id, { status: 'waiting' });
        await d.ui.block(run.card, '✅ dev 部署好了', deployPromoteBlocks(id, tags));
        return;
      }
    }
  }

  async function finishStaging(id: string, tags: string[], keys: string[]): Promise<void> {
    const run = runOf(id)!;
    const issues: { key: string; title: string; status: string; url: string }[] = [];
    for (const key of keys) {
      const i = await d.jira?.getIssue(key).catch(() => undefined);
      if (!i || i.fields.status?.statusCategory?.key === 'done' || isFixedStage(i.fields.status?.name ?? '')) continue;
      issues.push({ key, title: i.fields.summary, status: i.fields.status?.name ?? '?', url: d.jira!.issueUrl(key) });
    }
    patchRun(id, { markIssues: issues.map((i) => i.key) });
    await d.ui.block(run.card, '✅ staging 部署好了', deployMarkStgBlocks(id, tags, issues));
  }

  function start(id: string, patch: Partial<DeployRun>): string {
    if (running) return '已经在部署了，等这次结束';
    patchRun(id, { ...patch, status: 'running' });
    running = step(id)
      .catch(async (err: unknown) => {
        patchRun(id, { status: 'waiting', skipPrecheck: true });
        const run = runOf(id);
        if (run) await d.ui.block(run.card, '❌ 部署出错', deployFailureBlocks(id, { env: run.envs[0] ?? '?', repo: '-', reason: errMsg(err) })).catch(() => undefined);
      })
      .finally(() => {
        running = undefined;
      });
    return '开始了，进度发在这个线程里';
  }

  return {
    async ask(force) {
      const all = await statuses();
      const lines: DeployLine[] = all
        .filter((s) => s.env.dev.pending.length || s.env.staging.pending.length)
        .map((s) => ({
          repo: s.repo.repo,
          branch: s.repo.branch,
          dev: s.env.dev.pending.length,
          staging: s.env.staging.pending.length,
          keys: commitKeys(s.env.staging.pending.map((c) => c.message)),
          ...(s.env.staging.tag ? { stagingTag: s.env.staging.tag } : {}),
        }));
      if (!lines.length) return force ? '✅ dev 和 staging 都是最新的，没有要部署的' : undefined;
      // 同一组分支头只主动问一次
      const heads = all.map((s) => `${s.repo.repo}@${s.head}`).join(',');
      if (!force && d.store.get().deploy?.askedHeads === heads) return undefined;
      const id = `d${Date.now().toString(36)}`;
      const card = await d.ui.card('🚀 要部署吗？', deployCardBlocks(id, lines));
      d.store.update((s) => {
        const dep = (s.deploy ??= {});
        dep.askedHeads = heads;
        const runs = (dep.runs ??= {});
        runs[id] = { at: new Date().toISOString(), card, envs: [], status: 'asked' };
        for (const old of Object.keys(runs).sort().slice(0, -20)) delete runs[old];
      });
      return undefined;
    },

    async act(id, action) {
      const run = runOf(id);
      if (!run) return '这张部署卡已经过期了';
      if (run.status === 'done' || run.status === 'stopped') {
        if (action !== 'markStg') return '这次部署已经结束了';
      }
      if (run.status === 'running') return '正在部署，等这次结束';
      switch (action) {
        case 'both':
        case 'dev':
          if (run.status !== 'asked') return '这张卡已经选过了';
          return start(id, { envs: action === 'both' ? ['dev', 'staging'] : ['dev'], devOnly: action === 'dev' });
        case 'promote':
          return start(id, { envs: ['staging'], devOnly: false, skipPrecheck: false });
        case 'go':
        case 'retry':
          if (run.status !== 'waiting') return '现在没有在等你决定';
          return start(id, { skipPrecheck: true });
        case 'skip':
        case 'stop':
          patchRun(id, { status: 'stopped' });
          return '好的，不部署了';
        case 'markStg': {
          const keys = run.markIssues ?? [];
          if (!keys.length || !d.jira) return '没有要改的单';
          const moved: string[] = [];
          const failed: string[] = [];
          for (const key of keys) {
            const r = await d.jira.transitionTo(key, 'In STG').catch(() => 'unavailable' as const);
            (r === 'moved' || r === 'already' ? moved : failed).push(key);
          }
          patchRun(id, { markIssues: [] });
          for (const key of moved) d.log(key, key, 'fyi', '部署到 staging 后改成 In STG');
          return `✅ ${moved.length} 个改成 In STG${failed.length ? `；${failed.join('、')} 没改成（工作流里没有到 In STG 的转换）` : ''}`;
        }
      }
    },

    async idle() {
      while (running) await running;
    },
  };
}
