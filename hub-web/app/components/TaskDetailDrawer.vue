<script setup lang="ts">
import type { HubTask, TaskArtifact, TaskLogResponse } from '~/types'

const props = defineProps<{ task: HubTask | null }>()
const open = defineModel<boolean>('open', { default: false })

const { api } = useApi()

/* ---------- 页签 ---------- */
const activeTab = ref('overview')
const isFailedTask = computed(() => ['failed', 'timeout'].includes(props.task?.status ?? ''))

// 失败任务默认落在「执行日志」页签（M3 验收点）
watch(
  [open, () => props.task?.task_id],
  ([o]) => {
    if (o && props.task) {
      activeTab.value = isFailedTask.value ? 'log' : 'overview'
      keyword.value = ''
      previewShot.value = null
      fetchArtifacts()
      fetchLog(false)
    }
  }
)

/* ---------- 产物（截图/结果） ---------- */
const artifacts = ref<TaskArtifact[]>([])
const artifactsLoading = ref(false)
const artifactsError = ref('')
const screenshots = computed(() => artifacts.value.filter((a) => a.kind === 'screenshot'))

async function fetchArtifacts() {
  const t = props.task
  if (!t) return
  artifactsLoading.value = true
  artifactsError.value = ''
  artifacts.value = []
  try {
    const res = await api<{ artifacts?: TaskArtifact[] }>(`/hub-api/tasks/${t.task_id}/artifacts`)
    artifacts.value = res.artifacts ?? []
  } catch (e: unknown) {
    // 404 = M2 语义「无产物」，归空态；其他错误才报错
    const code = (e as { status?: number; statusCode?: number })?.status ?? (e as { status?: number; statusCode?: number })?.statusCode
    if (code === 404) artifacts.value = []
    else artifactsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    artifactsLoading.value = false
  }
}

/* ---------- 执行日志 ---------- */
const logData = ref<TaskLogResponse | null>(null)
const logLoading = ref(false)
const logError = ref('')
const logFull = ref(false) // false = tail 500，true = 全量
const logBox = ref<HTMLElement | null>(null)

async function fetchLog(full: boolean) {
  const t = props.task
  if (!t) return
  logLoading.value = true
  logError.value = ''
  try {
    logData.value = await api<TaskLogResponse>(`/hub-api/tasks/${t.task_id}/log?tail=${full ? 0 : 500}`)
    logFull.value = full
  } catch (e: unknown) {
    // 404 = M2 语义「该任务未上报日志」，归空态；其他错误才报错
    const ee = e as { status?: number; statusCode?: number }
    const code = ee?.status ?? ee?.statusCode
    if (code === 404) logData.value = { text: '', truncated: false, total_lines: 0 }
    else logError.value = e instanceof Error ? e.message : String(e)
  } finally {
    logLoading.value = false
  }
}

// 自动滚到底：日志内容到达/页签切到日志时滚到底行（UTabs slot 延迟挂载，双 nextTick + rAF 兑底）
watch([logData, activeTab], async () => {
  if (activeTab.value !== 'log') return
  await nextTick()
  await nextTick()
  requestAnimationFrame(() => {
    if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight
  })
})

/* 关键词高亮：搜索框命中行内高亮；error/stack 行整体红色 */
const keyword = ref('')

interface LogLine { text: string; kind: 'error' | 'stack' | 'warn' | 'normal' }

const logLines = computed<LogLine[]>(() => {
  const raw = logData.value?.text ?? ''
  if (!raw) return []
  return raw.split('\n').map((line) => {
    let kind: LogLine['kind'] = 'normal'
    if (/ERROR|FATAL|Traceback|Exception/i.test(line)) kind = 'error'
    else if (/^\s+at\s|^\s*Caused by:|^\s*\.\.\.\s*\d+ more/.test(line)) kind = 'stack'
    else if (/WARN/i.test(line)) kind = 'warn'
    return { text: line, kind }
  })
})

const kwLineCount = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return 0
  return logLines.value.filter((l) => l.text.toLowerCase().includes(kw)).length
})

/** 行内关键词切分（高亮用，避免 v-html 拼原文） */
function segs(line: string, kw: string): { text: string; hit: boolean }[] {
  if (!kw) return [{ text: line, hit: false }]
  const lower = line.toLowerCase()
  const k = kw.toLowerCase()
  const out: { text: string; hit: boolean }[] = []
  let i = 0
  while (i <= line.length) {
    const idx = lower.indexOf(k, i)
    if (idx === -1) {
      out.push({ text: line.slice(i), hit: false })
      break
    }
    if (idx > i) out.push({ text: line.slice(i, idx), hit: false })
    out.push({ text: line.slice(idx, idx + k.length), hit: true })
    i = idx + k.length
  }
  return out
}

/* 复制日志 */
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null
async function copyLog() {
  if (!logData.value?.text) return
  try {
    await navigator.clipboard.writeText(logData.value.text)
    copied.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => (copied.value = false), 2000)
  } catch { /* 剪贴板权限拒绝时静默 */ }
}

/* ---------- 截图全屏预览 ---------- */
const previewShot = ref<TaskArtifact | null>(null)

function openShot(a: TaskArtifact) {
  previewShot.value = a
}
function closeShot() {
  previewShot.value = null
}
// ESC 关闭：overlay 是 Teleport 到 body 的兄弟节点，drawer 的 @keydown 覆盖不到，挂 window；
// capture 阶段拦截 + 阻断传播，避免 ESC 同时把抽屉也关掉（reka-ui 也监听 ESC）
function onPreviewKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && previewShot.value) {
    e.stopPropagation()
    e.preventDefault()
    closeShot()
  }
}
watch(previewShot, (v, _old, onCleanup) => {
  if (v) {
    window.addEventListener('keydown', onPreviewKey, true)
    onCleanup(() => window.removeEventListener('keydown', onPreviewKey, true))
  }
})

/* ---------- 页签定义 ---------- */
const tabItems = computed(() => [
  { label: '概览', icon: 'i-lucide-layout-list', slot: 'overview', value: 'overview' },
  { label: '执行日志', icon: 'i-lucide-scroll-text', slot: 'log', value: 'log', badge: logData.value ? String(logData.value.total_lines) : undefined },
  { label: '截图', icon: 'i-lucide-camera', slot: 'shots', value: 'shots', badge: screenshots.value.length ? String(screenshots.value.length) : undefined },
  { label: '原始结果', icon: 'i-lucide-file-json-2', slot: 'raw', value: 'raw' }
])

/* ---------- 概览行 ---------- */
const resultJson = computed(() => {
  const d = props.task?.result?.data
  return d ? JSON.stringify(d, null, 2) : null
})

const rows = computed(() => {
  const t = props.task
  if (!t) return []
  return [
    { label: '任务 ID', value: t.task_id },
    { label: '节点侧真实任务', value: t.real_task_id ?? '—' },
    { label: '脚本版本', value: t.script_version ? (t.script_version.length > 8 ? `${t.script_version.slice(0, 8)}（${t.script_version}）` : t.script_version) : '—' },
    { label: '来源', value: t.source === 'plan' ? `计划 #${t.plan_id}` : t.source === 'job' ? `即时任务（${t.consumer ?? 'unknown'}）` : t.source },
    { label: '消费者单号', value: t.external_id ?? '—' },
    { label: '平台 / 动作', value: `${t.platform} / ${t.action}` },
    { label: '目标 URL', value: t.target_url },
    { label: '执行节点', value: t.node_id ?? '（未回填）' },
    { label: '亲和节点', value: t.affinity_node ?? '—' },
    { label: '提交时间', value: fmtTimeFull(t.submitted_at) },
    { label: '派发时间', value: fmtTimeFull(t.dispatched_at) },
    { label: '完成时间', value: fmtTimeFull(t.completed_at) },
    { label: '耗时', value: fmtDuration(t.dispatched_at ?? t.submitted_at, t.completed_at) },
    { label: '错误', value: t.error_code ? `${t.error_code}: ${t.error_message ?? ''}` : '—' }
  ]
})
</script>

<template>
  <UDrawer v-model:open="open" title="任务详情" :ui="{ content: 'max-w-4xl' }">
    <template #body>
      <div v-if="task" class="space-y-3">
        <div class="flex items-center gap-2">
          <StatusBadge :status="task.status" />
          <PlatformBadge :platform="task.platform" />
          <span v-if="task.script_version" class="ml-auto font-mono text-xs text-dimmed" :title="`脚本版本：${task.script_version}`">{{ task.script_version.slice(0, 8) }}</span>
        </div>

        <UTabs v-model="activeTab" :items="tabItems" size="sm">
          <!-- 概览 -->
          <template #overview>
            <div class="divide-y divide-default rounded-lg bg-elevated/50 mt-3">
              <div v-for="r in rows" :key="r.label" class="flex gap-4 px-3 py-2 text-sm">
                <span class="w-28 shrink-0 text-muted">{{ r.label }}</span>
                <span class="min-w-0 break-all text-toned">{{ r.value }}</span>
              </div>
            </div>
          </template>

          <!-- 执行日志 -->
          <template #log>
            <div class="mt-3 space-y-2">
              <!-- 工具栏 -->
              <div class="flex flex-wrap items-center gap-2">
                <USwitch
                  :model-value="logFull"
                  size="sm"
                  @update:model-value="(v: boolean | undefined) => { logFull = !!v; fetchLog(!!v) }"
 />
                <span class="text-xs text-muted">{{ logFull ? '全量日志' : 'tail 500' }}</span>
                <UInput
                  v-model="keyword"
                  icon="i-lucide-search"
                  placeholder="关键词高亮…"
                  size="sm"
                  class="w-44"
                />
                <span v-if="keyword.trim()" class="text-xs text-muted">命中 {{ kwLineCount }} 行</span>
                <UButton
                  size="sm"
                  color="neutral"
                  variant="outline"
                  :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
                  :label="copied ? '已复制' : '复制'"
                  class="ml-auto"
                  @click="copyLog"
                />
              </div>

              <!-- 加载态 -->
              <div v-if="logLoading" class="flex items-center justify-center gap-2 rounded-lg bg-elevated/50 py-10 text-sm text-muted">
                <UIcon name="i-lucide-loader-circle" class="animate-spin" /> 日志加载中…
              </div>
              <!-- 错误态 -->
              <div v-else-if="logError" class="rounded-lg bg-error/10 py-8 text-center text-sm text-error">
                日志加载失败：{{ logError }}
              </div>
              <!-- 空态 -->
              <div v-else-if="!logData?.text" class="rounded-lg bg-elevated/50 py-10 text-center text-sm text-muted">
                <UIcon name="i-lucide-file-x-2" class="mx-auto mb-2 text-2xl text-dimmed" />
                该任务未上报日志
              </div>
              <!-- 日志正文：暗底等宽代码块 -->
              <div
                v-else
                ref="logBox"
                class="log-scroll max-h-[55vh] overflow-auto rounded-lg bg-[#12151b] p-3 font-mono text-xs leading-5 text-[#c9d2df]"
              >
                <div
                  v-for="(l, i) in logLines"
                  :key="i"
                  class="whitespace-pre-wrap break-all rounded px-1"
                  :class="{
                    'bg-red-500/15 text-red-400 font-semibold': l.kind === 'error',
                    'text-red-400/80': l.kind === 'stack',
                    'text-amber-400/90': l.kind === 'warn'
                  }"
                >
                  <template v-if="l.kind === 'stack'"><span class="text-red-400/50 select-none">┆ </span></template><template
                    v-for="(s, j) in segs(l.text, keyword.trim())"
                    :key="j"
                  ><mark
                    v-if="s.hit"
                    class="rounded bg-yellow-400/40 px-0.5 text-inherit"
                  >{{ s.text }}</mark><template v-else>{{ s.text }}</template></template>
                </div>
                <div v-if="logData.truncated" class="mt-2 border-t border-white/10 pt-2 text-[11px] text-dimmed">
                  ↑ 仅显示末尾 500 行（全量 {{ logData.total_lines }} 行），切换「全量日志」查看完整输出
                </div>
              </div>
            </div>
          </template>

          <!-- 截图 -->
          <template #shots>
            <div class="mt-3">
              <div v-if="artifactsLoading" class="flex items-center justify-center gap-2 rounded-lg bg-elevated/50 py-10 text-sm text-muted">
                <UIcon name="i-lucide-loader-circle" class="animate-spin" /> 产物加载中…
              </div>
              <div v-else-if="artifactsError" class="rounded-lg bg-error/10 py-8 text-center text-sm text-error">
                产物加载失败：{{ artifactsError }}
              </div>
              <div v-else-if="!screenshots.length" class="rounded-lg bg-elevated/50 py-10 text-center text-sm text-muted">
                <UIcon name="i-lucide-image-off" class="mx-auto mb-2 text-2xl text-dimmed" />
                该任务没有截图
              </div>
              <template v-else>
                <p class="mb-2 text-xs text-muted">点击缩略图全屏预览（{{ screenshots.length }} 张）</p>
                <div class="grid grid-cols-3 gap-3">
                  <figure
                    v-for="a in screenshots"
                    :key="a.id"
                    class="group cursor-zoom-in overflow-hidden rounded-lg border border-default bg-elevated/50"
                    :title="`采集时间：${fmtTimeFull(toMs(a.created_at))}`"
                    @click="openShot(a)"
                  >
                    <div class="aspect-video overflow-hidden bg-muted">
                      <img
                        :src="a.url"
                        :alt="`任务截图 ${a.id}`"
                        loading="lazy"
                        class="h-full w-full object-cover transition-transform group-hover:scale-105"
                        @error="($event.target as HTMLImageElement).style.opacity = '0.25'"
                      >
                    </div>
                    <figcaption class="flex items-center justify-between px-2 py-1.5 text-[11px] text-muted">
                      <span>{{ fmtTime(toMs(a.created_at)) }}</span>
                      <span class="font-mono">{{ fmtSize(a.size) }}</span>
                    </figcaption>
                  </figure>
                </div>
              </template>
            </div>
          </template>

          <!-- 原始结果 -->
          <template #raw>
            <div class="mt-3">
              <div v-if="!resultJson" class="rounded-lg bg-elevated/50 py-10 text-center text-sm text-muted">
                <UIcon name="i-lucide-file-x-2" class="mx-auto mb-2 text-2xl text-dimmed" />
                该任务无原始结果数据（仅终态成功任务回传 result）
              </div>
              <pre v-else class="max-h-[55vh] overflow-auto rounded-lg bg-elevated/60 p-3 text-xs text-muted">{{ resultJson }}</pre>
            </div>
          </template>
        </UTabs>
      </div>
    </template>
  </UDrawer>

  <!-- 截图全屏预览（Teleport 到 body，黑底大图） -->
  <Teleport to="body">
    <div
      v-if="previewShot"
      class="fixed inset-0 z-[100] flex flex-col items-center justify-center bg-black/90 p-8"
      @click.self="closeShot"
    >
      <div class="mb-3 flex items-center gap-4 text-sm text-white/80">
        <span class="flex items-center gap-1.5"><UIcon name="i-lucide-camera" /> {{ fmtTimeFull(toMs(previewShot.created_at)) }}</span>
        <span class="font-mono">{{ fmtSize(previewShot.size) }}</span>
        <span class="text-white/50">{{ task?.task_id }}</span>
        <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" aria-label="关闭预览" @click="closeShot" />
      </div>
      <img :src="previewShot.url" alt="任务截图全屏预览" class="max-h-[82vh] max-w-full rounded-lg object-contain shadow-2xl">
      <p class="mt-3 text-xs text-white/40">按 ESC 或点击空白处关闭</p>
    </div>
  </Teleport>
</template>

<style scoped>
/* 暗底日志块滚动条配色（亮色页面上避免刺眼白条） */
.log-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.log-scroll::-webkit-scrollbar-thumb { background: #39414f; border-radius: 4px; }
.log-scroll::-webkit-scrollbar-track { background: transparent; }
</style>
