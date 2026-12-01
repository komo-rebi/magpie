// 与 magpie-collector/contract 包的 schema 保持一致（前端独立类型，避免打包耦合）
export type TaskStatus = 'pending' | 'running' | 'retry' | 'success' | 'failed' | 'canceled'
export type CollectAction = 'account' | 'group' | 'post'
export type Platform = 'facebook' | 'x' | 'instagram' | 'threads' | 'youtube' | 'tiktok' | 'reddit'

export const TASK_STATUSES: TaskStatus[] = ['pending', 'running', 'retry', 'success', 'failed', 'canceled']
export const ACTIONS: CollectAction[] = ['account', 'group', 'post']
export const PLATFORMS: Platform[] = ['facebook', 'x', 'instagram', 'threads', 'youtube', 'tiktok', 'reddit']

export interface TaskError {
  code: string
  message: string
}

export interface Task {
  taskId: string
  platform: Platform
  action: CollectAction
  target: { url: string }
  engine: string
  priority: number
  status: TaskStatus
  retryCount: number
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  resultRef: string | null
  error: TaskError | null
}

export interface TaskListResponse {
  tasks: Task[]
  total: number
  limit: number
  offset: number
}

export interface Stats {
  total: number
  byStatus: Record<TaskStatus, number>
  byPlatform: Record<string, number>
}

export interface NodeHealth {
  ok: boolean
  db: boolean
  scheduler: string
  engine: string
}

export interface Artifact {
  id: string
  taskId: string
  kind: 'result' | 'screenshot' | 'network' | 'log' | string
  path: string
  sizeBytes: number | null
  createdAt: number
}
