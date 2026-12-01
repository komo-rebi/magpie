<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { HubTask, Platform } from '~/types'
import { PLATFORMS } from '~/types'

useSeoMeta({ title: '采集任务 · Magpie 采集中心' })

const { api } = useApi()

const route = useRoute()
const router = useRouter()

const status = ref<string>((route.query.status as string) ?? 'all')
const platform = ref<string>((route.query.platform as string) ?? 'all')
const source = ref<string>('all')
const page = ref(0)
const pageSize = 50

// 「全部」哨兵值：USelect/reka-ui 禁止空字符串 value（升级后 500，2026-11-25）
const ALL = 'all'

const statusOptions = [
  { label: '全部状态', value: ALL },
  { label: '排队中', value: 'queued' },
  { label: '执行中', value: 'dispatched' },
  { label: '成功', value: 'success' },
  { label: '失败', value: 'failed' },
  { label: '超时', value: 'timeout' },
  { label: '已取消', value: 'canceled' }
]
const platformOptions = [{ label: '全部平台', value: ALL }, ...PLATFORMS.map((p) => ({ label: p, value: p }))]
const sourceOptions = [
  { label: '全部来源', value: ALL },
  { label: '计划', value: 'plan' },
  { label: '即时任务', value: 'job' },
  { label: '手动', value: 'manual' }
]

const { data, refresh, status: fetchStatus } = await useFetch<{ tasks: HubTask[]; total: number }>(
  '/hub-api/tasks',
  {
    query: computed(() => ({
      limit: pageSize,
      offset: page.value * pageSize,
      ...(status.value && status.value !== ALL ? { status: status.value } : {}),
      ...(platform.value && platform.value !== ALL ? { platform: platform.value } : {}),
      ...(source.value && source.value !== ALL ? { source: source.value } : {})
    })),
    watch: [status, platform, source, page],
    lazy: true
  }
)

// watch filters → URL 同步 + 回第一页
watch([status, platform, source], () => {
  page.value = 0
  router.replace({ query: { ...route.query, status: status.value && status.value !== ALL ? status.value : undefined, platform: platform.value && platform.value !== ALL ? platform.value : undefined } })
})

const autoRefresh = ref(false)
watch(autoRefresh, (on) => {
  if (on) {
    const timer = setInterval(refresh, 15_000)
    onUnmounted(() => clearInterval(timer))
  }
})

const detail = ref<HubTask | null>(null)
const detailOpen = ref(false)
const loadingDetail = ref(false)

async function openDetail(t: HubTask) {
  detailOpen.value = true
  loadingDetail.value = true
  detail.value = t
  try {
    // 终态任务补拉 result 原始数据
    if (['succeeded', 'success', 'failed', 'timeout'].includes(t.status)) {
      const full = await api<HubTask>(`/hub-api/jobs/${t.task_id}`)
      detail.value = full
    }
  } catch { /* 保留列表行数据 */ } finally {
    loadingDetail.value = false
  }
}

const columns: TableColumn<HubTask>[] = [
  {
    accessorKey: 'status',
    header: '状态',
    meta: { class: { th: 'w-20' } },
    cell: ({ row }) => h(StatusBadge, { status: row.original.status })
  },
  {
    accessorKey: 'task_id',
    header: '任务',
    cell: ({ row }) =>
      h('button', {
        class: 'text-left font-mono text-sm text-primary hover:underline',
        onClick: () => openDetail(row.original)
      }, shortTaskId(row.original.task_id))
  },
  {
    accessorKey: 'platform',
    header: '平台',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform })
  },
  { accessorKey: 'action', header: '动作', meta: { class: { th: 'w-16' } } },
  {
    accessorKey: 'source',
    header: '来源',
    meta: { class: { th: 'w-20' } },
    cell: ({ row }) => h('span', { class: 'text-sm text-muted' }, row.original.source)
  },
  {
    accessorKey: 'node_id',
    header: '节点',
    meta: { class: { th: 'w-20' } },
    cell: ({ row }) => h('span', { class: 'text-sm text-muted font-mono' }, row.original.node_id ?? '—')
  },
  {
    accessorKey: 'script_version',
    header: '脚本版本',
    meta: { class: { th: 'w-24 whitespace-nowrap' } },
    cell: ({ row }) => {
      const v = row.original.script_version
      if (!v) return h('span', { class: 'text-xs text-dimmed' }, '—')
      const short = v.length > 8 ? v.slice(0, 8) : v
      return h('span', {
        class: 'text-xs font-mono text-toned bg-elevated/60 border border-default rounded px-1.5 py-0.5',
        title: `脚本版本：${v}${v.length > 8 ? '（短哈希 ' + short + '）' : ''}`
      }, short)
    }
  },
  {
    accessorKey: 'artifacts_hint',
    header: '产物',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => {
      const hint = row.original.artifacts_hint
      const items = [
        { key: 'log', icon: 'i-lucide-scroll-text', label: '执行日志' },
        { key: 'screenshot', icon: 'i-lucide-camera', label: '截图' },
        { key: 'result', icon: 'i-lucide-file-json-2', label: '结果' }
      ] as const
      return h(
        'div',
        { class: 'flex items-center gap-1' },
        items.map((it) =>
          h(UIcon, {
            name: it.icon,
            class: hint?.[it.key] ? 'text-primary' : 'text-dimmed/30',
            title: `${it.label}：${hint ? (hint[it.key] ? '有' : '无') : '未知'}`
          })
        )
      )
    }
  },
  {
    accessorKey: 'target_url',
    header: '目标',
    cell: ({ row }) => h('span', { class: 'text-sm text-muted truncate block max-w-72', title: row.original.target_url }, row.original.target_url)
  },
  {
    accessorKey: 'submitted_at',
    header: '提交',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.submitted_at))
  },
  {
    accessorKey: 'error_code',
    header: '错误',
    cell: ({ row }) =>
      row.original.error_code
        ? h('span', { class: 'text-xs text-error truncate block max-w-40', title: `${row.original.error_code}: ${row.original.error_message ?? ''}` }, row.original.error_code)
        : h('span', { class: 'text-xs text-dimmed' }, '—')
  }
]

const totalPages = computed(() => Math.max(1, Math.ceil((data.value?.total ?? 0) / pageSize)))
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="采集任务">
        <template #right>
          <UFormField label="自动刷新" class="mr-3">
            <USwitch v-model="autoRefresh" size="sm" />
          </UFormField>
          <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" @click="refresh()" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex flex-wrap items-center gap-3 mb-4">
        <USelect v-model="status" :items="statusOptions" class="w-36" />
        <USelect v-model="platform" :items="platformOptions" class="w-36" />
        <USelect v-model="source" :items="sourceOptions" class="w-32" />
        <span class="text-xs text-muted ml-auto">共 {{ data?.total ?? '…' }} 条</span>
      </div>

      <UTable :data="data?.tasks ?? []" :columns="columns" :loading="fetchStatus === 'pending'" class="flex-1">
        <template #empty>
          <div class="text-center text-sm text-muted py-8">没有匹配的任务</div>
        </template>
      </UTable>

      <div class="flex items-center justify-between mt-4">
        <span class="text-xs text-muted">第 {{ page + 1 }} / {{ totalPages }} 页</span>
        <UPagination v-model:page="page" :total="data?.total ?? 0" :items-per-page="pageSize" :sibling-count="1" />
      </div>

      <TaskDetailDrawer v-model:open="detailOpen" :task="detail" />
    </template>
  </UDashboardPanel>
</template>
