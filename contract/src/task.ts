import { z } from 'zod';
import { ActionSchema, PlatformSchema, type Action, type Platform } from './platform.js';

export const TASK_STATUSES = [
  'pending',
  'running',
  'retry',
  'success',
  'failed',
  'canceled',
] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
});
export type TaskError = z.infer<typeof TaskErrorSchema>;

/** V1 统一用 URL 定位目标；id 类 target V1.1 引入 */
export const TaskTargetSchema = z.object({
  url: z.url(),
});

/** 优先级 1~5（3 默认）：M3 起调度按此排序 */
export const PrioritySchema = z.number().int().min(1).max(5);
export type Priority = z.infer<typeof PrioritySchema>;
export const DEFAULT_PRIORITY = 3;

/** 任务 ID 可读化缩写（fb-post-20261029-201530-p3-7k2x） */
export const PLATFORM_ABBR: Record<Platform, string> = {
  facebook: 'fb',
  x: 'x',
  instagram: 'ig',
  threads: 'th',
  youtube: 'yt',
  tiktok: 'tt',
  reddit: 'rd',
};
export const ACTION_ABBR: Record<Action, string> = {
  account: 'acct',
  post: 'post',
  group: 'grp',
};

/** 任务信封：server 生成并持有唯一事实，引擎只读 */
export const TaskEnvelopeSchema = z.object({
  taskId: z.string().min(1),
  platform: PlatformSchema,
  action: ActionSchema,
  target: TaskTargetSchema,
  /** V1 固定 pi；未来 fingerprint-browser / mobile 同字段扩展 */
  engine: z.literal('pi'),
  priority: PrioritySchema,
  status: TaskStatusSchema,
  retryCount: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  completedAt: z.number().int().nullable(),
  /** success 时指向 data/raw/<taskId>/result.json（相对 data/） */
  resultRef: z.string().nullable(),
  error: TaskErrorSchema.nullable(),
});
export type TaskEnvelope = z.infer<typeof TaskEnvelopeSchema>;

/** 设计文档中以 Task 指代信封 */
export type Task = TaskEnvelope;

/**
 * 状态机（设计 docs/02 §2 / 里程碑 M0）：
 *   pending → running | canceled
 *   running → success | failed | retry | canceled
 *   retry   → pending（到期重排，retryCount 由 server 递增）
 *   failed  → pending（仅手工 retry：M3 CLI，引擎不得自动触发）
 *   success / canceled 为终态
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['running', 'canceled'],
  running: ['success', 'failed', 'retry', 'canceled'],
  retry: ['pending', 'canceled'],
  success: [],
  failed: ['pending'],
  canceled: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`illegal task transition: ${from} -> ${to}`);
  }
}

/** 终态不可逆（对齐 crawl_job CAS 状态机经验）：迟到回传不得翻转 */
export function isFinalStatus(status: TaskStatus): boolean {
  return status === 'success' || status === 'canceled';
}
