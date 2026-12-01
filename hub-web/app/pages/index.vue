<script setup lang="ts">
import type { HubStats, HubTask } from '~/types'

useSeoMeta({ title: '总览 · Magpie 采集中心' })

const { api } = useApi()
const submitOpen = ref(false)

const { data: stats, refresh: refreshStats } = await useFetch<HubStats>('/hub-api/stats', { lazy: true })
const { data: recent, refresh: refreshRecent } = await useFetch<{ tasks: HubTask[] }>('/hub-api/tasks?limit=8', { lazy: true })
const { data: health, refresh: refreshHealth } = await useFetch<{ ok: boolean; kafka: { connected: boolean; lastError: string | null } | null }>('/hub-healthz', { lazy: true })
// Kafka 健康状态 30s 轮询（避免页面久开显示陈旧状态）
let healthTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => { healthTimer = setInterval(() => { refreshHealth() }, 30000) })
onUnmounted(() => { if (healthTimer) clearInterval(healthTimer) })

function refreshAll() {
  refreshStats()
  refreshRecent()
}

onMounted(() => {
  const timer = setInterval(refreshAll, 30_000)
  onUnmounted(() => clearInterval(timer))
})

const statusCards = computed(() => {
  const s = stats.value?.byStatus ?? {}
  return [
    { label: '排队中', value: s.queued ?? 0, icon: 'i-lucide-hourglass', to: '/tasks?status=queued', tone: 'warning' },
    { label: '执行中', value: s.dispatched ?? 0, icon: 'i-lucide-loader-circle', to: '/tasks?status=dispatched', tone: 'primary' },
    { label: '成功', value: (s.succeeded ?? 0) + (s.success ?? 0), icon: 'i-lucide-circle-check', to: '/tasks?status=success', tone: 'success' },
    { label: '失败/超时', value: (s.failed ?? 0) + (s.timeout ?? 0), icon: 'i-lucide-circle-x', to: '/tasks?status=failed', tone: 'error' }
  ]
})

const toneTile: Record<string, string> = {
  warning: 'bg-warning/10 text-warning',
  primary: 'bg-primary/10 text-primary',
  success: 'bg-success/10 text-success',
  error: 'bg-error/10 text-error'
}

const platformRows = computed(() => {
  const by = stats.value?.byPlatform ?? {}
  const total = stats.value?.total ?? 0
  return Object.entries(by)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => ({ platform: p, count: n, pct: total > 0 ? Math.round((n / total) * 100) : 0 }))
})

const trendMax = computed(() => Math.max(1, ...(stats.value?.trend ?? []).map((d) => d.total)))

const trendBars = computed(() =>
  (stats.value?.trend ?? []).map((d) => ({
    ...d,
    okH: Math.round((d.ok / trendMax.value) * 100),
    failedH: Math.round((d.failed / trendMax.value) * 100)
  }))
)

const trendCols = computed(() => (stats.value?.trend ?? []).map((d) => d.date.slice(5)))
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="总览">
        <template #right>
          <UBadge :color="health?.kafka == null ? 'neutral' : health.kafka.connected ? 'success' : 'error'" variant="subtle">
            <UIcon name="i-lucide-radio" class="size-3 mr-1" />
            Kafka {{ health?.kafka == null ? '检测中…' : health.kafka.connected ? '已连接' : '断开' }}
          </UBadge>
          <UBadge color="neutral" variant="subtle">24h 新任务 {{ stats?.last24h ?? '—' }}</UBadge>
          <UButton icon="i-lucide-plus" label="提交采集" color="primary" @click="submitOpen = true" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="space-y-6">
        <!-- 状态卡 -->
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <NuxtLink v-for="c in statusCards" :key="c.label" :to="c.to">
            <UCard class="hover:-translate-y-0.5 hover:shadow-lg hover:ring-primary/40 transition-all duration-200">
              <div class="flex items-center justify-between">
                <div>
                  <p class="text-xs text-muted">{{ c.label }}</p>
                  <p class="text-2xl font-semibold text-highlighted">{{ c.value }}</p>
                </div>
                <span class="size-11 rounded-xl grid place-items-center" :class="toneTile[c.tone]">
                  <UIcon :name="c.icon" class="size-6" />
                </span>
              </div>
            </UCard>
          </NuxtLink>
        </div>

        <div class="grid lg:grid-cols-3 gap-4">
          <!-- 14 天趋势 -->
          <UCard class="lg:col-span-2">
            <template #header>
              <div class="flex items-center justify-between">
                <span class="font-medium text-highlighted">近 14 天采集量</span>
                <div class="flex items-center gap-3 text-xs text-muted">
                  <span class="flex items-center gap-1"><span class="size-2 rounded-full bg-primary inline-block" />成功</span>
                  <span class="flex items-center gap-1"><span class="size-2 rounded-full bg-error inline-block" />失败</span>
                </div>
              </div>
            </template>
            <div class="flex items-end gap-1.5 h-40">
              <div v-for="d in trendBars" :key="d.date" class="flex-1 flex flex-col justify-end gap-0.5 group">
                <div class="w-full bg-primary/80 rounded-t group-hover:bg-primary transition-all" :style="{ height: `${d.okH}%` }" :title="`${d.date} 成功 ${d.ok}`" />
                <div class="w-full bg-error/70 rounded-b group-hover:bg-error transition-all" :style="{ height: `${d.failedH}%` }" :title="`${d.date} 失败 ${d.failed}`" />
                <span class="text-[10px] text-dimmed text-center">{{ d.date.slice(8) }}</span>
              </div>
            </div>
            <div v-if="!stats" class="text-sm text-muted">加载中…</div>
          </UCard>

          <!-- 平台分布 + 资源概况 -->
          <div class="space-y-4">
            <UCard>
              <template #header><span class="font-medium text-highlighted">平台分布</span></template>
              <div class="space-y-3">
                <div v-for="r in platformRows" :key="r.platform" class="space-y-1">
                  <div class="flex items-center justify-between text-sm">
                    <PlatformBadge :platform="r.platform" />
                    <span class="text-muted">{{ r.count }}（{{ r.pct }}%）</span>
                  </div>
                  <UProgress :model-value="r.pct" size="xs" />
                </div>
                <p v-if="!platformRows.length" class="text-sm text-muted">暂无数据</p>
              </div>
            </UCard>

            <UCard>
              <template #header><span class="font-medium text-highlighted">资源概况</span></template>
              <div class="grid grid-cols-3 divide-x divide-default text-center">
                <div class="py-1">
                  <p class="text-xl font-semibold text-highlighted">{{ stats?.nodes.online ?? '—' }}<span class="text-sm text-muted">/{{ stats?.nodes.total ?? '—' }}</span></p>
                  <p class="text-xs text-muted">节点在线</p>
                </div>
                <div class="py-1">
                  <p class="text-xl font-semibold text-highlighted">{{ stats?.targets.enabled ?? '—' }}</p>
                  <p class="text-xs text-muted">启用目标</p>
                </div>
                <div class="py-1">
                  <p class="text-xl font-semibold text-highlighted">{{ stats?.plans.enabled ?? '—' }}</p>
                  <p class="text-xs text-muted">启用计划</p>
                </div>
              </div>
            </UCard>
          </div>
        </div>

        <!-- 最近任务 -->
        <UCard>
          <template #header>
            <div class="flex items-center justify-between">
              <span class="font-medium text-highlighted">最近任务</span>
              <UButton to="/tasks" label="查看全部" variant="ghost" size="sm" trailing-icon="i-lucide-arrow-right" />
            </div>
          </template>
          <div class="divide-y divide-default">
            <NuxtLink v-for="t in recent?.tasks ?? []" :key="t.task_id" to="/tasks" class="flex items-center gap-3 py-2.5 hover:bg-elevated/40 px-2 -mx-2 rounded transition">
              <StatusBadge :status="t.status" />
              <PlatformBadge :platform="t.platform" />
              <span class="text-sm text-toned font-mono">{{ shortTaskId(t.task_id) }}</span>
              <span class="text-sm text-muted truncate flex-1">{{ t.target_url }}</span>
              <span class="text-xs text-dimmed shrink-0">{{ fmtTime(t.submitted_at) }}</span>
            </NuxtLink>
            <p v-if="!recent?.tasks?.length" class="text-sm text-muted py-4 text-center">暂无任务</p>
          </div>
        </UCard>
      </div>

      <SubmitJobModal v-model:open="submitOpen" @submitted="refreshAll" />
    </template>
  </UDashboardPanel>
</template>
