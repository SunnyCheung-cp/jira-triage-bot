/** 解析 true / false 环境变量；没设或空值用默认值，其他值报错（config 会把它显示成可读的配置错误） */
export function boolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`应为 true 或 false，实际是 "${raw}"`);
}

/** 空字符串（`KEY=`）当作没设，好让 zod 的 default 生效 */
export function blankToUndefined(v: unknown): unknown {
  return typeof v === 'string' && !v.trim() ? undefined : v;
}
