<script setup lang="ts">
useSeoMeta({ title: '巡检报告 · Magpie 采集中心' })

interface RunRow {
  id: number
  started_at: number
  finished_at: number | null
  status: string
  total: number
  success: number
  failed: number
  trigger_type: string
  report: string | null
}
interface RunItem {
  id: number
  case_id: number
  task_id: string | null
  platform: string
  action: string
  node_id: string | null
  status: string
  error_code: string | null
  error_message: string | null
  case_name: string | null
}
interface Report {
  nodes: { node_id: string; status: string; heartbeat_age_s: number | null }[]
  network: { node_id: string; keepalive_alive: boolean | null; selfcheck_logged_out: string[] | null }[]
  tasks_today: { status: string; n: number }[]
  cases: { platform: string; action: string; total: number; success: number; failed: number }[]
  accounts: { node_id: string; logged_in: number; logged_out: number; other: number }[]
}

const { api } = useApi()
const toast = useToast()

const { data: runsData, refresh: refreshRuns } = await useFetch<{ runs: RunRow[] }>('/hub-api/test-runs', { lazy: false })
const runs = computed(() => runsData.value?.runs ?? [])

const selectedRunId = ref<number | null>(runs.value[0]?.id ?? null)
watch(runs, (v) => { if (!selectedRunId.value && v.length) selectedRunId.value = v[0]!.id })

const { data: detailData, refresh: refreshDetail } = await useFetch<{ run: RunRow | null; items: RunItem[] }>(
  () => `/hub-api/test-runs/${selectedRunId.value}`, { lazy: true, watch: [selectedRunId] },
)
const run = computed(() => detailData.value?.run ?? null)
const items = computed(() => detailData.value?.items ?? [])

// 综合报告（最新一轮 + 实时节点/账号）
const { data: reportData, refresh: refreshReport } = await useFetch<Report>('/hub-api/test-report', { lazy: true })
const report = computed(() => reportData.value)

const reportReport = computed<Report | null>(() => {
  if (!run.value?.report) return null
  try { return JSON.parse(run.value.report) } catch { return null }
})
const shownReport = computed(() => reportReport.value ?? report.value)

function fmtTs(ts: number | null) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—'
}
function itemColor(s: string) {
  return s === 'succeeded' ? 'success' : s === 'dispatched' ? 'info' : 'error'
}
function runColor(s: string) {
  return s === 'done' ? (run.value?.failed ? 'warning' : 'success') : 'info'
}

// 手动触发一轮
const running = ref(false)
async function runNow() {
  running.value = true
  try {
    const r = await api<{ runId: number; dispatched: number; skipped: string[] }>('/hub-api/test-runs/run', { method: 'POST', timeout: 30_000 })
    toast.add({ title: `已触发 run#${r.runId}`, description: `下发 ${r.dispatched} 条`, color: 'success' })
    await refreshRuns()
    await refreshReport()
  } catch (e) {
    toast.add({ title: '触发失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  } finally {
    running.value = false
  }
}

// 每 60s 刷新（running 轮推进可见）
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(() => { refreshRuns(); if (selectedRunId.value) refreshDetail(); refreshReport() }, 60_000)
})
onUnmounted(() => { if (timer) clearInterval(timer) })
</script>

<template>
  <div class="space-y-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-xl font-semibold">巡检报告</h1>
        <p class="text-sm text-muted">节点 / 网络 / 任务 / 用例 / 账号 —— 每 6 小时自动巡检一轮</p>
      </div>
      <UButton label="手动跑一轮" icon="i-heroicons-play" :loading="running" @click="runNow" />
    </div>

    <!-- 综合仪表盘 -->
    <div class="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
      <UCard>
        <template #header><span class="font-medium">📡 节点情况</span></template>
        <div v-if="shownReport" class="space-y-2">
          <div v-for="n in shownReport.nodes" :key="n.node_id" class="flex items-center justify-between text-sm">
            <span class="font-medium">{{ n.node_id }}</span>
            <span class="flex items-center gap-2">
              <UBadge :color="n.status === 'online' ? 'success' : 'error'" variant="subtle">{{ n.status }}</UBadge>
              <span class="text-xs text-muted">心跳 {{ n.heartbeat_age_s !== null ? n.heartbeat_age_s + 's 前' : '无' }}</span>
            </span>
          </div>
        </div>
        <div v-else class="text-sm text-muted">暂无数据</div>
      </UCard>

      <UCard>
        <template #header><span class="font-medium">🌐 网络情况</span></template>
        <div v-if="shownReport" class="space-y-2 text-sm">
          <div v-for="n in shownReport.network" :key="n.node_id">
            <div class="flex items-center justify-between">
              <span class="font-medium">{{ n.node_id }}</span>
              <UBadge v-if="n.keepalive_alive !== null" :color="n.keepalive_alive ? 'success' : 'error'" variant="subtle">
                FB 保活 {{ n.keepalive_alive ? '正常' : '断开' }}
              </UBadge>
            </div>
            <div v-if="n.selfcheck_logged_out && n.selfcheck_logged_out.length" class="text-xs text-orange-500 mt-1">
              自检掉登录：{{ n.selfcheck_logged_out.join('、') }}
            </div>
            <div v-else class="text-xs text-muted mt-1">自检全部在线</div>
          </div>
        </div>
        <div v-else class="text-sm text-muted">暂无数据</div>
      </UCard>

      <UCard>
        <template #header><span class="font-medium">📋 今日任务情况</span></template>
        <div v-if="shownReport" class="flex flex-wrap gap-2">
          <div v-for="t in shownReport.tasks_today" :key="t.status" class="text-center px-3 py-1.5 rounded-lg bg-gray-50 dark:bg-gray-800">
            <div class="text-lg font-semibold">{{ t.n }}</div>
            <div class="text-xs text-muted">{{ t.status }}</div>
          </div>
          <div v-if="!shownReport.tasks_today.length" class="text-sm text-muted">今日无任务</div>
        </div>
        <div v-else class="text-sm text-muted">暂无数据</div>
      </UCard>

      <UCard>
        <template #header><span class="font-medium">🧪 本轮用例执行</span></template>
        <div v-if="shownReport && shownReport.cases.length" class="space-y-1.5 text-sm">
          <div v-for="c in shownReport.cases" :key="c.platform + c.action" class="flex items-center justify-between">
            <span><PlatformBadge :platform="c.platform" /> <span class="text-muted">/ {{ c.action }}</span></span>
            <span>
              <UBadge color="success" variant="subtle">{{ c.success }} 成</UBadge>
              <UBadge v-if="c.failed" color="error" variant="subtle" class="ml-1">{{ c.failed }} 败</UBadge>
            </span>
          </div>
        </div>
        <div v-else class="text-sm text-muted">本轮暂无明细</div>
      </UCard>

      <UCard>
        <template #header><span class="font-medium">👤 节点账号情况</span></template>
        <div v-if="shownReport" class="space-y-2 text-sm">
          <div v-for="a in shownReport.accounts" :key="a.node_id" class="flex items-center justify-between">
            <span class="font-medium">{{ a.node_id }}</span>
            <span class="flex gap-2">
              <UBadge color="success" variant="subtle">{{ a.logged_in }} 在线</UBadge>
              <UBadge v-if="a.logged_out" color="error" variant="subtle">{{ a.logged_out }} 掉落</UBadge>
              <UBadge v-if="a.other" color="neutral" variant="subtle">{{ a.other }} 其他</UBadge>
            </span>
          </div>
        </div>
        <div v-else class="text-sm text-muted">暂无数据</div>
      </UCard>

      <UCard>
        <template #header><span class="font-medium">📈 近几轮趋势</span></template>
        <div class="space-y-1.5 text-sm max-h-48 overflow-y-auto">
          <div v-for="r in runs.slice(0, 8)" :key="r.id" class="flex items-center justify-between cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800 rounded px-1" @click="selectedRunId = r.id">
            <span class="text-xs text-muted">run#{{ r.id }} {{ fmtTs(r.started_at) }}</span>
            <span class="flex items-center gap-1">
              <UBadge :color="runColor(r.status)" variant="subtle">{{ r.status }}</UBadge>
              <span class="text-xs">{{ r.success }}/{{ r.total }}</span>
            </span>
          </div>
          <div v-if="!runs.length" class="text-muted">还没有巡检轮次</div>
        </div>
      </UCard>
    </div>

    <!-- 轮次明细 -->
    <UCard v-if="run">
      <template #header>
        <div class="flex items-center justify-between">
          <span class="font-medium">run#{{ run.id }} 明细（{{ run.trigger_type }} · {{ fmtTs(run.started_at) }} · {{ run.success }}/{{ run.total }}）</span>
          <UBadge :color="runColor(run.status)" variant="subtle">{{ run.status }}</UBadge>
        </div>
      </template>
      <div class="overflow-x-auto">
        <table class="w-full text-sm min-w-[760px]">
          <thead>
            <tr class="text-left text-muted border-b border-gray-100 dark:border-gray-800">
              <th class="py-2">用例</th>
              <th class="py-2">平台/类型</th>
              <th class="py-2">节点</th>
              <th class="py-2">状态</th>
              <th class="py-2">错误</th>
              <th class="py-2">task</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="it in items" :key="it.id" class="border-t border-gray-100 dark:border-gray-800">
              <td class="py-2 font-medium">{{ it.case_name ?? it.case_id }}</td>
              <td class="py-2"><PlatformBadge :platform="it.platform" /> <span class="text-muted">/ {{ it.action }}</span></td>
              <td class="py-2">{{ it.node_id ?? '—' }}</td>
              <td class="py-2"><UBadge :color="itemColor(it.status)" variant="subtle">{{ it.status }}</UBadge></td>
              <td class="py-2 text-xs text-red-500 max-w-[280px] truncate" :title="it.error_message ?? ''">{{ it.error_message ?? '—' }}</td>
              <td class="py-2 text-xs text-muted">{{ it.task_id ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </UCard>
  </div>
</template>
