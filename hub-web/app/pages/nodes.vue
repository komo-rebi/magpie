<script setup lang="ts">
import type { HubNode, NodeState, HubAccount } from '~/types'

useSeoMeta({ title: '采集节点 · Magpie 采集中心' })

const { api } = useApi()
const toast = useToast()

const { data: health, refresh: refreshHealth } = await useFetch<{ ok: boolean; kafka: { connected: boolean } | null }>('/hub-healthz', { lazy: true })
// Kafka 健康状态 30s 轮询（避免页面久开显示陈旧状态）
let healthTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => { healthTimer = setInterval(() => { refreshHealth() }, 30000) })
onUnmounted(() => { if (healthTimer) clearInterval(healthTimer) })
const { data, refresh, status: fetchStatus } = await useFetch<{ nodes: HubNode[] }>('/hub-api/nodes', { lazy: true })
const { data: accountsData } = await useFetch<{ accounts: HubAccount[] }>('/hub-api/accounts', { lazy: true })

const nodeAccountCount = computed(() => {
  const m = new Map<string, number>()
  for (const a of accountsData.value?.accounts ?? []) {
    const k = a.bound_node ?? ''
    m.set(k, (m.get(k) ?? 0) + 1)
  }
  return m
})

const nodes = computed(() => data.value?.nodes ?? [])

// 拓扑连线：叶子中心 x 坐标（百分比，与下方 justify-around 布局对齐）
function leafX(i: number) {
  const n = nodes.value.length
  return n === 0 ? 50 : ((i + 0.5) / n) * 100
}

// 中心统计（拓扑根卡）
const { data: stats } = await useFetch<{ last24h?: number; targets?: { enabled?: number } }>('/hub-api/stats', { lazy: true })

// 每节点缓存状态
const stateByNode = reactive(new Map<string, NodeState>())
const syncing = ref<string | null>(null)

async function syncNode(nodeId: string, openAfter = true) {
  syncing.value = nodeId
  try {
    const r = await api<{ ok: boolean; accounts: number; errors: Record<string, string> }>(`/hub-api/nodes/${nodeId}/sync`, { method: 'POST', timeout: 60_000 })
    const st = await api<NodeState>(`/hub-api/nodes/${nodeId}/state`)
    stateByNode.set(nodeId, st)
    const errs = Object.keys(r.errors ?? {})
    toast.add({
      title: errs.length ? `同步完成（${errs.length} 项失败：${errs.join(',')}）` : `同步完成：${r.accounts} 个账号`,
      color: errs.length ? 'warning' : 'success'
    })
    if (openAfter) openDetail(nodeId)
  } catch (e) {
    toast.add({ title: '同步失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  } finally {
    syncing.value = null
  }
}

// ---- 详情抽屉 ----
const detailNode = ref<HubNode | null>(null)
const detailState = computed(() => (detailNode.value ? stateByNode.get(detailNode.value.node_id) ?? null : null))
const detailOpen = ref(false)
const detailTab = ref<'accounts' | 'scrapers' | 'settings' | 'ai'>('accounts')

async function openDetail(nodeId: string) {
  const n = nodes.value.find((x) => x.node_id === nodeId)
  if (!n) return
  detailNode.value = n
  detailOpen.value = true
  // 打开抽屉时无缓存 → 自动向节点拉一次状态（账号/脚本/设置），失败静默（可手动点同步）
  if (!stateByNode.has(nodeId)) {
    try {
      stateByNode.set(nodeId, await api<NodeState>(`/hub-api/nodes/${nodeId}/state`))
    } catch {
      void syncNode(nodeId, false)
    }
  }
}

const settingsView = computed(() => {
  const s = detailState.value?.state?.settings as Record<string, unknown> | undefined
  return (s?.settings as Record<string, unknown>) ?? s ?? {}
})

const SETTING_LABELS: [string, string][] = [
  ['proxy', '浏览器代理'],
  ['httpProxy', 'HTTP 提取代理'],
  ['kafkaEnabled', 'Kafka 接入'],
  ['kafkaBrokers', 'Broker 地址'],
  ['kafkaNodeId', '节点标识'],
  ['kafkaWorkerGroup', '工作队列组'],
  ['chromePath', '浏览器路径'],
  ['agentFallback', 'AI 兜底采集'],
  ['minioEndpoint', 'MinIO 端点'],
  ['minioPublicBase', '媒体外链前缀'],
  ['autoCleanDays', '原始数据保留(天)'],
  ['hbBaseUrl', 'HB 回流地址']
]

const settingsRows = computed(() =>
  SETTING_LABELS.map(([k, label]) => {
    const v = settingsView.value[k]
    return { label, value: v === '' || v == null ? '—' : k === 'kafkaEnabled' || k === 'agentFallback' ? (v ? '开' : '关') : String(v) }
  }).filter((r) => r.value !== '—')
)

const scrapers = computed(() => detailState.value?.state?.scrapers?.scrapers ?? [])
const aiFiles = computed(() => detailState.value?.state?.aiFiles?.files ?? [])
const skills = computed(() => detailState.value?.state?.skills?.skills ?? [])

const detailAccounts = computed<Record<string, unknown>[]>(() => detailState.value?.state?.accounts?.accounts ?? [])

const LOGIN_STATUS_TONE: Record<string, 'success' | 'error' | 'warning' | 'neutral' | 'primary'> = {
  logged_in: 'success',
  logged_out: 'error',
  login_failed: 'error',
  needs_2fa: 'warning',
  needs_manual: 'warning',
  disabled: 'neutral',
  unknown: 'neutral'
}
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="采集节点">
        <template #right>
          <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" @click="refresh()" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <p class="text-xs text-muted mb-6">
        树状架构：根 = 本采集中心，叶子 = 采集节点；上级中心（中心之上还有中心）为预留能力，当前两层。点「同步状态」经 Kafka 远程读取节点的账号 / 脚本 / 代理 / AI 配置。
      </p>

      <!-- 拓扑图：上级中心（虚线占位）→ 本中心 → 叶子节点 -->
      <div class="max-w-4xl mx-auto select-none">
        <!-- 上级中心占位 -->
        <div class="flex justify-center">
          <div class="px-4 py-1.5 rounded-lg border border-dashed border-default text-xs text-dimmed flex items-center gap-2">
            <UIcon name="i-lucide-network" class="size-3.5" />
            上级采集中心（多级架构预留，暂未启用）
          </div>
        </div>
        <div class="flex justify-center"><div class="w-px h-5 border-l border-dashed border-default" /></div>

        <!-- 根：本中心 -->
        <div class="flex justify-center">
          <UCard :ui="{ body: 'p-3 sm:p-3' }" class="w-full max-w-md">
            <div class="flex items-center gap-3 flex-wrap">
              <span class="brand-mark size-8 rounded-lg shrink-0"><UIcon name="i-lucide-satellite-dish" class="size-4" /></span>
              <div class="min-w-0">
                <div class="font-semibold text-highlighted text-sm">本采集中心（124）</div>
                <div class="text-xs text-dimmed">127.0.0.1:7430 · magpie-hub</div>
              </div>
              <UBadge :color="health?.kafka == null ? 'neutral' : health.kafka.connected ? 'success' : 'error'" variant="subtle" class="ml-auto">Kafka {{ health?.kafka == null ? '检测中…' : health.kafka.connected ? '已连接' : '断开' }}</UBadge>
            </div>
            <div class="flex gap-4 mt-2 text-xs text-muted">
              <span>节点 <b class="text-highlighted">{{ nodes.filter(n => n.status === 'online').length }}</b>/{{ nodes.length }}</span>
              <span>账号 <b class="text-highlighted">{{ accountsData?.accounts.length ?? '—' }}</b></span>
              <span>24h 任务 <b class="text-highlighted">{{ stats?.last24h ?? '—' }}</b></span>
              <span>启用目标 <b class="text-highlighted">{{ stats?.targets?.enabled ?? '—' }}</b></span>
            </div>
          </UCard>
        </div>

        <!-- 连线层 -->
        <svg v-if="nodes.length" class="w-full block" height="48" viewBox="0 0 100 48" preserveAspectRatio="none">
          <line x1="50" y1="0" x2="50" y2="20" class="stroke-default" stroke-width="1.5" vector-effect="non-scaling-stroke" />
          <line :x1="leafX(0)" y1="20" :x2="leafX(nodes.length - 1)" y2="20" class="stroke-default" stroke-width="1.5" vector-effect="non-scaling-stroke" />
          <line v-for="(n, i) in nodes" :key="n.node_id" :x1="leafX(i)" y1="20" :x2="leafX(i)" y2="48"
            stroke-width="1.5" vector-effect="non-scaling-stroke"
            :class="n.status === 'online' ? 'stroke-success' : 'stroke-default'"
            :stroke-dasharray="n.status === 'online' ? 'none' : '4 3'" />
        </svg>
        <div v-else class="flex justify-center"><div class="w-px h-12 border-l border-default" /></div>

        <!-- 叶子：采集节点 -->
        <div v-if="nodes.length" class="flex justify-around items-stretch gap-3 flex-wrap">
          <UCard v-for="n in nodes" :key="n.node_id" :ui="{ body: 'p-3 sm:p-3' }" class="w-full sm:w-[300px] hover:ring-primary/30 transition">
            <div class="flex items-center gap-2">
              <span class="size-2 rounded-full shrink-0" :class="n.status === 'online' ? 'bg-success' : 'bg-muted'" />
              <span class="font-medium text-highlighted text-sm font-mono">{{ n.node_id }}</span>
              <span v-if="n.hostname" class="text-xs text-dimmed truncate">{{ n.hostname }}</span>
              <UBadge :color="n.status === 'online' ? 'success' : 'neutral'" variant="subtle" size="sm" class="ml-auto">{{ n.status === 'online' ? '在线' : '离线' }}</UBadge>
            </div>
            <div class="flex gap-3 mt-2 text-xs text-muted flex-wrap">
              <span>队列 {{ n.queue_depth }}</span>
              <span>心跳 {{ timeAgo(n.last_heartbeat_at) }}</span>
              <span>账号 <b class="text-toned">{{ nodeAccountCount.get(n.node_id) ?? 0 }}</b></span>
              <span v-if="n.meta?.stats?.today">今日 {{ n.meta.stats.today.success }}✓ {{ n.meta.stats.today.failed }}✗</span>
            </div>
            <div class="flex gap-2 mt-2.5">
              <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-cloud-download" :loading="syncing === n.node_id" label="同步状态" @click="syncNode(n.node_id)" />
              <UButton size="xs" color="primary" variant="soft" icon="i-lucide-panel-right-open" label="详情" @click="openDetail(n.node_id)" />
            </div>
          </UCard>
        </div>
        <div v-else-if="fetchStatus === 'pending'" class="text-sm text-muted py-8 text-center">加载中…</div>
        <div v-else class="text-sm text-muted py-8 text-center">暂无节点注册（节点启动接入 Kafka 后自动上报）</div>
      </div>

      <!-- 节点详情抽屉 -->
      <UDrawer v-model:open="detailOpen" :title="`节点详情 · ${detailNode?.node_id ?? ''}`" :ui="{ content: 'max-w-3xl' }">
        <template #body>
          <div v-if="detailNode" class="space-y-4">
            <div class="flex items-center gap-3 text-sm text-muted">
              <span>{{ detailNode.hostname || detailNode.node_id }}</span>
              <span>·</span>
              <span>队列 {{ detailNode.queue_depth }}</span>
              <span>·</span>
              <span>心跳 {{ timeAgo(detailNode.last_heartbeat_at) }}</span>
            </div>

            <UTabs
              v-model="detailTab"
              variant="pill"
              class="w-fit"
              :items="[
                { label: `账号（${detailAccounts.length}）`, value: 'accounts', icon: 'i-lucide-key-round' },
                { label: `脚本（${scrapers.length}）`, value: 'scrapers', icon: 'i-lucide-file-code-2' },
                { label: '设置·代理', value: 'settings', icon: 'i-lucide-settings-2' },
                { label: `AI·LLM（${aiFiles.length + skills.length}）`, value: 'ai', icon: 'i-lucide-brain-circuit' }
              ]"
            />

            <!-- 账号 tab -->
            <div v-if="detailTab === 'accounts'" class="divide-y divide-default rounded-lg bg-elevated/40">
              <div v-for="a in detailAccounts" :key="String(a.id)" class="flex items-center gap-3 px-3 py-2.5 text-sm">
                <UBadge :color="LOGIN_STATUS_TONE[String(a.status)] ?? 'neutral'" variant="subtle" class="w-20 justify-center">{{ a.status }}</UBadge>
                <PlatformBadge :platform="String(a.platform)" />
                <span class="text-toned truncate flex-1">{{ a.label || a.username || a.id }}</span>
                <span class="text-xs text-dimmed">{{ a.hasCookies ? '有 cookie' : '无 cookie' }}</span>
                <span class="text-xs text-dimmed w-24 text-right">登录 {{ timeAgo(Number(a.lastLoginAt ?? 0)) }}</span>
              </div>
              <p v-if="!detailAccounts.length" class="text-sm text-muted py-6 text-center">该节点没有账号，或尚未同步</p>
            </div>

            <!-- 脚本 tab -->
            <div v-else-if="detailTab === 'scrapers'" class="grid grid-cols-2 sm:grid-cols-3 gap-2">
              <div v-for="s in scrapers" :key="`${s.platform}-${s.action}`" class="flex items-center gap-2 rounded-lg bg-elevated/40 px-3 py-2">
                <UIcon :name="s.scripted ? 'i-lucide-circle-check' : 'i-lucide-circle-dashed'" :class="s.scripted ? 'text-success' : 'text-dimmed'" class="size-4 shrink-0" />
                <span class="text-sm">{{ s.platform }}/{{ s.action }}</span>
                <UBadge :color="s.kind === 'cdp' ? 'primary' : 'neutral'" variant="subtle" size="sm" class="ml-auto">{{ s.kind }}</UBadge>
              </div>
              <p v-if="!scrapers.length" class="col-span-full text-sm text-muted py-6 text-center">未同步或节点无脚本矩阵</p>
            </div>

            <!-- 设置·代理 tab -->
            <div v-else-if="detailTab === 'settings'" class="divide-y divide-default rounded-lg bg-elevated/40">
              <div v-for="r in settingsRows" :key="r.label" class="flex gap-4 px-3 py-2 text-sm">
                <span class="w-32 shrink-0 text-muted">{{ r.label }}</span>
                <span class="min-w-0 break-all font-mono text-xs text-toned">{{ r.value }}</span>
              </div>
              <p v-if="!settingsRows.length" class="text-sm text-muted py-6 text-center">未同步（点「同步状态」拉取节点设置）</p>
            </div>

            <!-- AI·LLM tab -->
            <div v-else class="space-y-3">
              <div>
                <p class="text-xs text-muted mb-1.5">LLM / 剧本文件（ai/ 目录）</p>
                <div class="divide-y divide-default rounded-lg bg-elevated/40">
                  <div v-for="f in aiFiles" :key="f.file" class="flex items-center gap-3 px-3 py-2 text-sm">
                    <UIcon name="i-lucide-file-json-2" class="size-4 text-dimmed shrink-0" />
                    <span class="font-mono text-xs text-toned truncate flex-1">{{ f.file }}</span>
                    <span class="text-xs text-dimmed">{{ f.size }} B · {{ f.updatedAt }}</span>
                  </div>
                  <p v-if="!aiFiles.length" class="text-sm text-muted py-4 text-center px-3">无 LLM 配置文件（该节点为纯脚本驱动模式）</p>
                </div>
              </div>
              <div>
                <p class="text-xs text-muted mb-1.5">采集剧本（skills）</p>
                <div class="divide-y divide-default rounded-lg bg-elevated/40">
                  <div v-for="s in skills" :key="s.name" class="flex items-center gap-3 px-3 py-2 text-sm">
                    <UIcon name="i-lucide-scroll-text" class="size-4 text-dimmed shrink-0" />
                    <span class="text-toned">{{ s.name }}</span>
                  </div>
                  <p v-if="!skills.length" class="text-sm text-muted py-4 text-center px-3">无采集剧本</p>
                </div>
              </div>
            </div>
          </div>
        </template>
      </UDrawer>
    </template>
  </UDashboardPanel>
</template>
