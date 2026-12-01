import { defineEventHandler, getRequestURL } from 'h3'
import { useHubSession, authEnabled } from '../utils/session'

const PUBLIC_PREFIXES = ['/api/auth/', '/hub-healthz', '/_nuxt', '/__nuxt', '/_icon', '/__iconify', '/favicon', '/robots.txt']  // hub-healthz 免登录：徽章状态不因会话过期而卡「检测中」

/** 全局认证网关：HUB_WEB_PASS 未设置 = 开发模式放行；已设置则除登录页/认证接口外全部拦 */
export default defineEventHandler(async (event) => {
  if (!authEnabled()) return
  const path = getRequestURL(event).pathname
  if (path === '/login' || PUBLIC_PREFIXES.some((p) => path.startsWith(p))) return

  const session = await useHubSession(event)
  if (session.data?.user) return

  if (path.startsWith('/hub-api')) {
    throw createError({ statusCode: 401, statusMessage: 'unauthorized' })
  }
  return sendRedirect(event, '/login', 302)
})
