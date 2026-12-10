import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildBrief, linkifyCode } from '../src/fix/brief.js';
import type { TriageSummary } from '../src/types.js';

const t: TriageSummary & { reportFile?: string } = {
  issueKey: 'B2C-5102', title: 'Paywall X on mobile <sheet>', issueType: 'Bug', priority: 'P2', status: 'In Progress', trigger: 'x',
  symptom: 's', rootCause: '`PaywallModal.tsx:123` 共用 needsCloseDelay；见 pathfinder-web/src/components/MobileBottomSheet.tsx:226',
  fixPlan: '只改手机全屏页', impact: '手机端 payment_history', recommendation: 'fix', recommendationReason: 'w',
  effort: 'S', risk: '低', confidence: '高', affectedRepos: ['pathfinder-web'], openQuestions: ['桌面端要不要一起改？'],
  fixOptions: [
    { title: '只改手机全屏页', approach: 'sheet 上 payment_history 立即显示 X', files: ['pathfinder-web/src/components/PaywallModal.tsx:204'], tradeoffs: '范围最小', recommended: true },
    { title: '去掉 payment_history 延迟', approach: '从 needsCloseDelay 删掉', files: ['pathfinder-web/src/components/PaywallModal.tsx:123'], tradeoffs: '桌面端也变', recommended: false },
  ],
  sensitive: true,
  reportFile: '/data/reports/r.md',
};
const opts = { repoSlug: (r: string) => (r === 'pathfinder-web' ? 'elmtree-askmo/pathfinder-web' : undefined), base: () => 'release/new-years-sale', briefPath: '/data/briefs/B2C-5102.md' };

describe('linkifyCode', () => {
  it('仓库/路径:行 和单仓库时的 路径:行 都转成 GitHub 链接', () => {
    const out = linkifyCode('见 pathfinder-web/src/a.tsx:12 和 `Modal.tsx:3-5`，以及 README', ['pathfinder-web'], opts, 'slack');
    assert.match(out, /<https:\/\/github\.com\/elmtree-askmo\/pathfinder-web\/blob\/release\/new-years-sale\/src\/a\.tsx#L12\|pathfinder-web\/src\/a\.tsx:12>/);
    assert.match(out, /<https:\/\/github\.com\/elmtree-askmo\/pathfinder-web\/search\?q=Modal\.tsx\|Modal\.tsx:3-5>/, '只有文件名时链到仓库内搜索');
    assert.match(out, /README$/);
  });

  it('不认识的仓库、多仓库时的裸路径不加链接', () => {
    assert.equal(linkifyCode('other/src/a.ts:1', ['pathfinder-web'], opts, 'slack'), 'other/src/a.ts:1');
    assert.equal(linkifyCode('src/a.ts:1', ['pathfinder-web', 'career-takes-web'], opts, 'slack'), 'src/a.ts:1');
  });

  it('markdown 格式', () => {
    assert.equal(linkifyCode('pathfinder-web/src/a.ts:2', ['pathfinder-web'], opts, 'markdown'), '[pathfinder-web/src/a.ts:2](https://github.com/elmtree-askmo/pathfinder-web/blob/release/new-years-sale/src/a.ts#L2)');
  });
});

describe('buildBrief', () => {
  it('原因、推荐改法和备选、文件、待确认、跨仓库提醒、Claude Code 开头', () => {
    const b = buildBrief(t, opts);
    assert.match(b.slack, /📝 \*B2C-5102 交接简报\* Paywall X on mobile &lt;sheet&gt;/);
    assert.match(b.slack, /\*原因\*/);
    assert.match(b.slack, /\*推荐改法\*：只改手机全屏页 — sheet 上 payment_history 立即显示 X/);
    assert.match(b.slack, /\*备选\*[\s\S]*去掉 payment_history 延迟 — 从 needsCloseDelay 删掉（桌面端也变）/);
    assert.match(b.slack, /PaywallModal\.tsx#L204/);
    assert.match(b.slack, /桌面端要不要一起改/);
    assert.match(b.slack, /⚠️ 碰到付费墙/);
    assert.match(b.slack, /claude '\/ticket B2C-5102 /);
    assert.match(b.slack, /\/data\/briefs\/B2C-5102\.md/);
    assert.match(b.markdown, /^# B2C-5102 交接简报/);
    assert.match(b.markdown, /\[pathfinder-web\/src\/components\/MobileBottomSheet\.tsx:226\]\(https:/);
  });

  it('没有结构化方案时用 fixPlan', () => {
    const b = buildBrief({ ...t, fixOptions: undefined, sensitive: false, affectedRepos: ['pathfinder-web', 'career-takes-web'] }, opts);
    assert.match(b.slack, /\*推荐改法\*：只改手机全屏页/);
    assert.match(b.slack, /⚠️ 跨仓库：pathfinder-web、career-takes-web 都要改/);
  });
});

describe('Claude Code 开头不能被 shell 执行', () => {
  it('标题和路径里的 $() 反引号 引号 都不会跑出单引号', () => {
    const evil = { ...t, fixOptions: [{ title: `x'; rm -rf ~; echo '$(whoami) \`id\` "q"`, approach: 'a', files: [], tradeoffs: '', recommended: true }] };
    const b = buildBrief(evil, { ...opts, briefPath: "/data/briefs/it's.md" });
    const line = b.markdown.split('\n').find((l) => l.startsWith('claude '))!;
    assert.match(line, /^claude '[^']*'$/, '整行只有一对单引号');
    assert.doesNotMatch(line, /[`$"\\]/);
  });
});
