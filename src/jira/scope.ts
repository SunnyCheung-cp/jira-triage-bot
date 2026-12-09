import { ISSUE_KEY_RE } from './webhook.js';

/** 实际轮询范围：原始范围（默认分配给我）再并上当前 release 主任务下没关闭的子任务 */
export function effectiveScope(base: string, releaseKey: string | undefined): string {
  if (!releaseKey) return base;
  if (!ISSUE_KEY_RE.test(releaseKey)) throw new Error(`任务号格式不对：${releaseKey}`);
  return `(${base}) OR (parent = ${releaseKey} AND statusCategory != Done)`;
}
