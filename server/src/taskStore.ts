import { and, asc, eq, inArray, or } from 'drizzle-orm';
import type { Action, Platform, TaskEnvelope, TaskStatus } from '@magpie-collector/contract';
import type { Db } from './db/index.js';
import type { TaskRow } from './db/schema.js';
import { task } from './db/schema.js';

const ACTIVE_STATUSES: TaskStatus[] = ['pending', 'running', 'retry'];

export function rowToEnvelope(row: TaskRow): TaskEnvelope {
  return {
    taskId: row.id,
    platform: row.platform as Platform,
    action: row.action as Action,
    target: { url: row.targetUrl },
    engine: 'pi',
    priority: row.priority,
    status: row.status as TaskStatus,
    retryCount: row.retryCount,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    resultRef: row.resultRef,
    error:
      row.errorCode != null && row.errorMessage != null
        ? { code: row.errorCode, message: row.errorMessage }
        : null,
  };
}

/**
 * 去重与幂等（docs/02 §6）：同 platform+action+target.url
 * - 活跃任务（pending/running/retry）恒复用；
 * - success 且完成时间在窗口内复用（30min 默认）；
 * - failed/canceled 不复用，可重新提交。
 * 命中返回该 taskId；未命中返回 null。
 */
export function findReusableTask(
  db: Db,
  key: { platform: Platform; action: Action; url: string },
  now: number,
  windowMs: number,
): string | null {
  const rows = db
    .select()
    .from(task)
    .where(
      and(
        eq(task.platform, key.platform),
        eq(task.action, key.action),
        eq(task.targetUrl, key.url),
        or(inArray(task.status, ACTIVE_STATUSES), eq(task.status, 'success')),
      ),
    )
    .orderBy(asc(task.createdAt))
    .all();

  for (const row of rows) {
    if (ACTIVE_STATUSES.includes(row.status as TaskStatus)) return row.id;
    if (row.status === 'success' && row.completedAt != null && now - row.completedAt <= windowMs) {
      return row.id;
    }
  }
  return null;
}

/**
 * CAS 状态写入：仅当当前状态与期望一致才更新（终态不可逆的兜底，
 * 对齐 crawl_job CAS 状态机经验）。返回是否生效。
 */
export function casUpdateStatus(
  db: Db,
  taskId: string,
  from: TaskStatus,
  to: TaskStatus,
  patch: { startedAt?: number; completedAt?: number; resultRef?: string } = {},
): boolean {
  const result = db
    .update(task)
    .set({ status: to, ...patch })
    .where(and(eq(task.id, taskId), eq(task.status, from)))
    .run();
  return result.changes > 0;
}

export function getTaskRow(db: Db, taskId: string): TaskRow | undefined {
  return db.select().from(task).where(eq(task.id, taskId)).get();
}
