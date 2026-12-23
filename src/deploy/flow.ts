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

/** 卡片发出时记下的部署对象：之后只部署这些提交，不会带上点按钮之前新合并的 */
export interface SnapshotTarget {
  repo: DeployRepo;
  sha: string;
  /** 这次的提交会改变页面（只改文档时冒烟检查不等 JS 文件名变） */
  changed: boolean;
  prevTag?: string;
}

export interface DeployRun {
  at: string;
  /** 部署卡（进度发在它的线程里） */
  card: MessageRef;
  /** 每个环境要部署的提交（卡片发出时的快照） */
  targets: Partial<Record<DeployEnv, SnapshotTarget[]>>;
  /** 每个环境这次带上的任务号 */
  keys: Partial<Record<DeployEnv, string[]>>;
  /** 还要部署的环境（按顺序） */
  envs: DeployEnv[];
  /** 只发 dev：部署完问要不要推到 staging */
  devOnly?: boolean;
  /** 当前环境跳过预检（你看过预检问题点了继续 / 重试） */
  skipPrecheck?: boolean;
  /** 上次失败在哪一步（冒烟失败后重试时，页面可能已经是新的） */
  failed?: { env: DeployEnv; stage: 'tag' | 'ci' | 'smoke' | 'interrupted' };
  /** 预检得到的 typecheck 错误数：这个环境部署成功后才当成新的基线 */
  pendingErrors?: Record<string, number>;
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
  /** 你的 Jira accountId：部署后只列你的单 */
  myAccountId: () => string | undefined;
  log: (key: string, title: string, kind: AutopilotLogEntry['kind'], text: string, url?: string) => void;
  /** 上海时区的今天（tag 名里的日期） */
  date: () => string;
  /** staging 部署成功后跑（E2E 埋点检查），结果发在部署线程里 */
  afterStaging?: (thread: MessageRef, tags: string[]) => Promise<void>;
}

/** again = 没做成，卡片上的按钮留着可以再点 */
export type DeployActResult = string | { text: string; again: true };

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const again = (text: string) => ({ text, again: true as const });

/**
 * 部署流程：问你 → 预检 → dev → staging → 列出还没到 In STG 的单。每一步需要你拍板的地方都是一张卡片；
 * 同一时间只跑一个部署；只部署卡片发出时的那些提交。状态存在 state.deploy.runs，重启后卡片按钮还能接着用。
 */
export function createDeployFlow(d: FlowDeps): {
  ask(force: boolean): Promise<string | undefined>;
  act(id: string, action: DeployAction): Promise<DeployActResult>;
  /** 启动时调用：上次进程退出时还在跑的部署改成等你决定 */
  resetInterrupted(): Promise<void>;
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

  async function step(id: string): Promise<void> {
    for (;;) {
      const run = runOf(id);
      if (!run || run.status !== 'running') return;
      const env = run.envs[0];
      if (!env) {
        patchRun(id, { status: 'done' });
        return;
      }
      const snap = run.targets[env] ?? [];
      const retryAfterSmoke = run.failed?.env === env && run.failed.stage === 'smoke';
      const targets: (DeployTarget & { prevTag?: string })[] = snap.map((t) => ({
        repo: t.repo,
        sha: t.sha,
        // 冒烟失败后重试：页面可能已经换成新的了，不再等 JS 文件名变
        expectChange: t.changed && !retryAfterSmoke,
        ...(t.prevTag ? { prevTag: t.prevTag } : {}),
      }));
      let tags: string[] = [];
      if (!targets.length) {
        await d.ui.say(run.card, `ℹ️ ${env} 卡片发出时就是最新的，跳过`);
      } else {
        if (!run.skipPrecheck) {
          const pre = await d.precheck(env, targets, d.store.get().deploy?.errors ?? {});
          patchRun(id, { pendingErrors: pre.errors });
          if (pre.problems.length) {
            patchRun(id, { status: 'waiting' });
            await d.ui.block(run.card, `⚠️ ${env} 预检有问题`, deployPrecheckBlocks(id, env, pre.problems, pre.notes));
            return;
          }
          if (pre.notes.length) await d.ui.say(run.card, `🔍 ${env} 预检通过：${pre.notes.join(' · ')}`);
        }
        const result = await d.deployEnv(env, targets, (t) => d.ui.say(run.card, t));
        if (!result.ok) {
          const explanation = result.log ? await d.explain?.({ ...result, env }).catch(() => undefined) : undefined;
          patchRun(id, { status: 'waiting', skipPrecheck: true, failed: { env, stage: result.stage } });
          await d.ui.block(run.card, `❌ ${env} 部署没成功`, deployFailureBlocks(id, { env, ...result, ...(explanation ? { explanation } : {}) }));
          d.log('#deploy', `${env} 部署`, 'failed', `${result.repo}：${result.reason}`, result.url);
          return;
        }
        tags = result.tags.map((t) => t.tag);
        // 部署成功了，这次的 typecheck 错误数才当成下次的基线
        const errors = runOf(id)?.pendingErrors;
        if (errors) d.store.update((s) => void ((s.deploy ??= {}).errors = { ...s.deploy.errors, ...errors }));
        const keys = run.keys[env] ?? [];
        d.log('#deploy', `${env} 部署`, 'fyi', `部署好了：${tags.join('、')}${keys.length ? `（${keys.join('、')}）` : ''}`);
        if (env === 'staging') {
          await finishStaging(id, tags, keys);
          await d.afterStaging?.(run.card, tags).catch((err: unknown) => d.ui.say(run.card, `⚠️ E2E 没跑成：${errMsg(err)}`));
        }
      }
      const rest = run.envs.slice(1);
      patchRun(id, { envs: rest, skipPrecheck: false, failed: undefined, pendingErrors: undefined });
      if (env === 'dev' && !rest.length && run.devOnly) {
        patchRun(id, { status: 'waiting' });
        await d.ui.block(run.card, '✅ dev 部署好了', deployPromoteBlocks(id, tags));
        return;
      }
    }
  }

  async function finishStaging(id: string, tags: string[], keys: string[]): Promise<void> {
    const run = runOf(id)!;
    const me = d.myAccountId();
    const issues: { key: string; title: string; status: string; url: string }[] = [];
    for (const key of keys) {
      const i = await d.jira?.getIssue(key).catch(() => undefined);
      if (!i || i.fields.status?.statusCategory?.key === 'done' || isFixedStage(i.fields.status?.name ?? '')) continue;
      // 只改你的单：同事的单由他们自己改
      if (me && i.fields.assignee?.accountId !== me) continue;
      issues.push({ key, title: i.fields.summary, status: i.fields.status?.name ?? '?', url: d.jira!.issueUrl(key) });
    }
    patchRun(id, { markIssues: issues.map((i) => i.key) });
    await d.ui.block(run.card, '✅ staging 部署好了', deployMarkStgBlocks(id, tags, issues));
  }

  function start(id: string, patch: Partial<DeployRun>): DeployActResult {
    if (running) return again('⏳ 已经在部署了，等这次结束再点');
    patchRun(id, { ...patch, status: 'running' });
    running = step(id)
      .catch(async (err: unknown) => {
        const run = runOf(id);
        patchRun(id, { status: 'waiting', skipPrecheck: true, ...(run?.envs[0] ? { failed: { env: run.envs[0], stage: 'tag' as const } } : {}) });
        if (run) await d.ui.block(run.card, '❌ 部署出错', deployFailureBlocks(id, { env: run.envs[0] ?? '?', repo: '-', reason: errMsg(err) })).catch(() => undefined);
      })
      .finally(() => {
        running = undefined;
      });
    return '开始了，进度发在这个线程里';
  }

  /** 卡片发出后分支又有新提交：说一声，这次只部署卡片上的 */
  async function noteMoved(id: string): Promise<void> {
    const run = runOf(id)!;
    const snap = [...(run.targets.dev ?? []), ...(run.targets.staging ?? [])];
    const now = await Promise.all(d.repos().map((r) => d.status(r).catch(() => undefined)));
    const moved = now.filter((s) => s && snap.some((t) => t.repo.repo === s.repo.repo && t.sha !== s.head));
    if (moved.length) await d.ui.say(run.card, `ℹ️ ${moved.map((s) => s!.repo.repo).join('、')} 在卡片发出后又有新提交：这次只部署卡片上的提交，新的下次再发`);
  }

  return {
    async ask(force) {
      const all = await Promise.all(d.repos().map((r) => d.status(r)));
      const behind = all.filter((s) => s.env.dev.pending.length || s.env.staging.pending.length);
      if (!behind.length) return force ? '✅ dev 和 staging 都是最新的，没有要部署的' : undefined;
      // 同一组分支头只主动问一次
      const heads = all.map((s) => `${s.repo.repo}@${s.head}`).join(',');
      if (!force && d.store.get().deploy?.askedHeads === heads) return undefined;
      const lines: DeployLine[] = behind.map((s) => ({
        repo: s.repo.repo,
        branch: s.repo.branch,
        dev: s.env.dev.pending.length,
        staging: s.env.staging.pending.length,
        keys: commitKeys(s.env.staging.pending.map((c) => c.message)),
        ...(s.env.staging.tag ? { stagingTag: s.env.staging.tag } : {}),
        ...(s.localVsRemote ? { localVsRemote: s.localVsRemote } : {}),
        ...(s.localDiff ? { localDiff: s.localDiff } : {}),
      }));
      const snapshot = (e: DeployEnv): SnapshotTarget[] =>
        all.filter((s) => s.env[e].pending.length).map((s) => ({ repo: s.repo, sha: s.head, changed: s.env[e].changed, ...(s.env[e].tag ? { prevTag: s.env[e].tag } : {}) }));
      const keysOf = (e: DeployEnv) => commitKeys(all.flatMap((s) => s.env[e].pending.map((c) => c.message)));
      const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const card = await d.ui.card('🚀 要部署吗？', deployCardBlocks(id, lines));
      d.store.update((s) => {
        const dep = (s.deploy ??= {});
        dep.askedHeads = heads;
        const runs = (dep.runs ??= {});
        runs[id] = {
          at: new Date().toISOString(),
          card,
          targets: { dev: snapshot('dev'), staging: snapshot('staging') },
          keys: { dev: keysOf('dev'), staging: keysOf('staging') },
          envs: [],
          status: 'asked',
        };
        for (const old of Object.keys(runs).sort((a, b) => runs[a]!.at.localeCompare(runs[b]!.at)).slice(0, -20)) delete runs[old];
      });
      return undefined;
    },

    async act(id, action) {
      const run = runOf(id);
      if (!run) return '这张部署卡已经过期了';
      if ((run.status === 'done' || run.status === 'stopped') && action !== 'markStg') return '这次部署已经结束了';
      if (run.status === 'running' && action !== 'markStg') return again('⏳ 正在部署，等这次结束');
      switch (action) {
        case 'dev':
        case 'staging': {
          if (run.status !== 'asked') return '这张卡已经选过了';
          // 每次只发一个环境；发完 dev 会问要不要再推到 staging
          const r = start(id, { envs: [action], devOnly: action === 'dev' });
          if (typeof r === 'string') void noteMoved(id).catch(() => undefined);
          return r;
        }
        case 'promote':
          if (run.status !== 'waiting') return '现在没有在等你决定';
          return start(id, { envs: ['staging'], devOnly: false, skipPrecheck: false });
        case 'go':
        case 'retry':
          if (run.status !== 'waiting') return '现在没有在等你决定';
          return start(id, { skipPrecheck: true });
        case 'skip':
        case 'stop':
          patchRun(id, { status: 'stopped', pendingErrors: undefined });
          return '好的，不部署了';
        case 'markStg': {
          const keys = run.markIssues ?? [];
          if (!keys.length || !d.jira) return '没有要改的单';
          patchRun(id, { markIssues: [] });
          const moved: string[] = [];
          const failed: string[] = [];
          for (const key of keys) {
            const r = await d.jira.transitionTo(key, 'In STG').catch(() => 'unavailable' as const);
            (r === 'moved' || r === 'already' ? moved : failed).push(key);
          }
          for (const key of moved) d.log(key, key, 'fyi', '部署到 staging 后改成 In STG');
          return `✅ ${moved.length} 个改成 In STG${failed.length ? `；${failed.join('、')} 没改成（工作流里没有到 In STG 的转换）` : ''}`;
        }
      }
    },

    async resetInterrupted() {
      const runs = Object.entries(d.store.get().deploy?.runs ?? {}).filter(([, r]) => r.status === 'running');
      for (const [id, r] of runs) {
        const env = r.envs[0];
        patchRun(id, { status: 'waiting', skipPrecheck: true, ...(env ? { failed: { env, stage: 'interrupted' as const } } : {}) });
        await d.ui
          .block(r.card, '❌ 部署中断', deployFailureBlocks(id, { env: env ?? '?', repo: '-', reason: '机器人重启，部署中断了（tag 可能已经打了）。重试会在同一个提交上打新 tag 重新部署' }))
          .catch(() => undefined);
      }
    },

    async idle() {
      while (running) await running;
    },
  };
}
