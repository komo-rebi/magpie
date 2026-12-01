<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { HubAccount } from '~/types'
import { PLATFORMS } from '~/types'

useSeoMeta({ title: '账号中心 · Magpie 采集中心' })

const { api } = useApi()
const toast = useToast()

const platform = ref('all')
const status = ref('all')
const node = ref('all')

const { data, refresh, status: fetchStatus } = await useFetch<{ accounts: HubAccount[] }>('/hub-api/accounts', {
  query: computed(() => ({
    ...(platform.value !== 'all' ? { platform: platform.value } : {}),
    ...(status.value !== 'all' ? { status: status.value } : {}),
    ...(node.value !== 'all' ? { node: node.value } : {})
  })),
  watch: [platform, status, node],
  lazy: true
})
const { data: nodesData } = await useFetch<{ nodes: { node_id: string; status: string }[] }>('/hub-api/nodes', { lazy: true })

// 采集活动（进行中任务按 节点×平台 聚合），15s 轮询
interface ActivityRow { node_id: string; platform: string; n: number; latest: number }
const { data: activityData, refresh: refreshActivity } = await useFetch<{ activity: ActivityRow[] }>('/hub-api/activity', { lazy: true })
const activityKey = (platform: string, node: string | null) => `${node ?? '?'}|${platform}`
const activityMap = computed(() => {
  const m = new Map<string, ActivityRow>()
  for (const r of activityData.value?.activity ?? []) m.set(activityKey(r.platform, r.node_id), r)
  return m
})
const ACTIVITY_POLL_MS = 15000
let pollTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  pollTimer = setInterval(() => {
    refreshActivity()
    refresh()
  }, ACTIVITY_POLL_MS)
})
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
})

const platformOptions = [{ label: '全部平台', value: 'all' }, ...PLATFORMS.map((p) => ({ label: p, value: p }))]
const statusOptions = [
  { label: '全部状态', value: 'all' },
  { label: '已登录', value: 'logged_in' },
  { label: '已登出', value: 'logged_out' },
  { label: '需要 2FA', value: 'needs_2fa' },
  { label: '需人工', value: 'needs_manual' },
  { label: '登录失败', value: 'login_failed' },
  { label: '已停用', value: 'disabled' },
  { label: '未知', value: 'unknown' }
]
const nodeOptions = computed(() => [
  { label: '全部节点', value: 'all' },
  ...(nodesData.value?.nodes ?? []).map((n) => ({ label: `${n.node_id}${n.status === 'online' ? '（在线）' : '（离线）'}`, value: n.node_id }))
])

const STATUS_TONE: Record<string, 'success' | 'error' | 'warning' | 'neutral'> = {
  logged_in: 'success',
  logged_out: 'error',
  login_failed: 'error',
  needs_2fa: 'warning',
  needs_manual: 'warning',
  disabled: 'neutral',
  unknown: 'neutral'
}

// ---- 远程操作（登录/检测）----
const busyId = ref<number | null>(null)
const loginJob = reactive<{ id: number | null; jobId: string; node: string; timer: ReturnType<typeof setInterval> | null; tries: number }>({
  id: null, jobId: '', node: '', timer: null, tries: 0
})

async function act(a: HubAccount, action: 'login' | 'check', force = false) {
  busyId.value = a.id
  try {
    const r = await api<{ ok: boolean; node: string; result: { jobId?: string; status?: string } }>(`/hub-api/accounts/${a.id}/action`, {
      method: 'POST',
      body: { action, force },
      timeout: 30_000
    })
    if (action === 'login' && r.result?.jobId) {
      toast.add({ title: `登录任务已下发到 ${r.node}`, description: '浏览器自动化执行中（约 1-2 分钟），完成后可「同步状态」刷新', color: 'primary', timeout: 6000 })
      watchLoginJob(a.id, r.result.jobId, r.node)
    } else {
      toast.add({ title: `检测任务已下发到 ${r.node}`, description: '完成「同步状态」后查看最新登录态', color: 'primary' })
    }
    setTimeout(refresh, 3000)
  } catch (e) {
    toast.add({ title: '下发失败', description: ((e as Error)?.message ?? '').slice(0, 140), color: 'error' })
  } finally {
    busyId.value = null
  }
}

function watchLoginJob(accountId: number, jobId: string, node: string) {
  if (loginJob.timer) clearInterval(loginJob.timer)
  loginJob.id = accountId
  loginJob.jobId = jobId
  loginJob.node = node
  loginJob.tries = 0
  loginJob.timer = setInterval(async () => {
    loginJob.tries += 1
    if (loginJob.tries > 40) {
      clearInterval(loginJob.timer!)
      loginJob.timer = null
      return
    }
    try {
      const r = await api<{ ok: boolean; job: { status?: string; error?: string } }>(`/hub-api/accounts/login-job/${jobId}?node=${node}`, { timeout: 15_000 })
      const st = r.job?.status
      if (st && !['running', 'pending', 'queued'].includes(st)) {
        clearInterval(loginJob.timer!)
        loginJob.timer = null
        toast.add({
          title: st === 'success' || st === 'logged_in' ? '✅ 登录成功' : `登录结束：${st}`,
          description: r.job?.error || undefined,
          color: st === 'success' || st === 'logged_in' ? 'success' : 'error'
        })
        refresh()
      }
    } catch { /* 轮询失败忽略，下轮再试 */ }
  }, 5000)
}

onUnmounted(() => {
  if (loginJob.timer) clearInterval(loginJob.timer)
})

const columns: TableColumn<HubAccount>[] = [
  {
    accessorKey: 'platform',
    header: '平台',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform })
  },
  {
    accessorKey: 'username',
    header: '账号',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col min-w-0' }, [
        h('span', { class: 'text-sm text-toned truncate max-w-52' }, row.original.display_name || row.original.username || '—'),
        h('span', { class: 'text-xs text-dimmed truncate max-w-52 font-mono' }, row.original.username ?? '')
      ])
  },
  {
    accessorKey: 'login_status',
    header: '登录态',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) =>
      h(UBadge, { color: STATUS_TONE[row.original.login_status] ?? 'neutral', variant: 'subtle' }, () => row.original.login_status)
  },
  {
    accessorKey: 'bound_node',
    header: '节点',
    meta: { class: { th: 'w-20' } },
    cell: ({ row }) => {
      // 保活徽章：该节点的平台保活页存活（心跳 meta.keepalive 透传，15s 随节点数据刷新）
      const node = (nodesData.value?.nodes ?? []).find((n) => n.node_id === row.original.bound_node) as { meta?: { keepalive?: Record<string, { alive?: boolean; loginWall?: boolean }> } } | undefined
      const ka = node?.meta?.keepalive?.[row.original.platform]
      const badge = ka?.alive
        ? h('span', { class: `ml-1.5 inline-flex items-center gap-1 text-[11px] font-medium ${ka.loginWall ? 'text-warning' : 'text-success'}` }, ka.loginWall ? '保活⚠登录墙' : '保活中')
        : ''
      return h('span', {}, [h('span', { class: 'text-sm text-muted font-mono' }, row.original.bound_node ?? '—'), badge])
    }
  },
  {
    accessorKey: 'activity',
    header: '采集活动',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => {
      // 节点工作队列模式下 dispatched 任务归不到具体节点（结果回来才回填），节点精确匹配后按平台兜底
      const a = activityMap.value.get(activityKey(row.original.platform, row.original.bound_node))
        ?? [...activityMap.value.values()].find((r) => r.platform === row.original.platform)
      if (!a) return h('span', { class: 'text-xs text-dimmed' }, '—')
      return h('span', { class: 'inline-flex items-center gap-1.5 text-xs text-success font-medium' }, [
        h('span', { class: 'relative flex size-2' }, [
          h('span', { class: 'absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60' }),
          h('span', { class: 'relative inline-flex size-2 rounded-full bg-success' })
        ]),
        `采集中 ${a.n}`
      ])
    }
  },
  {
    accessorKey: 'has_cookies',
    header: '凭据',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) =>
      h('div', { class: 'flex gap-1' }, [
        row.original.has_password ? h(UBadge, { color: 'neutral', variant: 'subtle', size: 'sm' }, () => '密') : null,
        row.original.has_cookies ? h(UBadge, { color: 'neutral', variant: 'subtle', size: 'sm' }, () => 'Cookie') : null
      ])
  },
  {
    accessorKey: 'last_login_at',
    header: '上次登录',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, timeAgo(row.original.last_login_at))
  },
  {
    accessorKey: 'last_check_at',
    header: '上次检测',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, timeAgo(row.original.last_check_at))
  },
  {
    accessorKey: 'last_error',
    header: '最近错误',
    cell: ({ row }) =>
      row.original.last_error
        ? h('span', { class: 'text-xs text-error truncate block max-w-44', title: row.original.last_error }, row.original.last_error)
        : h('span', { class: 'text-xs text-dimmed' }, '—')
  },
  {
    id: 'actions',
    header: '',
    meta: { class: { th: 'w-44' } },
    cell: ({ row }) =>
      h('div', { class: 'flex gap-1.5' }, [
        h(
          resolveComponent('UDropdownMenu'),
          { items: [
            { label: '登录（恢复会话）', icon: 'i-lucide-log-in', onSelect: () => act(row.original, 'login', false) },
            { label: '强制换号登录', icon: 'i-lucide-refresh-ccw', onSelect: () => act(row.original, 'login', true) }
          ] },
          () => h(resolveComponent('UButton'), {
            size: 'xs', color: 'primary', variant: 'soft', icon: 'i-lucide-log-in',
            loading: busyId.value === row.original.id,
            label: '登录'
          })
        ),
        h(resolveComponent('UButton'), {
          size: 'xs', color: 'neutral', variant: 'outline', icon: 'i-lucide-shield-check', label: '检测',
          loading: busyId.value === row.original.id,
          onClick: () => act(row.original, 'check', false)
        })
      ])
  }
]
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="账号中心">
        <template #right>
          <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" @click="refresh()" />
          <UButton to="/nodes" icon="i-lucide-cloud-download" label="同步节点状态" color="neutral" variant="outline" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <p class="text-xs text-muted mb-4">
        账号台账由各采集节点同步而来（<b>凭据不落中心</b>，只存状态与元数据）；「登录 / 检测」经 Kafka 下发到节点浏览器自动化执行。
      </p>

      <div class="flex flex-wrap items-center gap-3 mb-4">
        <USelect v-model="platform" :items="platformOptions" class="w-36" />
        <USelect v-model="status" :items="statusOptions" class="w-36" />
        <USelect v-model="node" :items="nodeOptions" class="w-44" />
        <span class="text-xs text-muted ml-auto">共 {{ data?.accounts.length ?? '…' }} 个账号</span>
      </div>

      <UTable :data="data?.accounts ?? []" :columns="columns" :loading="fetchStatus === 'pending'">
        <template #empty>
          <div class="text-center text-sm text-muted py-8">
            还没有账号数据：① 点右上「同步节点状态」从采集节点拉取账号台账 ② 若刚更新过页面，请按 Ctrl+F5 强制刷新
          </div>
        </template>
      </UTable>
    </template>
  </UDashboardPanel>
</template>
