import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Decision } from './types.js';

export interface IssueRecord {
  /** 最近一次处理过的 Jira updated 时间 */
  updated: string;
  summary: string;
  lastNotifiedAt?: string;
  decision?: Decision | 'pending';
  /** 对应 Slack 卡片位置，M3/M4 用来在线程里更新 */
  slack?: { channel: string; ts: string };
}

export interface State {
  myAccountId?: string;
  /** 上次成功轮询的开始时间（ISO） */
  lastPollAt?: string;
  issues: Record<string, IssueRecord>;
}

/**
 * 单用户、数据量很小，用 JSON 文件就够了（零依赖）。
 * 写入用"临时文件 + rename"，进程中途被杀也不会写坏文件。
 */
export class Store {
  private state: State;

  constructor(private readonly file: string) {
    this.state = this.read();
  }

  private read(): State {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<State>;
      return { issues: {}, ...parsed };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { issues: {} };
      throw new Error(`状态文件 ${this.file} 损坏，请检查或删除后重启：${String(err)}`);
    }
  }

  get(): Readonly<State> {
    return this.state;
  }

  update(mutate: (s: State) => void): void {
    mutate(this.state);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
  }
}
