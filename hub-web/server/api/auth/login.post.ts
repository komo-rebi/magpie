import { defineEventHandler, readBody, createError, setResponseStatus } from 'h3'
import { useHubSession, checkCredentials, authEnabled } from '../../utils/session'

/** 简易内存限流：每 IP 每分钟最多 10 次尝试 */
const attempts = new Map<string, { n: number; ts: number }>()

export default defineEventHandler(async (event) => {
  if (!authEnabled()) {
    throw createError({ statusCode: 503, statusMessage: 'auth disabled: HUB_WEB_PASS not set' })
  }
  const ip = getRequestIP(event, { xForwardedFor: true }) ?? 'unknown'
  const now = Date.now()
  const rec = attempts.get(ip)
  if (rec && now - rec.ts < 60_000 && rec.n >= 10) {
    throw createError({ statusCode: 429, statusMessage: 'too many attempts, wait a minute' })
  }
  attempts.set(ip, rec && now - rec.ts < 60_000 ? { n: rec.n + 1, ts: rec.ts } : { n: 1, ts: now })

  const body = (await readBody<{ username?: string; password?: string }>(event)) ?? {}
  if (!checkCredentials(String(body.username ?? ''), String(body.password ?? ''))) {
    throw createError({ statusCode: 401, statusMessage: 'invalid username or password' })
  }
  const session = await useHubSession(event)
  await session.update({ user: String(body.username), loginAt: now })
  setResponseStatus(event, 200)
  return { ok: true, user: String(body.username) }
})
