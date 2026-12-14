import type { RepoStatus } from '../deploy/deploy.js';
import { envMismatch } from '../deploy/prechecks.js';
import { shanghaiDate } from '../digest/schedule.js';
import type { JiraIssue } from '../jira/types.js';
import type { State } from '../store.js';
import { isFixedStage } from './board.js';

/** 上线前检查：能自动核对的都核对一遍；生产部署永远手动，这里只提醒 */

export interface CheckItem {
  label: string;
  /** ok ✅ · bad ❌ · skip ⚪ 没检查 · info ℹ️ 只是提醒 */
  state: 'ok' | 'bad' | 'skip' | 'info';
  detail?: string;
}

export interface ChecklistDeps {
  status: () => Promise<RepoStatus[]>;
  /** 读某个环境、某个仓库的 env 文件（S3，只读）；读不到返回 undefined */
  readEnv: (env: 'staging' | 'prod', repo: 'career-takes-web' | 'pathfinder-web') => Promise<string | undefined>;
  /** 当前 release 的子任务 */
  children: () => Promise<JiraIssue[]>;
  /** 每个仓库指向 release 分支、还开着的 PR */
  openPrs: () => Promise<{ repo: string; prs: { number: number; title: string; url: string }[] }[]>;
  state: () => State;
  /** release 文档里 QA 用例的通过情况；没有文档返回 undefined。不传 = 不检查这一项 */
  qa?: () => Promise<import('../qa/cases.js').QaProgress | undefined>;
}

/** 大促的时间（staging 测试期间会改成测试日期，上线前要改回来） */
const SALE_WINDOW = ['VITE_NEW_YEAR_SALE_START_DATE', 'VITE_NEW_YEAR_SALE_END_DATE'];
const REPOS = ['career-takes-web', 'pathfinder-web'] as const;

export async function runChecklist(d: ChecklistDeps): Promise<CheckItem[]> {
  const items: CheckItem[] = [];

  const statuses = await d.status().catch(() => undefined);
  if (!statuses) items.push({ label: 'staging 已部署最新代码', state: 'skip', detail: '读不到 GitHub' });
  else {
    const behind = statuses.filter((s) => s.env.staging.pending.length);
    items.push(
      behind.length
        ? { label: 'staging 已部署最新代码', state: 'bad', detail: behind.map((s) => `${s.repo.repo} 落后 ${s.env.staging.pending.length} 个提交`).join('；') }
        : { label: 'staging 已部署最新代码', state: 'ok' },
    );
  }

  const env = Object.fromEntries(
    await Promise.all(
      (['staging', 'prod'] as const).flatMap((e) => REPOS.map(async (r) => [`${e}:${r}`, await d.readEnv(e, r).catch(() => undefined)] as const)),
    ),
  ) as Record<string, string | undefined>;
  const prodCt = env['prod:career-takes-web'];
  const prodPf = env['prod:pathfinder-web'];
  if (prodCt === undefined || prodPf === undefined) items.push({ label: '生产 env 两个仓库一致', state: 'skip', detail: '读不到 S3（本机没有 AWS 凭证）' });
  else {
    const diff = envMismatch(prodCt, prodPf);
    items.push(diff.length ? { label: '生产 env 两个仓库一致', state: 'bad', detail: diff.join('；') } : { label: '生产 env 两个仓库一致', state: 'ok' });
  }

  const back: string[] = [];
  let unknown = false;
  for (const r of REPOS) {
    const stg = env[`staging:${r}`];
    const prod = env[`prod:${r}`];
    if (stg === undefined || prod === undefined) {
      unknown = true;
      continue;
    }
    const diff = envMismatch(stg, prod, SALE_WINDOW);
    if (diff.length) back.push(`${r}：${diff.join('；')}`);
  }
  if (back.length) items.push({ label: 'staging 改回生产的大促时间', state: 'bad', detail: back.join('；') });
  else if (unknown) items.push({ label: 'staging 改回生产的大促时间', state: 'skip', detail: '读不到 S3（本机没有 AWS 凭证）' });
  else items.push({ label: 'staging 改回生产的大促时间', state: 'ok' });

  const children = await d.children().catch(() => undefined);
  if (!children) items.push({ label: 'release 子单都过了 QA', state: 'skip', detail: '读不到 Jira' });
  else {
    // QA PASSED 及之后、或者已关闭的才算过了
    const notYet = children.filter((i) => i.fields.status?.statusCategory?.key !== 'done' && !['qa passed', 'in prod', 'closed'].includes((i.fields.status?.name ?? '').toLowerCase()));
    items.push(
      notYet.length
        ? { label: 'release 子单都过了 QA', state: 'bad', detail: notYet.map((i) => `${i.key}（${i.fields.status?.name ?? '?'}）`).join('、') }
        : { label: 'release 子单都过了 QA', state: 'ok' },
    );
  }

  const prs = await d.openPrs().catch(() => undefined);
  if (!prs) items.push({ label: '没有没合并的 PR', state: 'skip', detail: '读不到 GitHub' });
  else {
    const open = prs.filter((p) => p.prs.length);
    items.push(
      open.length
        ? { label: '没有没合并的 PR', state: 'bad', detail: open.map((p) => `${p.repo} ${p.prs.length} 个（${p.prs.slice(0, 3).map((x) => `<${x.url}|#${x.number}>`).join(' ')}）`).join('；') }
        : { label: '没有没合并的 PR', state: 'ok' },
    );
  }

  const unmerged = Object.entries(d.state().issues).filter(([, r]) => r.fix?.status === 'pr_opened' && (r.fix.prUrls ?? []).some((u) => !r.fix!.followup?.merged[u] && !r.fix!.followup?.closed.includes(u)));
  items.push(
    unmerged.length
      ? { label: '机器人的修复 PR 都合并了', state: 'bad', detail: unmerged.map(([k]) => k).join('、') }
      : { label: '机器人的修复 PR 都合并了', state: 'ok' },
  );

  if (d.qa) {
    // 读文档 / 查 Jira 出错是「没检查」，和「没有文档」分开说
    const got = await d.qa().then(
      (p) => ({ p }),
      (err: unknown) => ({ err: err instanceof Error ? err.message : String(err) }),
    );
    if ('err' in got) items.push({ label: 'QA 用例都通过了', state: 'skip', detail: `没检查：${got.err}` });
    else if (!got.p) items.push({ label: 'QA 用例都通过了', state: 'bad', detail: '没找到这个 release 的文档（docs/releases/，开头写 Release: KEY），先跑 /release' });
    else {
      const p = got.p;
      const allPass = p.autoPass === p.auto && p.manualPass === p.manual && !p.without.length && !p.invalid.length;
      const detail = [
        `自动 ${p.autoPass} / ${p.auto} · 手动 ${p.manualPass} / ${p.manual}`,
        ...(p.failed.length ? [`${p.failed.join('、')} 没过`] : []),
        ...(p.invalid.length ? [`${p.invalid.join('、')} 格式不对，没法跑`] : []),
        ...(p.without.length ? [`${p.without.join('、')} 没有用例`] : []),
      ].join('；');
      items.push({ label: 'QA 用例都通过了', state: allPass ? 'ok' : 'bad', detail });
    }
  }

  items.push({ label: '生产部署', state: 'info', detail: '永远手动：确认以上都好了，再在 release 分支上打 prod-ct-v<日期> 的 tag' });
  return items;
}

const ICON: Record<CheckItem['state'], string> = { ok: '✅', bad: '❌', skip: '⚪', info: 'ℹ️' };
const DAY_MS = 86_400_000;

/** 上海日期之间差几天 */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export function renderChecklist(release: { key: string }, launchDate: string | undefined, items: CheckItem[], now: Date): string {
  const left = launchDate ? daysBetween(shanghaiDate(now), launchDate) : undefined;
  const when = launchDate ? ` · ${launchDate} 上线${left !== undefined && left >= 0 ? `（还有 ${left} 天）` : ''}` : '';
  const bad = items.filter((i) => i.state === 'bad').length;
  return [
    `📋 *${release.key} 上线检查*${when}`,
    ...items.map((i) => `${ICON[i.state]} ${i.label}${i.detail ? `：${i.detail}` : ''}`),
    '',
    bad ? `*还有 ${bad} 项没准备好*` : '*能自动检查的都准备好了*',
    ...(items.some((i) => i.state === 'skip') ? ['_⚪ 没检查的项要你自己确认_'] : []),
  ].join('\n');
}

/** 上线前 7、3、1 天的 10:00（上海）各提醒一次；错过了补最近的那次。返回要发的那一档 */
export function checklistReminderDue(launchDate: string, now: Date, sent: string[]): string | undefined {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' }).format(now));
  if (hour < 10) return undefined;
  const left = daysBetween(shanghaiDate(now), launchDate);
  if (left < 1) return undefined;
  const slot = [1, 3, 7].find((t) => left <= t);
  if (slot === undefined) return undefined;
  return sent.includes(String(slot)) ? undefined : String(slot);
}

