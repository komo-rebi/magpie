<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { HubTarget, Platform, CollectAction } from '~/types'
import { PLATFORMS, ACTIONS } from '~/types'

useSeoMeta({ title: '采集目标 · Magpie 采集中心' })

const { api } = useApi()
const toast = useToast()

const { data, refresh, status: fetchStatus } = await useFetch<{ targets: HubTarget[] }>('/hub-api/targets', { lazy: true })

const createOpen = ref(false)
const form = reactive({
  platform: 'facebook' as Platform,
  action: 'post' as CollectAction,
  targetUrl: '',
  name: '',
  targetRef: ''
})
const submitting = ref(false)
const createError = ref('')

async function create() {
  createError.value = ''
  if (!form.targetUrl.trim()) {
    createError.value = '请填写目标 URL'
    return
  }
  submitting.value = true
  try {
    await api('/hub-api/targets', {
      method: 'POST',
      body: {
        platform: form.platform,
        action: form.action,
        targetUrl: form.targetUrl.trim(),
        ...(form.name.trim() ? { name: form.name.trim() } : {}),
        ...(form.targetRef.trim() ? { targetRef: form.targetRef.trim() } : {})
      }
    })
    toast.add({ title: '目标已创建', color: 'success' })
    createOpen.value = false
    form.targetUrl = ''
    form.name = ''
    form.targetRef = ''
    refresh()
  } catch (e: unknown) {
    const err = e as { statusCode?: number; message?: string }
    createError.value = err?.statusCode === 409 ? '目标已存在（同平台+动作+引用唯一）' : err?.message ?? '创建失败'
  } finally {
    submitting.value = false
  }
}

async function toggle(t: HubTarget) {
  try {
    await api(`/hub-api/targets/${t.id}`, { method: 'PATCH', body: { enabled: !t.enabled } })
    t.enabled = t.enabled ? 0 : 1
  } catch {
    toast.add({ title: '操作失败', color: 'error' })
  }
}

async function remove(t: HubTarget) {
  try {
    await api(`/hub-api/targets/${t.id}`, { method: 'DELETE' })
    toast.add({ title: '已停用（软删，计划一并停用）', color: 'neutral' })
    refresh()
  } catch {
    toast.add({ title: '删除失败', color: 'error' })
  }
}

const columns: TableColumn<HubTarget>[] = [
  { accessorKey: 'id', header: 'ID', meta: { class: { th: 'w-14' } } },
  { accessorKey: 'platform', header: '平台', cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform }) },
  { accessorKey: 'action', header: '动作', meta: { class: { th: 'w-16' } } },
  {
    accessorKey: 'name',
    header: '名称',
    cell: ({ row }) => h('span', { class: 'text-sm' }, row.original.name ?? '—')
  },
  {
    accessorKey: 'target_url',
    header: 'URL',
    cell: ({ row }) => h('span', { class: 'text-sm text-muted truncate block max-w-96 font-mono text-xs', title: row.original.target_url }, row.original.target_url)
  },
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
    accessorKey: 'updated_at',
    header: '更新',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.updated_at))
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
        title: '停用（软删）',
        onClick: () => remove(row.original)
      })
  }
]
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="采集目标">
        <template #right>
          <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" @click="refresh()" />
          <UButton icon="i-lucide-plus" label="新建目标" color="primary" @click="createOpen = true" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <UTable :data="data?.targets ?? []" :columns="columns" :loading="fetchStatus === 'pending'">
        <template #empty>
          <div class="text-center text-sm text-muted py-8">还没有采集目标，点右上角「新建目标」开始</div>
        </template>
      </UTable>

      <UModal v-model:open="createOpen" title="新建采集目标" description="平台+动作+平台内引用唯一；建目标后可在「采集计划」挂轮询">
        <template #body>
          <div class="space-y-4">
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="平台">
                <USelect v-model="form.platform" :items="PLATFORMS" class="w-full" />
              </UFormField>
              <UFormField label="动作">
                <USelect v-model="form.action" :items="ACTIONS" class="w-full" />
              </UFormField>
            </div>
            <UFormField label="目标 URL">
              <UInput v-model="form.targetUrl" placeholder="https://..." class="w-full" />
            </UFormField>
            <UFormField label="名称" hint="可选，便于辨识">
              <UInput v-model="form.name" placeholder="如：BBC News 主页" class="w-full" />
            </UFormField>
            <UFormField label="平台内引用 (targetRef)" hint="可选，如帖子 id / 账号 id；不填由 hub 自动维护">
              <UInput v-model="form.targetRef" class="w-full" />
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
