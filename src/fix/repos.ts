export interface RepoCheck {
  /** npx 之后的参数 */
  typecheck: string[];
}

export const REPO_CHECKS: Record<string, RepoCheck> = {
  'career-takes-web': { typecheck: ['--no-install', 'tsc', '-b'] },
  'career-jobs-web': { typecheck: ['--no-install', 'tsc', '--noEmit'] },
  'pathfinder-web': { typecheck: ['--no-install', 'tsc', '-b'] },
};

/** 返回仓库的基础分支环境变量名，例如 'pathfinder-web' → 'FIX_BASE_PATHFINDER_WEB' */
export function fixBaseEnvName(repo: string): string {
  return `FIX_BASE_${repo.toUpperCase().replace(/-/g, '_')}`;
}

/** 从环境变量解析出各仓库的基础分支 */
export function parseFixBases(env: Record<string, string | undefined>): Record<string, string> {
  const bases: Record<string, string> = {};
  for (const repo of Object.keys(REPO_CHECKS)) {
    const value = env[fixBaseEnvName(repo)];
    if (value) {
      bases[repo] = value;
    }
  }
  return bases;
}
