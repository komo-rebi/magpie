<script setup lang="ts">
useSeoMeta({ title: '采集脚本 · Magpie 采集中心' })

/** 与 hub collector_scripts / collector_script_versions 对齐（hub/src/migrate.ts 为事实源） */
interface CollectorScript {
  script_key: string
  display_name: string | null
  platform: string
  action: string
  entry_path: string
  content_hash: string
  version: string
  kind: string | null
  status: string
  owner: string | null
  description: string | null
  last_node: string | null
  last_seen_at: number | null
  updated_at: number
  test_case_refs: number
  target_refs: number
  ok_7d: number
  fail_7d: number
  success_rate_7d: number | null
}
interface ScriptVersion {
  id: number
  script_key: string
  content_hash: string
  version: string
  entry_path: string | null
  node_id: string | null
  note: string | null
  first_seen_at: number
}

const { api } = useApi()
const toast = useToast()

const { data, refresh } = await useFetch<{ scripts: CollectorScript[]; total: number }>('/hub-api/scripts', { lazy: false })
const scripts = computed(() => data.value?.scripts ?? [])

const PLATFORMS = ['facebook', 'x', 'instagram', 'threads', 'youtube', 'tiktok', 'reddit'] as const

// 筛选：搜索 + 平台 + 状态
const search = ref('')
const filterPlatform = ref('all')
const filterStatus = ref('all')
const filtered = computed(() =>
  scripts.value.filter((s) => {
    const kw = search.value.trim().toLowerCase()
    const hitKw = !kw || s.script_key.toLowerCase().includes(kw) || (s.display_name ?? '').toLowerCase().includes(kw) || (s.description ?? '').toLowerCase().includes(kw)
    return hitKw && (filterPlatform.value === 'all' || s.platform === filterPlatform.value) && (filterStatus.value === 'all' || s.status === filterStatus.value)
  }),
)

// 行展开：版本历史（懒加载）+ 失败样例任务链接
const expanded = ref<string | null>(null)
const versionsCache = ref<Record<string, ScriptVersion[]>>({})
const loadingVersions = ref('')

async function toggleRow(s: CollectorScript) {
  if (expanded.value === s.script_key) {
    expanded.value = null
    return
  }
  expanded.value = s.script_key
  if (!versionsCache.value[s.script_key]) {
    loadingVersions.value = s.script_key
    try {
      const r = await api<{ versions: ScriptVersion[] }>(`/hub-api/scripts/${s.script_key}/versions`)
      versionsCache.value = { ...versionsCache.value, [s.script_key]: r.versions }
    } catch {
      versionsCache.value = { ...versionsCache.value, [s.script_key]: [] }
    } finally {
      loadingVersions.value = ''
    }
  }
}

function statusColor(s: string) {
  return s === 'enabled' ? 'success' : s === 'disabled' ? 'warning' : 'neutral'
}
/** 体检：<70% 标红，70-90% 黄，≥90% 绿；无任务=灰 */
function rateInfo(s: CollectorScript): { label: string; color: 'success' | 'warning' | 'error' | 'neutral' } {
  if (s.success_rate_7d === null) return { label: '无任务', color: 'neutral' }
  const r = s.success_rate_7d
  const color = r >= 90 ? 'success' : r >= 70 ? 'warning' : 'error'
  return { label: `${r}%（${s.ok_7d}/${s.ok_7d + s.fail_7d}）`, color }
}
function hash8(h: string) {
  return h.slice(0, 8)
}
function fmtTs(ts: number | null) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—'
}

// 状态/备注编辑
const editing = ref<CollectorScript | null>(null)
const editForm = reactive({ status: 'enabled', description: '' })
function openEdit(s: CollectorScript) {
  editing.value = s
  editForm.status = s.status
  editForm.description = s.description ?? ''
}
const saving = ref(false)
const editingOpen = computed({ get: () => !!editing.value, set: (v: boolean) => { if (!v) editing.value = null } })
async function saveEdit() {
  if (!editing.value) return
  saving.value = true
  try {
    await api(`/hub-api/scripts/${editing.value.script_key}`, { method: 'PUT', body: { status: editForm.status, description: editForm.description || null } })
    toast.add({ title: '已保存', color: 'success' })
    editing.value = null
    await refresh()
  } catch (e) {
    toast.add({ title: '保存失败', description: (e as Error)?.message?.slice(0, 120), color: 'error' })
  } finally {
    saving.value = false
  }
}

const syncedAt = ref<number | null>(null)
onMounted(() => { syncedAt.value = Date.now() })
</script>

<template>
  <div class="space-y-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-xl font-semibold">采集脚本</h1>
        <p class="text-sm text-muted">节点自检/同步自动上报台账与版本（content_hash 变化自动记历史）；成功率 = 近 7 天 tasks 成败比，&lt;70% 标红</p>
      </div>
      <UButton label="刷新" icon="i-lucide-refresh-cw" :loading="false" @click="() => refresh()" />
    </div>

    <UCard>
      <div class="flex gap-3 mb-4">
        <UInput v-model="search" placeholder="搜索脚本名 / key / 描述" icon="i-lucide-search" class="w-64" />
        <USelectMenu v-model="filterPlatform" :items="[{ label: '全部平台', value: 'all' }, ...PLATFORMS.map((p) => ({ label: p, value: p }))]" class="w-40" />
        <USelectMenu v-model="filterStatus" :items="[{ label: '全部状态', value: 'all' }, { label: '启用', value: 'enabled' }, { label: '停用', value: 'disabled' }, { label: '弃用', value: 'deprecated' }]" class="w-36" />
        <span class="ml-auto text-xs text-muted self-center">共 {{ filtered.length }} 条</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm min-w-[1000px]">
          <thead>
            <tr class="text-left text-muted border-b border-gray-100 dark:border-gray-800">
              <th class="py-2">脚本</th>
              <th class="py-2">平台/类型</th>
              <th class="py-2">版本</th>
              <th class="py-2">状态</th>
              <th class="py-2">近 7 天成功率</th>
              <th class="py-2">引用（用例/目标）</th>
              <th class="py-2">生效节点</th>
              <th class="py-2">更新时间</th>
              <th class="py-2">操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="s in filtered" :key="s.script_key">
              <tr class="border-t border-gray-100 dark:border-gray-800 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-900/50" @click="toggleRow(s)">
                <td class="py-2">
                  <div class="flex items-center gap-1.5">
                    <UIcon :name="expanded === s.script_key ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="size-3.5 text-muted" />
                    <div>
                      <div class="font-medium">{{ s.display_name || s.script_key }}</div>
                      <div class="text-xs text-muted font-mono">{{ s.script_key }} · {{ s.entry_path }}</div>
                    </div>
                  </div>
                </td>
                <td class="py-2">
                  <UBadge color="info" variant="subtle" size="xs">{{ s.platform }}</UBadge>
                  <span class="text-xs text-muted ml-1">{{ s.action }}{{ s.kind ? ` · ${s.kind}` : '' }}</span>
                </td>
                <td class="py-2 font-mono text-xs" :title="`hash ${s.content_hash}`">v{{ s.version }} · {{ hash8(s.content_hash) }}</td>
                <td class="py-2"><UBadge :color="statusColor(s.status)" variant="subtle">{{ s.status }}</UBadge></td>
                <td class="py-2"><UBadge :color="rateInfo(s).color" variant="subtle">{{ rateInfo(s).label }}</UBadge></td>
                <td class="py-2 text-xs">{{ s.test_case_refs }} 用例 / {{ s.target_refs }} 目标</td>
                <td class="py-2 text-xs">{{ s.last_node || '—' }}<div class="text-muted">{{ s.last_seen_at ? fmtTs(s.last_seen_at) : '' }}</div></td>
                <td class="py-2 text-xs text-muted">{{ fmtTs(s.updated_at) }}</td>
                <td class="py-2">
                  <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" label="编辑" @click.stop="openEdit(s)" />
                </td>
              </tr>
              <tr v-if="expanded === s.script_key">
                <td colspan="9" class="bg-gray-50/60 dark:bg-gray-900/40 px-4 py-3">
                  <div class="grid md:grid-cols-2 gap-4">
                    <!-- 版本历史 -->
                    <div>
                      <div class="text-xs font-semibold text-muted mb-1.5">版本历史（content_hash 变化自动记录，不做热切换）</div>
                      <div v-if="loadingVersions === s.script_key" class="text-xs text-muted">加载中…</div>
                      <div v-else-if="(versionsCache[s.script_key] ?? []).length === 0" class="text-xs text-muted">暂无版本记录</div>
                      <table v-else class="w-full text-xs">
                        <thead>
                          <tr class="text-left text-muted">
                            <th class="py-1 pr-2">版本</th>
                            <th class="py-1 pr-2">hash</th>
                            <th class="py-1 pr-2">首次发现</th>
                            <th class="py-1 pr-2">生效节点</th>
                            <th class="py-1">说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr v-for="v in versionsCache[s.script_key]" :key="v.id" class="border-t border-gray-100 dark:border-gray-800 align-top">
                            <td class="py-1.5 pr-2 font-mono">v{{ v.version }}</td>
                            <td class="py-1.5 pr-2 font-mono">{{ hash8(v.content_hash) }}</td>
                            <td class="py-1.5 pr-2 whitespace-nowrap">{{ fmtTs(v.first_seen_at) }}</td>
                            <td class="py-1.5 pr-2">{{ v.node_id || '—' }}</td>
                            <td class="py-1.5 text-muted max-w-[260px]">{{ v.note || '—' }}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <!-- 失败样例任务 -->
                    <div>
                      <div class="text-xs font-semibold text-muted mb-1.5">失败样例（近 7 天，跳转任务列表）</div>
                      <div v-if="s.fail_7d === 0" class="text-xs text-muted">近 7 天无失败任务 ✓</div>
                      <div v-else class="space-y-1.5">
                        <p class="text-xs text-muted">近 7 天失败 {{ s.fail_7d }} 条（成功 {{ s.ok_7d }} 条）：</p>
                        <UButton
                          size="xs" color="error" variant="soft" icon="i-lucide-external-link"
                          :label="`查看 ${s.platform}/${s.action} 失败任务`"
                          :to="`/tasks?status=failed&platform=${s.platform}&action=${s.action}`"
                          @click.stop
                        />
                      </div>
                      <div v-if="s.description" class="mt-3 text-xs text-muted"><span class="font-semibold">备注：</span>{{ s.description }}</div>
                    </div>
                  </div>
                </td>
              </tr>
            </template>
            <tr v-if="filtered.length === 0">
              <td colspan="9" class="py-8 text-center text-sm text-muted">暂无脚本台账——等待节点同步上报（hub 每 10 分钟拉一次在线节点）</td>
            </tr>
          </tbody>
        </table>
      </div>
    </UCard>

    <!-- 编辑弹层 -->
    <UModal v-model="editingOpen">
      <UCard>
        <template #header><span class="font-medium">编辑脚本：{{ editing?.script_key }}</span></template>
        <div class="space-y-3">
          <UFormGroup label="状态">
            <USelectMenu v-model="editForm.status" :items="[{ label: 'enabled（启用）', value: 'enabled' }, { label: 'disabled（停用）', value: 'disabled' }, { label: 'deprecated（弃用）', value: 'deprecated' }]" />
          </UFormGroup>
          <UFormGroup label="描述 / 回滚说明"><UTextarea v-model="editForm.description" rows="3" class="w-full" /></UFormGroup>
        </div>
        <template #footer>
          <div class="flex justify-end gap-2">
            <UButton label="取消" variant="ghost" @click="editing = null" />
            <UButton label="保存" :loading="saving" @click="saveEdit" />
          </div>
        </template>
      </UCard>
    </UModal>
  </div>
</template>
