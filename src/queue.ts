import { logger } from './logger.js';

/**
 * 串行任务队列：同一时间只跑一个任务，避免两个 Agent 同时改同一个仓库。
 * 同一个 key 已在排队时不会重复入队。
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Set<string>();

  enqueue(key: string, job: () => Promise<void>): boolean {
    if (this.pending.has(key)) return false;
    this.pending.add(key);
    this.tail = this.tail.then(async () => {
      this.pending.delete(key);
      try {
        await job();
      } catch (err) {
        logger.error({ err, key }, '队列任务失败');
      }
    });
    return true;
  }

  /** 等待当前队列全部执行完（测试用） */
  idle(): Promise<void> {
    return this.tail;
  }
}
