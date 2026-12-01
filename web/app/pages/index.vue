<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { Stats, Task } from '~/types'

const UButton = resolveComponent('UButton')

useSeoMeta({ title: '总览' })

const submitOpen = ref(false)

const { data: stats, refresh: refreshStats } = await useFetch<Stats>('/api/stats', { lazy: true })
const { data: recent, refresh: refreshRecent } = await useFetch<{ tasks: Task[] }>('/api/tasks?limit=8', { lazy: true })
const { data: health, refresh: refreshHealth } = await useFetch<{ ok: boolean; db: boolean }>('/api/healthz', { lazy: true })

function refreshAll() {
  refreshStats()
  refreshRecent()
  refreshHealth()
}

// 30s 轮询刷新（M1 调度上线后任务会流转）
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  timer = setInterval(refreshAll, 30_000)
})
onUnmounted(() => clearInterval(timer))

const statusCards = computed(() => {
  const s = stats.value?.byStatus
  return [
    { label: '待执行', value: s?.pending ?? 0, icon: 'i-lucide-hourglass', to: '/tasks?status=pending' },
    { label: '执行中', value: s?.running ?? 0, icon: 'i-lucide-loader-circle', to: '/tasks?status=running' },
    { label: '成功', value: s?.success ?? 0, icon: 'i-lucide-circle-check', to: '/tasks?status=success' },
    { label: '失败', value: s?.failed ?? 0, icon: 'i-lucide-circle-x', to: '/tasks?status=failed' }
  ]
})

const platformRows = computed(() => {
  const by = stats.value?.byPlatform ?? {}
  const total = stats.value?.total ?? 0
  return Object.entries(by)
    .filter(([, n]) => n > 0)
    .map(([p, n]) => ({ platform: p, count: n, pct: total > 0 ? Math.round((n / total) * 100) : 0 }))
})

const columns: TableColumn<Task>[] = [
  {
    accessorKey: 'taskId',
    header: '任务',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col' }, [
        h(resolveComponent('NuxtLink'), {
          to: `/tasks/${row.original.taskId}`,
          class: 'font-medium text-highlighted hover:text-primary'
        }, () => shortId(row.original.taskId)),
        h('span', { class: 'text-xs text-muted truncate max-w-60' }, row.original.target.url)
      ])
  },
  { accessorKey: 'platform', header: '平台' },
  { accessorKey: 'action', header: '动作' },
  {
    accessorKey: 'status',
    header: '状态',
    cell: ({ row }) => h(TaskStatusBadge, { status: row.original.status })
  },
  {
    accessorKey: 'createdAt',
    header: '创建时间',
    cell: ({ row }) => h('span', { class: 'text-muted' }, fmtTime(row.original.createdAt))
  },
  {
    id: 'actions',
    header: '',
    cell: ({ row }) =>
      h(UButton, {
        icon: 'i-lucide-arrow-right',
        size: 'xs',
        variant: 'ghost',
        color: 'neutral',
        to: `/tasks/${row.original.taskId}`,
        'aria-label': '查看详情'
      })
  }
]
</script>

<template>
  <UDashboardPanel id="overview">
    <template #header>
      <UDashboardNavbar title="总览">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
        <template #right>
          <UButton icon="i-lucide-plus" label="提交任务" @click="submitOpen = true" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex flex-col gap-6">
        <!-- 状态统计卡 -->
        <div class="grid grid-cols-2 xl:grid-cols-4 gap-4">
          <UPageCard
            v-for="card in statusCards"
            :key="card.label"
            :to="card.to"
            variant="subtle"
            :ui="{ body: 'flex items-center gap-3' }"
          >
            <UIcon :name="card.icon" class="size-8 text-primary shrink-0" />
            <div>
              <div class="text-2xl font-bold text-highlighted">{{ card.value }}</div>
              <div class="text-xs text-muted">{{ card.label }}</div>
            </div>
          </UPageCard>
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <!-- 平台分布 -->
          <UPageCard title="平台分布" variant="subtle" :ui="{ body: 'flex flex-col gap-3' }">
            <div v-if="platformRows.length === 0" class="text-sm text-muted">暂无数据，提交第一个任务试试</div>
            <div v-for="row in platformRows" :key="row.platform" class="flex flex-col gap-1">
              <div class="flex justify-between text-sm">
                <span class="capitalize">{{ row.platform }}</span>
                <span class="text-muted">{{ row.count }}（{{ row.pct }}%）</span>
              </div>
              <UProgress :model-value="row.pct" size="sm" />
            </div>
          </UPageCard>

          <!-- 节点健康 -->
          <UPageCard title="采集节点" variant="subtle" :ui="{ body: 'flex flex-col gap-3' }">
            <div class="flex items-center gap-3">
              <UIcon
                :name="health?.ok ? 'i-lucide-monitor-check' : 'i-lucide-monitor-x'"
                class="size-8"
                :class="health?.ok ? 'text-success' : 'text-error'"
              />
              <div class="flex flex-col">
                <span class="font-medium text-highlighted">本机（单机节点）</span>
                <span class="text-xs text-muted">
                  server {{ health?.ok ? '在线' : '离线' }} · DB {{ health?.db ? '正常' : '异常' }}
                </span>
              </div>
            </div>
            <UButton to="/nodes" variant="soft" color="neutral" size="sm" label="节点详情" class="self-start" />
          </UPageCard>
        </div>

        <!-- 最近任务 -->
        <UCard :ui="{ header: 'flex items-center justify-between' }">
          <template #header>
            <span class="font-semibold text-highlighted">最近任务</span>
            <UButton to="/tasks" variant="ghost" color="neutral" size="sm" label="全部" trailing-icon="i-lucide-arrow-right" />
          </template>
          <UTable :data="recent?.tasks ?? []" :columns="columns" />
        </UCard>
      </div>
    </template>
  </UDashboardPanel>

  <SubmitTaskModal v-model:open="submitOpen" @submitted="refreshAll" />
</template>
