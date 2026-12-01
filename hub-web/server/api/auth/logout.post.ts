import { defineEventHandler } from 'h3'
import { useHubSession } from '../../utils/session'

export default defineEventHandler(async (event) => {
  const session = await useHubSession(event)
  await session.clear()
  return { ok: true }
})
