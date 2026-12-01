<script setup lang="ts">
import type { NodeHealth } from '~/types'

useSeoMeta({ title: '采集节点' })

const { data: health, refresh } = await useFetch<NodeHealth>('/api/healthz', { lazy: true })

// 5s 轮询探活
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  timer = setInterval(refresh, 5_000)
})
onUnmounted(() => clearInterval(timer))

const checkedAt = ref<number | null>(null)
watch(health, () => (checkedAt.value = Date.now()))

const rows = computed(() => [
  { label: 'Server 服务', value: health.value?.ok ? '在线' : '离线', ok: health.value?.ok },
  { label: 'SQLite 存储', value: health.value?.db ? '正常' : '异常', ok: health.value?.db },
  { label: '调度器', value: 'M1 接入', ok: null },
  { label: '采集引擎（engine-pi）', value: 'M1 接入', ok: null }
])
</script>

<template>
  <UDashboardPanel id="nodes">
    <template #header>
      <UDashboardNavbar title="采集节点">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
        <template #right>
          <span v-if="checkedAt" class="text-xs text-muted mr-2">检查于 {{ fmtTime(checkedAt) }}</span>
          <UButton icon="i-lucide-refresh-cw" variant="ghost" color="neutral" size="sm" square aria-label="刷新" @click="refresh" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex flex-col gap-4 max-w-3xl">
        <UPageCard variant="subtle" :ui="{ body: 'flex items-start gap-4' }">
          <UIcon
            :name="health?.ok ? 'i-lucide-monitor-check' : 'i-lucide-monitor-x'"
            class="size-10 mt-1"
            :class="health?.ok ? 'text-success' : 'text-error'"
          />
          <div class="flex flex-col gap-1">
            <div class="flex items-center gap-2">
              <span class="font-semibold text-highlighted text-lg">本机 PC</span>
              <UBadge
                :color="health?.ok ? 'success' : 'error'"
                variant="subtle"
                :label="health?.ok ? '在线' : '离线'"
              />
            </div>
            <p class="text-sm text-muted">
              V1 唯一节点：collector server + engine-pi + 本机 Chrome（专用 profile，人工登录）。
              多节点 / 指纹浏览器引擎为 V1.1+ 扩展，接口已预留（CollectorEngine SPI）。
            </p>
          </div>
        </UPageCard>

        <UCard :ui="{ body: 'p-0 sm:p-0' }">
          <div class="divide-y divide-default">
            <div v-for="row in rows" :key="row.label" class="flex items-center justify-between px-4 py-3">
              <span class="text-sm">{{ row.label }}</span>
              <UBadge
                v-if="row.ok !== null"
                :color="row.ok ? 'success' : 'error'"
                variant="subtle"
                :label="row.value"
              />
              <UBadge v-else color="neutral" variant="subtle" :label="row.value" />
            </div>
          </div>
        </UCard>
      </div>
    </template>
  </UDashboardPanel>
</template>
