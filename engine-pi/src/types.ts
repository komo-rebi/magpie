import type { Action, EngineResult, Task } from '@magpie-collector/contract';

/**
 * Engine SPI v0（design/03-引擎扩展规范.md §1，M0 落地）。
 * 约束：
 * - 引擎不写库、不改任务状态，只返回 EngineResult（单写者 = server）。
 * - ctx.signal 触发时必须尽快退出，不得吞取消。
 * - 结果必须通过 contract zod schema 校验后才算成功。
 */
export interface EngineContext {
  /** data/raw/<taskId>/，截图等过程留档落这里 */
  workDir: string;
  /** 取消/超时信号 */
  signal: AbortSignal;
  timeoutMs: number;
}

export interface CollectorEngine {
  /** "pi" | "fingerprint-browser" | "mobile" ... */
  readonly name: string;
  readonly supportedActions: readonly Action[];
  run(task: Task, ctx: EngineContext): Promise<EngineResult>;
  /** 调度前探活；连不上 CDP → ok:false，任务留队列不报 failed（区分环境故障与采集失败） */
  health(): Promise<{ ok: boolean; detail?: string }>;
}

/** V1 引擎注册表：server 按任务 engine 字段分派 */
export type EngineRegistry = ReadonlyMap<string, CollectorEngine>;
