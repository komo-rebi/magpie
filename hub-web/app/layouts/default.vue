<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'

const links = [
  { label: '总览', icon: 'i-lucide-layout-dashboard', to: '/' },
  { label: '采集任务', icon: 'i-lucide-list-checks', to: '/tasks' },
  { label: '采集目标', icon: 'i-lucide-crosshair', to: '/targets' },
  { label: '采集计划', icon: 'i-lucide-calendar-clock', to: '/plans' },
  { label: '采集用例', icon: 'i-lucide-flask-conical', to: '/test-cases' },
  { label: '采集脚本', icon: 'i-lucide-file-code', to: '/scripts' },
  { label: '巡检报告', icon: 'i-lucide-heart-pulse', to: '/test-runs' },
  { label: '采集数据', icon: 'i-lucide-database', to: '/data' },
  { label: '账号中心', icon: 'i-lucide-key-round', to: '/accounts' },
  { label: '采集节点', icon: 'i-lucide-monitor', to: '/nodes' }
]

// 会话守卫：会话过期时数据请求会 401 静默失败（页面空但不跳转）——进页面即校验，过期立即送回登录页
const checkSession = async () => {
  try {
    const me = await $fetch<{ user?: unknown }>('/api/auth/me')
    if (!me?.user) await navigateTo('/login')  // me 接口过期时返回 {user:null} 而非 401
  } catch (e) {
    const code = (e as { status?: number })?.status
    if (code === 401) await navigateTo('/login')
  }
}
onMounted(() => {
  checkSession()
  setInterval(checkSession, 60_000)
}) satisfies NavigationMenuItem[]

const { user, authEnabled } = useAuth()

onMounted(async () => {
  try {
    const me = await $fetch<{ user: string | null; authEnabled: boolean }>('/api/auth/me')
    user.value = me.user
    authEnabled.value = me.authEnabled
  } catch {
    authEnabled.value = true
  }
})

async function logout() {
  await $fetch('/api/auth/logout', { method: 'POST' }).catch(() => {})
  user.value = null
  await navigateTo('/login')
}
</script>

<template>
  <UDashboardGroup unit="rem">
    <UDashboardSidebar collapsible resizable :min-size="12" :default-size="14" :max-size="20">
      <template #header="{ collapsed }">
        <div class="flex items-center gap-2 min-w-0">
          <span class="brand-mark size-7 shrink-0"><UIcon name="i-lucide-satellite-dish" class="size-4" /></span>
          <span v-if="!collapsed" class="font-semibold text-highlighted truncate">Magpie 采集中心</span>
        </div>
      </template>

      <template #default="{ collapsed }">
        <UNavigationMenu :collapsed="collapsed" orientation="vertical" :items="links" />

        <div v-if="!collapsed" class="mt-auto">
          <USeparator type="dashed" class="mb-2" />
          <div class="px-2 py-1 text-xs text-muted space-y-1">
            <div class="flex items-center gap-1.5">
              <UIcon name="i-lucide-server" class="size-3.5" />
              <span>hub · 127.0.0.1:7430</span>
            </div>
            <div class="flex items-center gap-1.5">
              <UIcon name="i-lucide-shield-check" class="size-3.5" />
              <span>{{ authEnabled ? '登录已启用' : '开发模式（未启用登录）' }}</span>
            </div>
          </div>
        </div>
      </template>

      <template #footer="{ collapsed }">
        <div v-if="!collapsed && user" class="flex items-center gap-2 w-full">
          <UAvatar :text="user.slice(0, 1).toUpperCase()" size="xs" />
          <span class="text-sm text-muted truncate flex-1">{{ user }}</span>
          <UColorModeButton size="xs" color="neutral" variant="ghost" />
          <UButton icon="i-lucide-log-out" color="neutral" variant="ghost" size="xs" title="退出登录" @click="logout" />
        </div>
        <div v-if="collapsed" class="flex flex-col items-center gap-1">
          <UColorModeButton size="xs" color="neutral" variant="ghost" />
          <UButton v-if="user" icon="i-lucide-log-out" color="neutral" variant="ghost" size="xs" title="退出登录" @click="logout" />
        </div>
      </template>
    </UDashboardSidebar>

    <UDashboardPanel id="main-panel">
      <template #header>
        <UDashboardNavbar title="Magpie 采集中心">
          <template #leading>
            <UDashboardSidebarCollapse />
          </template>
          <template #right>
            <UColorModeButton size="xs" color="neutral" variant="ghost" />
            <UButton v-if="user" icon="i-lucide-log-out" color="neutral" variant="ghost" size="xs" title="退出登录" @click="logout" />
          </template>
        </UDashboardNavbar>
      </template>
      <template #body>
        <slot />
      </template>
    </UDashboardPanel>
  </UDashboardGroup>
</template>
