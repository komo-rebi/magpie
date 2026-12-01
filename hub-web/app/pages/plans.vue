<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { HubPlan, HubTarget } from '~/types'

useSeoMeta({ title: '采集计划 · Magpie 采集中心' })

const { api } = useApi()
const toast = useToast()

const { data, refresh, status: fetchStatus } = await useFetch<{ plans: HubPlan[] }>('/hub-api/plans', { lazy: true })
const { data: targetsData } = await useFetch<{ targets: HubTarget[] }>('/hub-api/targets?enabled=1', { lazy: true })

const createOpen = ref(false)
const form = reactive({ targetId: 0, intervalMin: 60, priority: 3 })
const submitting = ref(false)
const createError = ref('')

const targetItems = computed(() =>
  (targetsData.value?.targets ?? []).map((t) => ({
    label: `#${t.id} ${t.name ?? t.target_url.slice(0, 60)}（${t.platform}/${t.action}）`,
    value: t.id
  }))
)

const intervalPresets = [
  { label: '30 分钟', value: 30 },
  { label: '1 小时', value: 60 },
  { label: '3 小时', value: 180 },
  { label: '6 小时', value: 360 },
  { label: '12 小时', value: 720 },
  { label: '24 小时', value: 1440 }
]

async function create() {
  createError.value = ''
  if (!form.targetId) {
    createError.value = '请选择采集目标'
    return
  }
  submitting.value = true
  try {
    await api('/hub-api/plans', {
      method: 'POST',
      body: { targetId: form.targetId, intervalMs: form.intervalMin * 60_000, priority: form.priority, enabled: true }
    })
    toast.add({ title: '计划已创建并启用', color: 'success' })
    createOpen.value = false
    refresh()
  } catch (e: unknown) {
    createError.value = (e as Error)?.message ?? '创建失败'
  } finally {
    submitting.value = false
  }
}

async function toggle(p: HubPlan) {
  try {
    await api(`/hub-api/plans/${p.id}`, { method: 'PATCH', body: { enabled: !p.enabled } })
    refresh()
  } catch {
    toast.add({ title: '操作失败', color: 'error' })
  }
}

async function remove(p: HubPlan) {
  try {
    await api(`/hub-api/plans/${p.id}`, { method: 'DELETE' })
    toast.add({ title: '计划已删除', color: 'neutral' })
    refresh()
  } catch {
    toast.add({ title: '删除失败', color: 'error' })
  }
}

const ticking = ref(false)
async function tickNow() {
  ticking.value = true
  try {
    const r = await api<{ fired: number }>('/hub-api/plans/tick', { method: 'POST' })
    toast.add({ title: `扫描完成，触发 ${r.fired} 个计划`, color: 'neutral' })
    refresh()
  } catch {
    toast.add({ title: '扫描失败', color: 'error' })
  } finally {
    ticking.value = false
  }
}

const columns: TableColumn<HubPlan>[] = [
  { accessorKey: 'id', header: 'ID', meta: { class: { th: 'w-14' } } },
  {
    accessorKey: 'target_name',
    header: '目标',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col min-w-0' }, [
        h('span', { class: 'text-sm text-toned truncate max-w-64' }, row.original.target_name ?? `#${row.original.target_id}`),
        h('div', { class: 'flex items-center gap-2' }, [
          row.original.platform ? h(resolveComponent('PlatformBadge'), { platform: row.original.platform }) : null,
          h('span', { class: 'text-xs text-dimmed truncate max-w-56 font-mono', title: row.original.target_url }, row.original.target_url ?? '')
        ])
      ])
  },
  {
    accessorKey: 'interval_ms',
    header: '频率',
    meta: { class: { th: 'w-20' } },
    cell: ({ row }) => h('span', { class: 'text-sm' }, fmtInterval(row.original.interval_ms))
  },
  { accessorKey: 'priority', header: '优先级', meta: { class: { th: 'w-16' } } },
  {
    accessorKey: 'enabled',
    header: '启用',
    meta: { class: { th: 'w-16' } },
    cell: ({ row }) =>
      h(resolveComponent('USwitch'), {
        modelValue: !!row.original.enabled,
        size: 'sm',
        'onUpdate:modelValue': () => toggle(row.original)
      })
  },
  {
    accessorKey: 'last_status',
    header: '上次结果',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) =>
      row.original.last_status
        ? h(resolveComponent('StatusBadge'), { status: row.original.last_status })
        : h('span', { class: 'text-xs text-dimmed' }, '未运行')
  },
  {
    accessorKey: 'last_run_at',
    header: '上次运行',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, timeAgo(row.original.last_run_at))
  },
  {
    accessorKey: 'next_run_at',
    header: '下次执行',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) =>
      row.original.enabled
        ? h('span', { class: 'text-xs text-primary' }, timeUntil(row.original.next_run_at))
        : h('span', { class: 'text-xs text-dimmed' }, '已暂停')
  },
  {
    id: 'actions',
    header: '',
    meta: { class: { th: 'w-14' } },
    cell: ({ row }) =>
      h(resolveComponent('UButton'), {
        icon: 'i-lucide-trash-2',
        color: 'error',
        variant: 'ghost',
        size: 'xs',
        title: '删除计划',
        onClick: () => remove(row.original)
      })
  }
]
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="采集计划">
        <template #right>
          <UButton icon="i-lucide-zap" label="立即扫描" color="neutral" variant="outline" :loading="ticking" @click="tickNow" />
          <UButton icon="i-lucide-plus" label="新建计划" color="primary" @click="createOpen = true" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <p class="text-xs text-muted mb-4">
        计划按 interval 轮询采集目标，hub 每 30 秒扫描到点计划自动派发；暂停的计划不再触发。
      </p>

      <UTable :data="data?.plans ?? []" :columns="columns" :loading="fetchStatus === 'pending'">
        <template #empty>
          <div class="text-center text-sm text-muted py-8">还没有采集计划，点右上角「新建计划」给目标挂轮询</div>
        </template>
      </UTable>

      <UModal v-model:open="createOpen" title="新建采集计划">
        <template #body>
          <div class="space-y-4">
            <UFormField label="采集目标" hint="仅列出启用中的目标">
              <USelect v-model="form.targetId" :items="targetItems" placeholder="选择目标…" class="w-full" />
            </UFormField>
            <UFormField label="轮询间隔">
              <USelect v-model="form.intervalMin" :items="intervalPresets" class="w-full" />
            </UFormField>
            <UFormField label="优先级" hint="1-5，越大越优先">
              <USelect v-model="form.priority" :items="[1, 2, 3, 4, 5]" class="w-32" />
            </UFormField>
            <p v-if="createError" class="text-sm text-error">{{ createError }}</p>
          </div>
        </template>
        <template #footer>
          <div class="flex justify-end gap-2 w-full">
            <UButton label="取消" color="neutral" variant="ghost" @click="createOpen = false" />
            <UButton label="创建" color="primary" :loading="submitting" @click="create" />
          </div>
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
