/**
 * GET /hub-api/tasks/:id/log?tail=500 → hub /api/tasks/:id/log（M2 契约）
 * M2 未就绪（hub 404）时兜底 mock；M2 上线后 hub 200 自动让路。
 * 返回 { text, truncated, total_lines }
 */
import { defineEventHandler, getRequestURL, createError, setResponseStatus } from 'h3'
import { useHubSession, authEnabled } from '../../../../utils/session'
import { mockLog } from '../../../../utils/task-mock'

const HUB_BASE = process.env.HUB_API_URL ?? 'http://127.0.0.1:7430'

export default defineEventHandler(async (event) => {
  if (authEnabled()) {
    const session = await useHubSession(event)
    if (!session.data?.user) {
      throw createError({ statusCode: 401, statusMessage: 'unauthorized' })
    }
  }
  const url = getRequestURL(event)
  const taskId = getRouterParam(event, 'id') as string
  const targetPath = url.pathname.replace(/^\/hub-api/, '/api') + url.search

  try {
    const res = await $fetch.raw(HUB_BASE + targetPath, { ignoreResponseError: true, redirect: 'error' })
    if (res.status === 200) return res._data
    if (res.status !== 404) {
      setResponseStatus(event, res.status)
      return res._data
    }
  } catch { /* hub 不可达也走 mock */ }

  // M2 节点上报链路未就绪（任务无日志）→ mock 演示（mockLog 首行带 [MOCK] 标注，真数据就绪后 200 自动让路）
  let ctx: Parameters<typeof mockLog>[1] = {}
  try {
    const t = await $fetch<{ status?: string; platform?: string; target_url?: string; error_code?: string; error_message?: string; completed_at?: number | null; submitted_at?: number }>(`${HUB_BASE}/api/jobs/${taskId}`, { ignoreResponseError: true })
    if (t) ctx = { status: t.status, platform: t.platform, targetUrl: t.target_url, errorCode: t.error_code, errorMessage: t.error_message, completedAt: t.completed_at, submittedAt: t.submitted_at }
  } catch { /* 忽略 */ }
  const tail = Number(url.searchParams.get('tail') ?? 500)
  return mockLog(taskId, ctx, Number.isFinite(tail) && tail > 0 ? tail : 500)
})
