<script setup lang="ts">
useSeoMeta({ title: '采集用例 · Magpie 采集中心' })

interface TestCase {
  id: number
  name: string
  platform: string
  action: string
  target_url: string
  tags: string | null
  status: string
  note: string | null
  bound_node: string | null
  last_picked_at: number | null
  last_run_id: number | null
  last_status: string | null
  created_at: number
}
interface MatrixRow { platform: string; action: string; n: number; with_media: number }

const { api } = useApi()
const toast = useToast()

const { data, refresh } = await useFetch<{ cases: TestCase[]; matrix: MatrixRow[]; archived: number }>('/hub-api/test-cases', { lazy: false })
const cases = computed(() => data.value?.cases ?? [])
const matrix = computed(() => data.value?.matrix ?? [])
const archived = computed(() => data.value?.archived ?? 0)

const PLATFORMS = ['facebook', 'x', 'instagram', 'threads', 'youtube', 'tiktok', 'reddit'] as const
const ACTIONS = ['account', 'group', 'post'] as const

// 覆盖矩阵格子：平台×动作 → 启用用例数（绿=有，灰=空缺）
function cell(platform: string, action: string): MatrixRow | undefined {
  return matrix.value.find((m) => m.platform === platform && m.action === action)
}

// 筛选
const filterPlatform = ref<string>('all')
const filterStatus = ref<string>('all')
const filtered = computed(() =>
  cases.value.filter(
    (c) => (filterPlatform.value === 'all' || c.platform === filterPlatform.value) && (filterStatus.value === 'all' || c.status === filterStatus.value),
  ),
)

// 状态徽章色
function statusColor(s: string) {
  return s === 'enabled' ? 'success' : s === 'disabled' ? 'warning' : 'neutral'
}
function lastStatusColor(s: string | null) {
  return s === 'success' ? 'success' : s === 'failed' ? 'error' : 'neutral'
}

// 新增表单
const showAdd = ref(false)
const form = reactive({ name: '', platform: 'facebook', action: 'post', targetUrl: '', tags: '', boundNode: '', note: '' })
const submitting = ref(false)

async function addCase() {
  if (!form.name || !form.targetUrl) {
    toast.add({ title: '名称与目标 URL 必填', color: 'error' })
    return
  }
  submitting.value = true
  try {
    await api('/hub-api/test-cases', {
      method: 'POST',
      body: {
        name: form.name,
        platform: form.platform,
        action: form.action,
        targetUrl: form.targetUrl,
        tags: form.tags ? form.tags.split(/[,，\s]+/).filter(Boolean) : [],
        boundNode: form.boundNode || null,
        note: form.note || null,
      },
    })
    toast.add({ title: '用例已添加', color: 'success' })
    showAdd.value = false
    form.name = ''; form.targetUrl = ''; form.tags = ''; form.boundNode = ''; form.note = ''
    await refresh()
  } catch (e) {
    toast.add({ title: '添加失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  } finally {
    submitting.value = false
  }
}

async function setStatus(c: TestCase, status: string) {
  try {
    await api(`/hub-api/test-cases/${c.id}`, { method: 'PUT', body: { status, note: status === 'archived' ? (c.note ?? '已失效弃用') : c.note } })
    toast.add({ title: status === 'archived' ? '已弃用' : status === 'disabled' ? '已停用' : '已启用', color: 'success' })
    await refresh()
  } catch (e) {
    toast.add({ title: '操作失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  }
}

async function removeCase(c: TestCase) {
  if (!confirm(`彻底删除用例「${c.name}」？（弃用请用"弃用"，保留历史）`)) return
  try {
    await api(`/hub-api/test-cases/${c.id}`, { method: 'DELETE' })
    toast.add({ title: '已删除', color: 'success' })
    await refresh()
  } catch (e) {
    toast.add({ title: '删除失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  }
}

function parseTags(t: string | null): string[] {
  try { return t ? JSON.parse(t) : [] } catch { return [] }
}
function fmtTs(ts: number | null) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—'
}

// 手动触发一轮
const running = ref(false)
async function runNow() {
  running.value = true
  try {
    const r = await api<{ runId: number; dispatched: number; skipped: string[] }>('/hub-api/test-runs/run', { method: 'POST', timeout: 30_000 })
    toast.add({ title: `已触发 run#${r.runId}`, description: `下发 ${r.dispatched} 条${r.skipped?.length ? `，跳过 ${r.skipped.length} 条` : ''}`, color: 'success' })
  } catch (e) {
    toast.add({ title: '触发失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  } finally {
    running.value = false
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-xl font-semibold">采集用例</h1>
        <p class="text-sm text-muted">每 6 小时自动抽取下发节点执行；发现失效的用例请标「弃用」保留历史</p>
      </div>
      <div class="flex gap-2">
        <UButton label="手动跑一轮" icon="i-heroicons-play" :loading="running" @click="runNow" />
        <UButton label="新增用例" icon="i-heroicons-plus" @click="showAdd = true" />
      </div>
    </div>

    <!-- 覆盖矩阵 -->
    <UCard>
      <template #header>
        <div class="flex items-center justify-between">
          <span class="font-medium">覆盖范围（启用用例数，灰=空缺）</span>
          <span class="text-xs text-muted">弃用 {{ archived }} 条</span>
        </div>
      </template>
      <table class="w-full text-sm">
        <thead>
          <tr class="text-left text-muted">
            <th class="py-2">平台 \ 类型</th>
            <th v-for="a in ACTIONS" :key="a" class="py-2">{{ a }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in PLATFORMS" :key="p" class="border-t border-gray-100 dark:border-gray-800">
            <td class="py-2 font-medium">{{ p }}</td>
            <td v-for="a in ACTIONS" :key="a" class="py-2">
              <UBadge v-if="cell(p, a)" color="success" variant="subtle">{{ cell(p, a)!.n }} 条<span v-if="cell(p, a)!.with_media" class="opacity-70">·含媒体 {{ cell(p, a)!.with_media }}</span></UBadge>
              <UBadge v-else color="neutral" variant="soft">空缺</UBadge>
            </td>
          </tr>
        </tbody>
      </table>
    </UCard>

    <!-- 筛选 + 列表 -->
    <UCard>
      <div class="flex gap-3 mb-4">
        <USelectMenu v-model="filterPlatform" :items="[{ label: '全部平台', value: 'all' }, ...PLATFORMS.map((p) => ({ label: p, value: p }))]" class="w-40" />
        <USelectMenu v-model="filterStatus" :items="[{ label: '全部状态', value: 'all' }, { label: '启用', value: 'enabled' }, { label: '停用', value: 'disabled' }, { label: '弃用', value: 'archived' }]" class="w-36" />
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm min-w-[900px]">
          <thead>
            <tr class="text-left text-muted border-b border-gray-100 dark:border-gray-800">
              <th class="py-2">用例</th>
              <th class="py-2">平台/类型</th>
              <th class="py-2">标签</th>
              <th class="py-2">状态</th>
              <th class="py-2">最近结果</th>
              <th class="py-2">上次被抽</th>
              <th class="py-2">备注</th>
              <th class="py-2">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in filtered" :key="c.id" class="border-t border-gray-100 dark:border-gray-800">
              <td class="py-2">
                <div class="font-medium">{{ c.name }}</div>
                <div class="text-xs text-muted max-w-[280px] truncate" :title="c.target_url">{{ c.target_url }}</div>
              </td>
              <td class="py-2"><PlatformBadge :platform="c.platform" /> <span class="text-muted">/ {{ c.action }}</span></td>
              <td class="py-2">
                <UBadge v-for="t in parseTags(c.tags)" :key="t" size="xs" color="info" variant="subtle" class="mr-1">{{ t }}</UBadge>
              </td>
              <td class="py-2"><UBadge :color="statusColor(c.status)" variant="subtle">{{ c.status }}</UBadge></td>
              <td class="py-2">
                <UBadge v-if="c.last_status" :color="lastStatusColor(c.last_status)" variant="subtle">{{ c.last_status }}</UBadge>
                <span v-else class="text-muted">未跑</span>
              </td>
              <td class="py-2 text-xs">{{ fmtTs(c.last_picked_at) }}</td>
              <td class="py-2 text-xs text-muted max-w-[160px] truncate" :title="c.note ?? ''">{{ c.note ?? '—' }}</td>
              <td class="py-2">
                <div class="flex gap-1">
                  <UButton v-if="c.status === 'enabled'" size="xs" color="warning" variant="ghost" label="停用" @click="setStatus(c, 'disabled')" />
                  <UButton v-if="c.status === 'enabled'" size="xs" color="error" variant="ghost" label="弃用" @click="setStatus(c, 'archived')" />
                  <UButton v-if="c.status !== 'enabled'" size="xs" color="success" variant="ghost" label="启用" @click="setStatus(c, 'enabled')" />
                  <UButton size="xs" color="error" variant="ghost" icon="i-heroicons-trash" @click="removeCase(c)" />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UCard>

    <!-- 新增弹层 -->
    <UModal v-model="showAdd">
      <UCard>
        <template #header><span class="font-medium">新增采集用例</span></template>
        <div class="space-y-3">
          <UFormGroup label="用例名称" required><UInput v-model="form.name" placeholder="如：FB 群组帖子(带图)" class="w-full" /></UFormGroup>
          <div class="flex gap-3">
            <UFormGroup label="平台" class="flex-1">
              <USelectMenu v-model="form.platform" :items="PLATFORMS.map((p) => ({ label: p, value: p }))" />
            </UFormGroup>
            <UFormGroup label="类型" class="flex-1">
              <USelectMenu v-model="form.action" :items="ACTIONS.map((a) => ({ label: a, value: a }))" />
            </UFormGroup>
          </div>
          <UFormGroup label="目标 URL" required><UInput v-model="form.targetUrl" placeholder="https://..." class="w-full" /></UFormGroup>
          <UFormGroup label="标签（空格/逗号分隔，如 image video page）"><UInput v-model="form.tags" class="w-full" /></UFormGroup>
          <div class="flex gap-3">
            <UFormGroup label="绑定节点（可空）" class="flex-1"><UInput v-model="form.boundNode" placeholder="如 pc119" class="w-full" /></UFormGroup>
            <UFormGroup label="备注" class="flex-1"><UInput v-model="form.note" class="w-full" /></UFormGroup>
          </div>
        </div>
        <template #footer>
          <div class="flex justify-end gap-2">
            <UButton label="取消" variant="ghost" @click="showAdd = false" />
            <UButton label="添加" :loading="submitting" @click="addCase" />
          </div>
        </template>
      </UCard>
    </UModal>
  </div>
</template>
