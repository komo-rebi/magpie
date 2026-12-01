import { defineEventHandler, getRequestURL, createError, proxyRequest } from 'h3'
import { useHubSession, authEnabled } from '../../utils/session'
import { mockArtifactsHint, mockScriptVersion } from '../../utils/task-mock'

/**
 * hub API 反向代理（自管版，2026-11-23）
 * 不用 routeRules proxy 的原因：代理层可能绕过 server middleware（实测无 cookie 也能打通），
 * 认证必须在 handler 内部做，杜绝安全洞。
 * /hub-api/xxx → HUB_API_URL/api/xxx
 *
 * 2026-11-25 M3：GET /api/tasks（列表）与 GET /api/jobs/:id（详情）两处做
 * script_version / artifacts_hint 注入——仅在 hub 响应缺失该字段时兜底 mock
 * （M2 上线后 hub 返回真值，注入逻辑自动让路，零改动切换）。
 */
const HUB_BASE = process.env.HUB_API_URL ?? 'http://127.0.0.1:7430'

/** 给任务对象注入 mock 字段（仅当字段缺失/undefined） */
function injectMockFields(t: Record<string, unknown>): void {
  if (t.script_version === undefined) t.script_version = mockScriptVersion(String(t.task_id ?? ''))
  if (t.artifacts_hint === undefined) t.artifacts_hint = mockArtifactsHint(String(t.task_id ?? ''), t.status as string | undefined)
}

export default defineEventHandler(async (event) => {
  if (authEnabled()) {
    const session = await useHubSession(event)
    if (!session.data?.user) {
      throw createError({ statusCode: 401, statusMessage: 'unauthorized' })
    }
  }
  const url = getRequestURL(event)
  const targetPath = url.pathname.replace(/^\/hub-api/, '/api') + url.search

  // M3 兜底注入的两个端点：任务列表 / 任务详情
  const isTasksList = url.pathname === '/hub-api/tasks' && url.searchParams.has('limit')
  const isJobDetail = /^\/hub-api\/jobs\/[^/]+$/.test(url.pathname)
  if (isTasksList || isJobDetail) {
    try {
      const res = await $fetch.raw(HUB_BASE + targetPath, { ignoreResponseError: true, redirect: 'error' })
      if (res.status === 200 && res._data) {
        const data = res._data as Record<string, unknown>
        if (isTasksList && Array.isArray(data.tasks)) {
          for (const t of data.tasks) injectMockFields(t as Record<string, unknown>)
        } else if (isJobDetail && data.task_id) {
          injectMockFields(data)
        }
        return data
      }
      // 非 200（含 404）：走原始 proxyRequest 保持旧行为
    } catch { /* hub 不可达时降级直代理，报错照旧 */ }
  }

  return proxyRequest(event, HUB_BASE + targetPath, {
    fetchOptions: { redirect: 'error' }
  })
})
