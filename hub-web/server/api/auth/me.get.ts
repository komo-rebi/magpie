import { defineEventHandler } from 'h3'
import { useHubSession, authEnabled } from '../../utils/session'

export default defineEventHandler(async (event) => {
  if (!authEnabled()) return { user: null, authEnabled: false }
  const session = await useHubSession(event)
  return { user: (session.data?.user as string | undefined) ?? null, authEnabled: true }
})
