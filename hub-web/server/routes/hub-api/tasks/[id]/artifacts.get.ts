/**
 * GET /hub-api/tasks/:id/artifacts → hub /api/tasks/:id/artifacts（M2 契约）
 * M2 未就绪（hub 404）时兜底 mock；M2 上线后 hub 200 自动让路。
 * 返回 { artifacts: [{id, kind, url, size, created_at}] }
 */
import { defineEventHandler, getRequestURL, createError, getResponseStatus, setResponseStatus } from 'h3'
import { useHubSession, authEnabled } from '../../../../utils/session'
import { mockArtifacts } from '../../../../utils/task-mock'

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

  // 任务上下文（状态/时间）——mock 与空产物补齐都用
  let ctx: { status?: string; completedAt?: number | null; submittedAt?: number } = {}
  try {
    const t = await $fetch<{ status?: string; completed_at?: number | null; submitted_at?: number }>(`${HUB_BASE}/api/jobs/${taskId}`, { ignoreResponseError: true })
    if (t) ctx = { status: t.status, completedAt: t.completed_at, submittedAt: t.submitted_at }
  } catch { /* 忽略 */ }

  try {
    const res = await $fetch.raw(HUB_BASE + targetPath, { ignoreResponseError: true, redirect: 'error' })
    if (res.status === 200) {
      const body = res._data as { artifacts?: Array<{ id: string | number; kind: string; url: string; size: number; created_at: number }> } | undefined
      // M2 已部署但产物为空（节点上报链路未就绪）→ 补演示产物（url 带 /mock-shots/ 一眼可辨）
      if (body && Array.isArray(body.artifacts) && body.artifacts.length === 0) {
        return { taskId, artifacts: mockArtifacts(taskId, ctx) }
      }
      return res._data // 有真产物，透传
    }
    if (res.status !== 404) {
      setResponseStatus(event, res.status)
      return res._data
    }
  } catch { /* hub 不可达也走 mock，保证前端可用 */ }

  // M2 未部署：兜底 mock
  return { taskId, artifacts: mockArtifacts(taskId, ctx) }
})
