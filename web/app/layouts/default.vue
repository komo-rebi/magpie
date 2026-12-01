<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'

const links = [
  {
    label: '总览',
    icon: 'i-lucide-layout-dashboard',
    to: '/'
  },
  {
    label: '采集任务',
    icon: 'i-lucide-list-checks',
    to: '/tasks'
  },
  {
    label: '采集资源',
    icon: 'i-lucide-database',
    to: '/resources'
  },
  {
    label: '账号管理',
    icon: 'i-lucide-users',
    to: '/accounts'
  },
  {
    label: '采集节点',
    icon: 'i-lucide-monitor',
    to: '/nodes'
  },
  {
    label: '设置',
    icon: 'i-lucide-settings',
    defaultOpen: true,
    type: 'trigger' as const,
    children: [
      {
        label: '代理',
        icon: 'i-lucide-network',
        to: '/settings/proxy'
      }
    ]
  }
] satisfies NavigationMenuItem[]
</script>

<template>
  <UDashboardGroup unit="rem">
    <UDashboardSidebar
      collapsible
      resizable
      :min-size="14"
      :default-size="16"
      :max-size="20"
      class="bg-elevated/25"
    >
      <template #header="{ collapsed }">
        <div class="flex items-center gap-2 min-w-0">
          <UIcon name="i-lucide-cpu" class="size-6 shrink-0 text-primary" />
          <span v-if="!collapsed" class="font-semibold truncate">采集平台</span>
        </div>
      </template>

      <template #default="{ collapsed }">
        <UNavigationMenu
          :collapsed="collapsed"
          :items="links"
          orientation="vertical"
          tooltip
        />
      </template>

      <template #footer="{ collapsed }">
        <div class="flex items-center gap-2 text-xs text-muted min-w-0">
          <UBadge color="neutral" variant="subtle" label="V1" />
          <span v-if="!collapsed" class="truncate">单机节点 · engine-pi</span>
        </div>
      </template>
    </UDashboardSidebar>

    <slot />
  </UDashboardGroup>
</template>
