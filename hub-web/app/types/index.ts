// 与 hub 表结构对齐的前端独立类型（hub/src/migrate.ts 为事实源）

export type Platform = 'facebook' | 'x' | 'instagram' | 'threads' | 'youtube' | 'tiktok' | 'reddit'
export type CollectAction = 'account' | 'group' | 'post'
export type HubTaskStatus = 'queued' | 'dispatched' | 'succeeded' | 'success' | 'failed' | 'timeout' | 'canceled'

export const PLATFORMS: Platform[] = ['facebook', 'x', 'instagram', 'threads', 'youtube', 'tiktok', 'reddit']
export const ACTIONS: CollectAction[] = ['account', 'group', 'post']
export const TASK_STATUSES: HubTaskStatus[] = ['queued', 'dispatched', 'succeeded', 'success', 'failed', 'timeout', 'canceled']

export interface HubTask {
  /** 节点采集脚本版本（git commit，M2 契约；缺失时由 mock/代理层兜底） */
  script_version?: string | null
  /** 产物摘要（列表行图标用；字段名以 M2 定稿为准，当前 mock 兜底） */
  artifacts_hint?: { log?: boolean; screenshot?: boolean; result?: boolean } | null
  task_id: string
  source: 'plan' | 'job' | 'manual'
  plan_id: number | null
  target_id: number | null
  consumer: string | null
  external_id: string | null
  node_id: string | null
  platform: Platform
  action: CollectAction
  target_url: string
  affinity_node: string | null
  status: HubTaskStatus
  real_task_id: string | null
  error_code: string | null
  error_message: string | null
  submitted_at: number
  dispatched_at: number | null
  completed_at: number | null
  result?: { data?: unknown }
}

// ---- 任务产物 / 日志（M2 契约，2026-11-25）----

export type ArtifactKind = 'result' | 'log' | 'screenshot' | 'media'

export interface TaskArtifact {
  id: string | number
  kind: ArtifactKind
  url: string
  size: number
  created_at: number
}

export interface TaskLogResponse {
  text: string
  truncated: boolean
  total_lines: number
}

export interface HubTarget {
  id: number
  platform: Platform
  action: CollectAction
  target_url: string
  target_ref: string | null
  name: string | null
  account_id: number | null
  bound_node: string | null
  enabled: 0 | 1
  created_at: number
  updated_at: number
}

export interface HubPlan {
  id: number
  target_id: number
  interval_ms: number
  priority: number
  enabled: 0 | 1
  last_run_at: number | null
  next_run_at: number | null
  last_status: string | null
  last_task_id: string | null
  created_at: number
  updated_at: number
  platform?: Platform
  action?: CollectAction
  target_url?: string
  target_name?: string | null
}

export interface HubNode {
  node_id: string
  hostname: string | null
  version: string | null
  status: 'online' | 'offline'
  queue_depth: number
  last_heartbeat_at: number | null
  meta: { stats?: { today?: { total: number; success: number; failed: number }; days?: number } } | null
  created_at: number
  updated_at: number
}

export interface HubStats {
  ts: number
  total: number
  byStatus: Record<string, number>
  byPlatform: Record<string, number>
  bySource: Record<string, number>
  last24h: number
  trend: { date: string; total: number; ok: number; failed: number }[]
  nodes: { online: number; total: number }
  targets: { enabled: number }
  plans: { enabled: number }
}

export interface HubPost {
  id: number
  platform: Platform
  post_id: string
  group_ref: string | null
  url: string | null
  title: string | null
  content_text: string | null
  author_name: string | null
  author_url: string | null
  published_at: number | null
  media: unknown
  metrics: Record<string, number> | null
  first_seen_at: number
  last_updated_at: number
}

export interface HubProfile {
  id: number
  platform: Platform
  account_ref: string
  name: string | null
  username: string | null
  avatar_url: string | null
  stats: Record<string, number> | null
  first_seen_at: number
  last_updated_at: number
}

export interface HubGroup {
  id: number
  platform: Platform
  group_ref: string
  name: string | null
  member_count: number | null
  description: string | null
  cover_url: string | null
  first_seen_at: number
  last_updated_at: number
}

// ---- 节点状态同步 + 账号中心（2026-11-23）----

export interface HubAccount {
  id: number
  platform: string
  username: string | null
  display_name: string | null
  bound_node: string | null
  node_account_id: string | null
  login_status: string
  last_login_at: number | null
  last_check_at: number | null
  last_error: string | null
  has_password: 0 | 1 | null
  has_cookies: 0 | 1 | null
  login_method: string | null
  updated_at: number
}

export interface NodeState {
  node_id: string
  synced_at: number | null
  sync_error: Record<string, string> | null
  state: {
    accounts?: { accounts?: Record<string, unknown>[] }
    stats?: { data?: { days?: number; today?: { total: number; success: number; failed: number }; trend?: { date: string; total: number; success: number; failed: number }[] } }
    settings?: Record<string, unknown> | { settings: Record<string, unknown> }
    skills?: { skills?: { name?: string; description?: string }[] }
    scrapers?: { scrapers?: { platform: string; action: string; scripted: boolean; supported: boolean; kind: string }[] }
    aiFiles?: { files?: { file: string; size: number; updatedAt: string }[] }
  } | null
}

export interface LoginJob {
  id?: string
  status?: string
  error?: string | null
  accountId?: string
}
