/** 统一 API 访问：401 自动跳登录页 */
export function useApi() {
  async function api<T>(url: string, opts?: Record<string, unknown>): Promise<T> {
    try {
      return await $fetch<T>(url, opts as never)
    } catch (err: unknown) {
      const e = err as { status?: number; statusCode?: number }
      const code = e?.status ?? e?.statusCode
      if (code === 401) {
        await navigateTo('/login')
      }
      throw err
    }
  }
  return { api }
}

/** 全局认证状态（登录页/顶栏共用） */
export function useAuth() {
  const user = useState<string | null>('auth-user', () => null)
  const authEnabled = useState<boolean>('auth-enabled', () => true)
  return { user, authEnabled }
}
